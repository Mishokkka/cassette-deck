import { DEFAULT_TRANSPORT_SFX, SETTINGS, TEMPLATES } from "../core/constants.mjs";
import { logger } from "../core/logger.mjs";
import { getSetting, setSetting } from "../core/settings.mjs";
import { isSafeAudioPath } from "../models/validators.mjs";
import { EffectsService, normalizeTransportSfxSettings, TRANSPORT_SFX_ACTIONS } from "../services/effects-service.mjs";

const AppApi = globalThis.foundry?.applications?.api ?? {};
const ApplicationV2 = AppApi.ApplicationV2 ?? class {};
const HandlebarsApplicationMixin = AppApi.HandlebarsApplicationMixin ?? ((Base) => Base);

export class CassetteButtonSfxApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "cassette-deck-button-sfx",
    classes: ["cassette-deck", "cd-button-sfx-app"],
    tag: "section",
    window: {
      frame: true,
      title: "Cassette Deck: звуки кнопок",
      icon: "fa-solid fa-volume-high"
    },
    position: {
      width: 720,
      height: 640
    }
  };

  static PARTS = {
    body: { template: TEMPLATES.buttonSfx }
  };

  #writeInFlight = false;

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const sfx = normalizeTransportSfxSettings(getSetting(SETTINGS.transportSfx));
    const enabled = Boolean(getSetting(SETTINGS.deckClickSfx));

    return {
      ...context,
      enabled,
      fallbackSynth: Boolean(sfx.fallbackSynth),
      volume: Math.round(Number(sfx.volume ?? DEFAULT_TRANSPORT_SFX.volume) * 100),
      actions: TRANSPORT_SFX_ACTIONS.map((action) => {
        const path = sfx.actions?.[action.id] ?? "";
        return {
          ...action,
          path,
          pathIsInvalid: Boolean(path) && !isSafeAudioPath(path, { allowRemote: false })
        };
      })
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.element.removeEventListener("click", this.#onActionClick);
    this.element.removeEventListener("input", this.#onPathChange);
    this.element.removeEventListener("change", this.#onPathChange);
    this.element.addEventListener("click", this.#onActionClick);
    this.element.addEventListener("input", this.#onPathChange);
    this.element.addEventListener("change", this.#onPathChange);
  }

  #setRowInvalid(row, invalid) {
    if (!row) return;
    const isInvalid = Boolean(invalid);
    row.classList?.toggle("is-invalid", isInvalid);
    const warning = row.querySelector?.("[data-sfx-warning]");
    if (warning) warning.hidden = !isInvalid;
  }

  #onPathChange = (event) => {
    const input = event.target?.closest?.("[data-sfx-path]");
    if (!input || !this.element?.contains?.(input)) return;
    const path = String(input.value || "").trim();
    const invalid = Boolean(path) && !isSafeAudioPath(path, { allowRemote: false });
    this.#setRowInvalid(input.closest?.("[data-sfx-row]"), invalid);
  };

  #onActionClick = async (event) => {
    const button = event.target?.closest?.("[data-action]");
    if (!button || !this.element?.contains?.(button)) return;
    event.preventDefault();
    const action = button?.dataset?.action;
    if (!action) return;

    try {
      if (action === "save-sfx") return await this.#save();
      if (action === "reset-sfx") return await this.#reset();
      if (action === "test-sfx") return await this.#test(button.dataset.sfxAction);
      if (action === "browse-sfx") return this.#browse(button.closest("[data-sfx-row]"));
      if (action === "clear-sfx") return this.#clear(button.closest("[data-sfx-row]"));
    } catch (error) {
      logger.error("Button SFX action failed.", error);
      ui.notifications?.error?.(`Cassette Deck: ${error?.message ?? "ошибка настроек звуков"}`);
    }
  };

  async #persistSettings({ enabled, transportSfx }) {
    if (this.#writeInFlight) return { ok: false, skipped: true };
    this.#writeInFlight = true;
    const prevEnabled = Boolean(getSetting(SETTINGS.deckClickSfx));
    let firstWritten = false;
    try {
      await setSetting(SETTINGS.deckClickSfx, enabled);
      firstWritten = true;
      await setSetting(SETTINGS.transportSfx, transportSfx);
      return { ok: true };
    } catch (error) {
      if (firstWritten) {
        let rolledBack = prevEnabled === enabled;
        if (!rolledBack) {
          try {
            await setSetting(SETTINGS.deckClickSfx, prevEnabled);
            rolledBack = true;
          } catch (rollbackError) {
            logger.error("Button SFX rollback of deckClickSfx failed.", rollbackError);
          }
        }
        const detail = rolledBack
          ? "не удалось сохранить пути звуков; переключатель звуков возвращён в исходное состояние."
          : "частичное сохранение: переключатель звуков обновлён, но пути звуков не сохранились.";
        logger.error(`Button SFX partial persistence error: ${detail}`, error);
        ui.notifications?.error?.(`Cassette Deck: ${detail} (${error?.message ?? "ошибка"})`);
        if (this.rendered) await this.render({ force: true });
        return { ok: false, partial: !rolledBack, rolledBack, error };
      }
      throw error;
    } finally {
      this.#writeInFlight = false;
    }
  }

  async #save() {
    if (!game.user?.isGM) return ui.notifications.warn("Cassette Deck: эти настройки может менять только GM.");
    if (this.#writeInFlight) return false;
    const form = this.element.querySelector("[data-cd-button-sfx-form]");
    if (!form) return ui.notifications.warn("Cassette Deck: форма настроек не найдена.");
    const formData = new FormData(form);
    const actions = {};

    const invalidIds = [];
    for (const action of TRANSPORT_SFX_ACTIONS) {
      const path = String(formData.get(`sfx.${action.id}`) || "").trim();
      actions[action.id] = path;
      const invalid = Boolean(path) && !isSafeAudioPath(path, { allowRemote: false });
      if (invalid) invalidIds.push(action.id);
      const row = Array.from(form.querySelectorAll?.("[data-sfx-row]") ?? []).find((node) => node.dataset?.sfxAction === action.id);
      this.#setRowInvalid(row, invalid);
    }
    if (invalidIds.length) {
      ui.notifications.error(`Cassette Deck: небезопасный или неподдерживаемый путь SFX (${invalidIds.join(", ")}).`);
      return false;
    }

    const volume = Math.min(1, Math.max(0, Number(formData.get("volume") || 70) / 100));
    const fallbackSynth = formData.get("fallbackSynth") === "on";
    const enabled = formData.get("enabled") === "on";

    const persisted = await this.#persistSettings({
      enabled,
      transportSfx: normalizeTransportSfxSettings({ volume, fallbackSynth, actions })
    });
    if (!persisted.ok) return false;
    ui.notifications.info("Cassette Deck: звуки кнопок сохранены.");
    if (this.rendered) await this.render({ force: true });
    return true;
  }

  async #reset() {
    if (!game.user?.isGM) return ui.notifications.warn("Cassette Deck: эти настройки может менять только GM.");
    if (this.#writeInFlight) return false;
    const persisted = await this.#persistSettings({
      enabled: true,
      transportSfx: foundry.utils.deepClone(DEFAULT_TRANSPORT_SFX)
    });
    if (!persisted.ok) return false;
    ui.notifications.info("Cassette Deck: звуки кнопок сброшены.");
    if (this.rendered) await this.render({ force: true });
    return true;
  }

  async #test(action) {
    const form = this.element.querySelector("[data-cd-button-sfx-form]");
    if (!form) return ui.notifications.warn("Cassette Deck: форма настроек не найдена.");
    const formData = new FormData(form);
    const actions = {};
    for (const entry of TRANSPORT_SFX_ACTIONS) actions[entry.id] = String(formData.get(`sfx.${entry.id}`) || "").trim();
    const selectedPath = actions[action] ?? "";
    if (selectedPath && !isSafeAudioPath(selectedPath, { allowRemote: false })) {
      ui.notifications.warn("Cassette Deck: проверка не выполнена — небезопасный или неподдерживаемый путь SFX.");
      return false;
    }
    const volume = Math.min(1, Math.max(0, Number(formData.get("volume") || 70) / 100));
    const fallbackSynth = formData.get("fallbackSynth") === "on";
    await EffectsService.playTransportClick(action, {
      enabled: true,
      settingsOverride: normalizeTransportSfxSettings({ volume, fallbackSynth, actions })
    });
  }

  #browse(row) {
    const input = row?.querySelector?.("[data-sfx-path]");
    if (!input) return;
    const picker = foundry.applications?.apps?.FilePicker;
    const FilePickerClass = picker?.implementation ?? picker ?? globalThis.FilePicker;
    if (!FilePickerClass) return ui.notifications.warn("Cassette Deck: FilePicker недоступен.");
    new FilePickerClass({
      type: "audio",
      current: input.value || "",
      callback: (path) => {
        if (!this.rendered || !row?.isConnected) return;
        input.value = path;
        const cleanPath = String(path || "").trim();
        this.#setRowInvalid(row, Boolean(cleanPath) && !isSafeAudioPath(cleanPath, { allowRemote: false }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }).render(picker ? { force: true } : true);
  }

  #clear(row) {
    const input = row?.querySelector?.("[data-sfx-path]");
    if (!input) return;
    input.value = "";
    this.#setRowInvalid(row, false);
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async _preClose(options) {
    this.element?.removeEventListener?.("click", this.#onActionClick);
    this.element?.removeEventListener?.("input", this.#onPathChange);
    this.element?.removeEventListener?.("change", this.#onPathChange);
    await super._preClose?.(options);
  }
}
