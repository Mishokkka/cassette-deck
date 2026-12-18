import { DEFAULT_TRANSPORT_SFX, SETTINGS, TEMPLATES } from "../core/constants.mjs";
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

    if (action === "save-sfx") return this.#save();
    if (action === "reset-sfx") return this.#reset();
    if (action === "test-sfx") return this.#test(button.dataset.sfxAction);
    if (action === "browse-sfx") return this.#browse(button.closest("[data-sfx-row]"));
    if (action === "clear-sfx") return this.#clear(button.closest("[data-sfx-row]"));
  };

  async #save() {
    if (!game.user?.isGM) return ui.notifications.warn("Cassette Deck: эти настройки может менять только GM.");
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

    await setSetting(SETTINGS.deckClickSfx, enabled);
    await setSetting(SETTINGS.transportSfx, normalizeTransportSfxSettings({ volume, fallbackSynth, actions }));
    ui.notifications.info("Cassette Deck: звуки кнопок сохранены.");
    await this.render({ force: true });
  }

  async #reset() {
    if (!game.user?.isGM) return ui.notifications.warn("Cassette Deck: эти настройки может менять только GM.");
    await setSetting(SETTINGS.deckClickSfx, true);
    await setSetting(SETTINGS.transportSfx, foundry.utils.deepClone(DEFAULT_TRANSPORT_SFX));
    ui.notifications.info("Cassette Deck: звуки кнопок сброшены.");
    await this.render({ force: true });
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
