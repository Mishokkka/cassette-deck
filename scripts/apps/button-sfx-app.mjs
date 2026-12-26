import { DEFAULT_TRANSPORT_SFX, SETTINGS, TEMPLATES } from "../core/constants.mjs";
import { logger } from "../core/logger.mjs";
import { getSetting, setSetting } from "../core/settings.mjs";
import { isSafeAudioPath } from "../models/validators.mjs";
import { EffectsService, normalizeTransportSfxSettings, TRANSPORT_SFX_ACTIONS } from "../services/effects-service.mjs";

const AppApi = globalThis.foundry?.applications?.api ?? {};
const ApplicationV2 = AppApi.ApplicationV2 ?? class {};
const HandlebarsApplicationMixin = AppApi.HandlebarsApplicationMixin ?? ((Base) => Base);

let buttonSfxAppInstance = null;

export class CassetteButtonSfxApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "cassette-deck-button-sfx",
    classes: ["cassette-deck", "cd-button-sfx-app"],
    tag: "section",
    window: {
      frame: true,
      resizable: true,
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
  #dirty = false;
  #editGeneration = 0;
  #externalChangePending = false;
  #missedExternalChange = false;
  #closingApproved = false;
  #confirmingClose = false;
  #disposed = false;

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const sfx = normalizeTransportSfxSettings(getSetting(SETTINGS.transportSfx));
    const enabled = Boolean(getSetting(SETTINGS.deckClickSfx));

    return {
      ...context,
      isGM: Boolean(game.user?.isGM),
      enabled,
      fallbackSynth: Boolean(sfx.fallbackSynth),
      volume: Math.round(Number(sfx.volume ?? DEFAULT_TRANSPORT_SFX.volume) * 100),
      isDirty: this.#dirty,
      hasExternalChange: this.#externalChangePending,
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
    this.#disposed = false;
    buttonSfxAppInstance = this;
    this.element.removeEventListener("click", this.#onActionClick);
    this.element.removeEventListener("input", this.#onFormChange);
    this.element.removeEventListener("change", this.#onFormChange);
    this.element.removeEventListener("keydown", this.#onKeyDown);
    this.element.addEventListener("click", this.#onActionClick);
    this.element.addEventListener("input", this.#onFormChange);
    this.element.addEventListener("change", this.#onFormChange);
    this.element.addEventListener("keydown", this.#onKeyDown);
    this.#syncDirtyIndicator();
  }

  #isAlive() {
    return !this.#disposed && Boolean(this.rendered);
  }

  handleExternalChange() {
    if (!this.#isAlive()) return;
    if (this.#writeInFlight) {
      this.#missedExternalChange = true;
      return;
    }
    if (this.#dirty) {
      this.#externalChangePending = true;
      const banner = this.element?.querySelector?.("[data-cd-sfx-external-banner]");
      if (banner) banner.hidden = false;
      return;
    }
    void this.render({ force: true });
  }

  #markDirty() {
    this.#editGeneration += 1;
    this.#dirty = true;
    this.#syncDirtyIndicator();
  }

  #syncDirtyIndicator() {
    const saveBtn = this.element?.querySelector?.("[data-action='save-sfx']");
    saveBtn?.classList?.toggle("is-dirty", this.#dirty);
    const badge = this.element?.querySelector?.("[data-cd-dirty-badge]");
    if (badge) badge.hidden = !this.#dirty;
  }

  #setRowInvalid(row, invalid) {
    if (!row) return;
    const isInvalid = Boolean(invalid);
    row.classList?.toggle("is-invalid", isInvalid);
    const warning = row.querySelector?.("[data-sfx-warning]");
    if (warning) warning.hidden = !isInvalid;
    const input = row.querySelector?.("[data-sfx-path]") ?? row.querySelector?.("input[name^='sfx.']");
    input?.setAttribute?.("aria-invalid", String(isInvalid));
    const warningId = warning?.id || warning?.getAttribute?.("id") || (row.dataset?.sfxAction ? `cd-sfx-warning-${row.dataset.sfxAction}` : "");
    if (isInvalid && warningId) input?.setAttribute?.("aria-describedby", warningId);
    else input?.removeAttribute?.("aria-describedby");
  }

  #onKeyDown = (event) => {
    if (!(event?.ctrlKey || event?.metaKey)) return;
    if (String(event?.key || "").toLowerCase() !== "s") return;
    event.preventDefault();
    void this.#save().catch((error) => {
      logger.error("Button SFX shortcut save failed.", error);
      ui.notifications?.error?.(`Cassette Deck: ${error?.message ?? "ошибка настроек звуков"}`);
    });
  };

  #onFormChange = (event) => {
    const target = event?.target;
    if (!target || !this.element?.contains?.(target)) return;
    const form = target.closest?.("[data-cd-button-sfx-form]");
    if (!form) return;

    if (target.matches?.("[data-sfx-volume-range]")) {
      const num = form.querySelector?.("[data-sfx-volume-number]") ?? form.querySelector?.("input[name='volume']");
      if (num) num.value = String(target.value ?? "");
    } else if (target.matches?.("[data-sfx-volume-number], input[name='volume']")) {
      const range = form.querySelector?.("[data-sfx-volume-range]");
      const parsed = Number(target.value);
      if (range && Number.isFinite(parsed)) {
        range.value = String(Math.min(100, Math.max(0, Math.round(parsed))));
      }
    } else if (target.matches?.("[data-sfx-path]")) {
      const path = String(target.value || "").trim();
      const invalid = Boolean(path) && !isSafeAudioPath(path, { allowRemote: false });
      this.#setRowInvalid(target.closest?.("[data-sfx-row]"), invalid);
    }

    this.#markDirty();
  };

  #onActionClick = async (event) => {
    const button = event.target?.closest?.("[data-action]");
    if (!button || !this.element?.contains?.(button)) return;
    if (button.closest?.(".window-header")) return;
    event.preventDefault();
    const action = button?.dataset?.action;
    if (!action) return;

    try {
      if (action === "save-sfx") return await this.#save();
      if (action === "reset-sfx") return await this.#reset();
      if (action === "reload-sfx") return await this.#reload();
      if (action === "test-sfx") return await this.#test(button.dataset.sfxAction);
      if (action === "browse-sfx") return this.#browse(button.closest("[data-sfx-row]"));
      if (action === "clear-sfx") return this.#clear(button.closest("[data-sfx-row]"));
    } catch (error) {
      logger.error("Button SFX action failed.", error);
      ui.notifications?.error?.(`Cassette Deck: ${error?.message ?? "ошибка настроек звуков"}`);
    }
  };

  async #reload() {
    this.#dirty = false;
    this.#externalChangePending = false;
    if (this.#isAlive()) await this.render({ force: true });
  }

  async #persistSettings({ enabled, transportSfx }) {
    if (this.#writeInFlight) return { ok: false, skipped: true };
    this.#missedExternalChange = false;
    this.#writeInFlight = true;
    const prevEnabled = Boolean(getSetting(SETTINGS.deckClickSfx));
    let pathsWritten = false;
    let succeeded = false;
    try {
      await setSetting(SETTINGS.transportSfx, transportSfx);
      pathsWritten = true;
      // Clear our own synchronous transportSfx hook echo so a failure on deckClickSfx
      // does not falsely claim another window modified settings.
      this.#missedExternalChange = false;
      if (enabled !== prevEnabled) {
        await setSetting(SETTINGS.deckClickSfx, enabled);
      }
      succeeded = true;
      return { ok: true };
    } catch (error) {
      if (pathsWritten) {
        // Do NOT issue an unversioned compensating rollback write against world settings,
        // which could overwrite another GM's concurrent save, and do NOT re-render the form
        // so the GM's entered inputs remain intact for an immediate retry.
        const detail = "частичное сохранение: пути звуков сохранены, но не удалось обновить переключатель звуков.";
        logger.error(`Button SFX partial persistence error: ${detail}`, error);
        ui.notifications?.error?.(`Cassette Deck: ${detail} (${error?.message ?? "ошибка"})`);
        return { ok: false, partial: true, error };
      }
      throw error;
    } finally {
      this.#writeInFlight = false;
      const missed = this.#missedExternalChange;
      this.#missedExternalChange = false;
      if (!succeeded && missed && this.#isAlive()) {
        queueMicrotask(() => {
          if (this.#isAlive()) this.handleExternalChange();
        });
      }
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
    const submitGeneration = this.#editGeneration;

    const persisted = await this.#persistSettings({
      enabled,
      transportSfx: normalizeTransportSfxSettings({ volume, fallbackSynth, actions })
    });
    if (!persisted.ok) return false;
    if (submitGeneration === this.#editGeneration) {
      this.#dirty = false;
      this.#externalChangePending = false;
    }
    ui.notifications.info("Cassette Deck: звуки кнопок сохранены.");
    if (this.#isAlive() && submitGeneration === this.#editGeneration) await this.render({ force: true });
    return true;
  }

  async #reset() {
    if (!game.user?.isGM) return ui.notifications.warn("Cassette Deck: эти настройки может менять только GM.");
    if (this.#writeInFlight) return false;

    const message = "Сбросить все пользовательские пути звуков кнопок к значениям по умолчанию и снова включить «Включить звуки кнопок»?";
    const dialogApi = globalThis.foundry?.applications?.api?.DialogV2;
    const confirmed = dialogApi?.confirm
      ? await dialogApi.confirm({
        window: { title: "Сбросить звуки кнопок" },
        content: `<p>${globalThis.foundry?.utils?.escapeHTML ? globalThis.foundry.utils.escapeHTML(message) : message}</p>`,
        yes: { label: "Сбросить", icon: "fa-solid fa-rotate-left" },
        no: { label: "Отмена" }
      })
      : globalThis.confirm(message);
    if (!confirmed || !this.#isAlive() || this.#writeInFlight) return false;

    const submitGeneration = this.#editGeneration;
    const persisted = await this.#persistSettings({
      enabled: true,
      transportSfx: foundry.utils.deepClone(DEFAULT_TRANSPORT_SFX)
    });
    if (!persisted.ok) return false;
    if (submitGeneration === this.#editGeneration) {
      this.#dirty = false;
      this.#externalChangePending = false;
    }
    ui.notifications.info("Cassette Deck: звуки кнопок сброшены.");
    if (this.#isAlive() && submitGeneration === this.#editGeneration) await this.render({ force: true });
    return true;
  }

  async #test(action) {
    if (!game.user?.isGM) return ui.notifications?.warn?.("Cassette Deck: эти настройки может проверять только GM.");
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
    const result = await EffectsService.playTransportClick(action, {
      enabled: true,
      detailed: true,
      settingsOverride: normalizeTransportSfxSettings({ volume, fallbackSynth, actions })
    });
    if (result?.fallbackUsed) {
      ui.notifications?.warn?.("Cassette Deck: файл звука не удалось воспроизвести — проигран синтетический щелчок (fallback).");
    } else if (!result?.ok) {
      if (result?.reason === "muted") {
        ui.notifications?.warn?.("Cassette Deck: проверка не слышна — личный звук плеера отключён или на нуле.");
      } else if (result?.reason === "file-failed") {
        ui.notifications?.warn?.("Cassette Deck: файл звука не удалось воспроизвести — проверьте путь и формат.");
      } else if (result?.reason === "no-sound") {
        ui.notifications?.warn?.("Cassette Deck: файл не выбран, а синтетический fallback выключен.");
      } else {
        ui.notifications?.warn?.("Cassette Deck: не удалось воспроизвести звук проверки.");
      }
    }
    return result;
  }

  #browse(row) {
    if (!game.user?.isGM) return ui.notifications?.warn?.("Cassette Deck: эти настройки может менять только GM.");
    const input = row?.querySelector?.("[data-sfx-path]");
    if (!input) return;
    const picker = foundry.applications?.apps?.FilePicker;
    const FilePickerClass = picker?.implementation ?? picker ?? globalThis.FilePicker;
    if (!FilePickerClass) return ui.notifications.warn("Cassette Deck: FilePicker недоступен.");
    new FilePickerClass({
      type: "audio",
      current: input.value || "",
      callback: (path) => {
        if (!this.#isAlive() || !row?.isConnected) return;
        input.value = path;
        const cleanPath = String(path || "").trim();
        this.#setRowInvalid(row, Boolean(cleanPath) && !isSafeAudioPath(cleanPath, { allowRemote: false }));
        this.#markDirty();
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }).render(picker ? { force: true } : true);
  }

  #clear(row) {
    const input = row?.querySelector?.("[data-sfx-path]");
    if (!input) return;
    input.value = "";
    this.#setRowInvalid(row, false);
    this.#markDirty();
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async #confirmDiscard() {
    if (!this.#dirty) return true;
    const message = "Есть несохранённые изменения звуков кнопок. Отбросить их перед закрытием?";
    const dialogApi = globalThis.foundry?.applications?.api?.DialogV2;
    const confirmed = dialogApi?.confirm
      ? await dialogApi.confirm({
        window: { title: "Несохранённые изменения" },
        content: `<p>${globalThis.foundry?.utils?.escapeHTML ? globalThis.foundry.utils.escapeHTML(message) : message}</p>`,
        yes: { label: "Отбросить", icon: "fa-solid fa-triangle-exclamation" },
        no: { label: "Остаться" }
      })
      : globalThis.confirm(message);
    if (confirmed) {
      this.#dirty = false;
      this.#externalChangePending = false;
    }
    return Boolean(confirmed);
  }

  async close(options = {}) {
    if (!options?.forceClose && !this.#closingApproved) {
      if (this.#confirmingClose) return this;
      this.#confirmingClose = true;
      let confirmed;
      try { confirmed = await this.#confirmDiscard(); }
      finally { this.#confirmingClose = false; }
      if (!confirmed) return this;
    }
    this.#closingApproved = true;
    try { return await super.close(options); }
    finally { this.#closingApproved = false; }
  }

  async _preClose(options) {
    this.#disposed = true;
    this.#missedExternalChange = false;
    this.element?.removeEventListener?.("click", this.#onActionClick);
    this.element?.removeEventListener?.("input", this.#onFormChange);
    this.element?.removeEventListener?.("change", this.#onFormChange);
    this.element?.removeEventListener?.("keydown", this.#onKeyDown);
    if (buttonSfxAppInstance === this) buttonSfxAppInstance = null;
    await super._preClose?.(options);
  }
}

export function getButtonSfxApp() {
  return buttonSfxAppInstance;
}

export async function openButtonSfxApp({ force = true } = {}) {
  if (!game.user?.isGM) {
    ui.notifications?.warn?.("Cassette Deck: эти настройки может открывать только GM.");
    return null;
  }
  if (!buttonSfxAppInstance) buttonSfxAppInstance = new CassetteButtonSfxApp();
  if (!buttonSfxAppInstance.rendered) {
    await buttonSfxAppInstance.render({ force: true });
  }
  if (force) buttonSfxAppInstance.bringToFront?.();
  return buttonSfxAppInstance;
}
