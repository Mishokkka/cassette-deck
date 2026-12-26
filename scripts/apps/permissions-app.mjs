import { MODULE_TITLE, SCHEMA_VERSIONS, TEMPLATES } from "../core/constants.mjs";
import { logger } from "../core/logger.mjs";
import {
  buildControllerPreset,
  buildLockedPreset,
  buildViewerPreset,
  normalizePermissionOverrides,
  normalizePermissionSet,
  PERMISSION_DEFINITIONS,
  readPermissions,
  resetPermissions,
  savePermissions
} from "../core/permissions.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

let permissionsAppInstance = null;

export class CassettePermissionsApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "cassette-deck-permissions",
    classes: ["cassette-deck", "cd-permissions-app"],
    tag: "section",
    window: {
      frame: true,
      resizable: true,
      title: "Cassette Deck: права управления",
      icon: "fa-solid fa-user-lock"
    },
    position: {
      width: 960,
      height: 620
    }
  };

  static PARTS = {
    body: {
      template: TEMPLATES.permissions
    }
  };

  #dirty = false;
  #editGeneration = 0;
  #externalChangePending = false;
  #missedExternalChange = false;
  #closingApproved = false;
  #confirmingClose = false;
  #writeInFlight = false;
  #disposed = false;

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const permissions = readPermissions();
    const playerUsers = game.users.contents
      .filter((user) => !user.isGM)
      .sort((a, b) => a.name.localeCompare(b.name));

    const rows = [
      this.#buildRow({
        id: "defaultPlayer",
        label: "Все игроки по умолчанию",
        sublabel: "База для новых и не настроенных пользователей",
        kind: "default",
        permissions: permissions.defaultPlayer,
        defaultPermissions: permissions.defaultPlayer
      }),
      ...playerUsers.map((user) => this.#buildRow({
        id: user.id,
        label: user.name,
        sublabel: user.active ? "онлайн" : "оффлайн",
        kind: "user",
        permissions: normalizePermissionSet(permissions.users?.[user.id] ?? {}, permissions.defaultPlayer),
        defaultPermissions: permissions.defaultPlayer,
        overrides: permissions.users?.[user.id] ?? {},
        active: user.active
      }))
    ];

    return {
      ...context,
      moduleTitle: MODULE_TITLE,
      isGM: game.user.isGM,
      definitions: PERMISSION_DEFINITIONS,
      rows,
      hasUsers: playerUsers.length > 0,
      userCount: playerUsers.length,
      isDirty: this.#dirty,
      hasExternalChange: this.#externalChangePending
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.#disposed = false;

    this.element.removeEventListener("click", this.#onActionClick);
    this.element.removeEventListener("change", this.#onPermissionChange);
    this.element.removeEventListener("keydown", this.#onKeyDown);
    this.element.addEventListener("click", this.#onActionClick);
    this.element.addEventListener("change", this.#onPermissionChange);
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
      const banner = this.element?.querySelector?.("[data-cd-permissions-external-banner]");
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
    const saveBtn = this.element?.querySelector?.("[data-action='save-permissions']");
    saveBtn?.classList?.toggle("is-dirty", this.#dirty);
    const badge = this.element?.querySelector?.("[data-cd-dirty-badge]");
    if (badge) badge.hidden = !this.#dirty;
  }

  #onKeyDown = (event) => {
    if (!(event?.ctrlKey || event?.metaKey)) return;
    if (String(event?.key || "").toLowerCase() !== "s") return;
    event.preventDefault();
    void this.#savePermissions().catch((error) => {
      logger.error("Permissions shortcut save failed.", error);
      ui.notifications?.error?.(`Cassette Deck: ${error?.message ?? "ошибка прав"}`);
    });
  };

  #onActionClick = async (event) => {
    const element = event.target?.closest?.("[data-action]");
    if (!element || !this.element?.contains?.(element)) return;
    if (element.closest?.(".window-header")) return;
    event.preventDefault();
    const action = element?.dataset?.action;
    if (!action) return;

    try {
      switch (action) {
        case "save-permissions":
          return await this.#savePermissions();
        case "reset-permissions":
          return await this.#resetPermissions();
        case "reload-permissions":
          return await this.#reloadPermissions();
        case "apply-controller-preset":
          return this.#applyPreset(element.closest("[data-permission-row]"), buildControllerPreset());
        case "apply-viewer-preset":
          return this.#applyPreset(element.closest("[data-permission-row]"), buildViewerPreset());
        case "apply-locked-preset":
          return this.#applyPreset(element.closest("[data-permission-row]"), buildLockedPreset());
        case "copy-default-preset":
          return this.#copyDefaultToRow(element.closest("[data-permission-row]"));
        default:
          logger.warn(`Unknown permissions action: ${action}`);
      }
    } catch (error) {
      logger.error("Permissions action failed.", error);
      ui.notifications.error(`Cassette Deck: ${error?.message ?? "ошибка прав"}`);
    }
  };

  #onPermissionChange = (event) => {
    const presetSelect = event.target?.closest?.("[data-action-preset]");
    if (presetSelect && this.element?.contains?.(presetSelect)) {
      const choice = String(presetSelect.value || "");
      const row = presetSelect.closest("[data-permission-row]");
      presetSelect.value = "";
      if (!row || !choice) return;
      if (choice === "controller") this.#applyPreset(row, buildControllerPreset());
      else if (choice === "viewer") this.#applyPreset(row, buildViewerPreset());
      else if (choice === "locked") this.#applyPreset(row, buildLockedPreset());
      else if (choice === "default") this.#copyDefaultToRow(row);
      return;
    }

    const input = event.target?.closest?.("[data-permission-key]");
    if (!input || !this.element?.contains?.(input)) return;
    const row = input.closest("[data-permission-row]");
    if (!row) return;

    if (row.dataset.rowKind === "user") {
      this.#syncRowInheritance(row);
      this.#markDirty();
      return;
    }

    if (row.dataset.rowKind === "default") {
      this.#propagateDefaultToInheritedRows();
      this.#syncAllUserInheritance();
      this.#markDirty();
    }
  };

  #getDefaultRow() {
    return this.element?.querySelector?.("[data-permission-row][data-row-kind='default']") ?? null;
  }

  #syncRowInheritance(row) {
    if (!row || row.dataset.rowKind !== "user") return;
    const defaultRow = this.#getDefaultRow();
    for (const definition of PERMISSION_DEFINITIONS) {
      const target = row.querySelector?.(`[data-permission-key='${definition.key}']`);
      if (!target) continue;
      const source = defaultRow?.querySelector?.(`[data-permission-key='${definition.key}']`);
      const overridden = source ? Boolean(target.checked) !== Boolean(source.checked) : true;
      target.dataset.inherited = overridden ? "false" : "true";
      const label = target.closest?.(".cd-permission-check");
      label?.classList?.toggle("is-overridden", overridden);
      label?.classList?.toggle("is-inherited", !overridden);
      const mark = label?.querySelector?.(".cd-permission-check__mark");
      if (mark) mark.hidden = !overridden;
    }
  }

  #syncAllUserInheritance() {
    for (const row of this.element?.querySelectorAll?.("[data-permission-row][data-row-kind='user']") ?? []) {
      this.#syncRowInheritance(row);
    }
  }

  #propagateDefaultToInheritedRows() {
    const defaultRow = this.#getDefaultRow();
    if (!defaultRow) return;
    for (const definition of PERMISSION_DEFINITIONS) {
      const source = defaultRow.querySelector(`[data-permission-key='${definition.key}']`);
      if (!source) continue;
      for (const row of this.element.querySelectorAll("[data-permission-row][data-row-kind='user']")) {
        const target = row.querySelector(`[data-permission-key='${definition.key}']`);
        if (target?.dataset?.inherited === "true") target.checked = source.checked;
      }
    }
  }

  async #reloadPermissions() {
    this.#dirty = false;
    this.#externalChangePending = false;
    if (this.#isAlive()) await this.render({ force: true });
  }

  async #savePermissions({ silent = false } = {}) {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: права может менять только GM.");
    if (this.#writeInFlight) return false;

    const permissions = this.#collectPermissionsFromForm();
    const submitGeneration = this.#editGeneration;
    let succeeded = false;
    this.#missedExternalChange = false;
    this.#writeInFlight = true;
    try {
      await savePermissions(permissions);
      succeeded = true;
      if (submitGeneration === this.#editGeneration) {
        this.#dirty = false;
        this.#externalChangePending = false;
      }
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
    if (!silent) ui.notifications.info("Cassette Deck: права сохранены.");
    if (this.#isAlive() && submitGeneration === this.#editGeneration) await this.render({ force: true });
    return true;
  }

  async #resetPermissions() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: права может менять только GM.");
    if (this.#writeInFlight) return false;

    const dialogApi = foundry.applications.api.DialogV2;
    const confirmed = dialogApi?.confirm
      ? await dialogApi.confirm({
        window: { title: "Сбросить права" },
        content: "<p>Сбросить все права Cassette Deck к значениям по умолчанию?</p>",
        yes: { label: "Сбросить", icon: "fa-solid fa-rotate-left" },
        no: { label: "Отмена" }
      })
      : globalThis.confirm("Сбросить все права Cassette Deck к значениям по умолчанию?");

    if (!confirmed || !this.#isAlive() || this.#writeInFlight) return false;

    const submitGeneration = this.#editGeneration;
    let succeeded = false;
    this.#missedExternalChange = false;
    this.#writeInFlight = true;
    try {
      await resetPermissions();
      succeeded = true;
      if (submitGeneration === this.#editGeneration) {
        this.#dirty = false;
        this.#externalChangePending = false;
      }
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
    ui.notifications.info("Cassette Deck: права сброшены.");
    if (this.#isAlive() && submitGeneration === this.#editGeneration) await this.render({ force: true });
    return true;
  }

  #applyPreset(row, preset) {
    if (!row) return;
    for (const definition of PERMISSION_DEFINITIONS) {
      const input = row.querySelector(`[data-permission-key='${definition.key}']`);
      if (!input) continue;
      input.checked = Boolean(preset[definition.key]);
    }
    if (row.dataset.rowKind === "default") {
      this.#propagateDefaultToInheritedRows();
      this.#syncAllUserInheritance();
    } else {
      this.#syncRowInheritance(row);
    }
    this.#markDirty();
  }

  #copyDefaultToRow(row) {
    if (!row || row.dataset.rowKind !== "user") return;
    const defaultRow = this.#getDefaultRow();
    if (!defaultRow) return;

    for (const definition of PERMISSION_DEFINITIONS) {
      const source = defaultRow.querySelector(`[data-permission-key='${definition.key}']`);
      const target = row.querySelector(`[data-permission-key='${definition.key}']`);
      if (source && target) {
        target.checked = source.checked;
        target.dataset.inherited = "true";
      }
    }
    this.#syncRowInheritance(row);
    this.#markDirty();
  }

  #collectPermissionsFromForm() {
    const root = this.element.querySelector("[data-cd-permissions]");
    if (!root) throw new Error("Permissions form is not rendered.");

    const result = {
      schemaVersion: SCHEMA_VERSIONS.permissions,
      defaultPlayer: {},
      users: {}
    };

    for (const row of root.querySelectorAll("[data-permission-row]")) {
      const kind = row.dataset.rowKind;
      const rowId = row.dataset.rowId;
      const values = {};

      for (const definition of PERMISSION_DEFINITIONS) {
        const input = row.querySelector(`[data-permission-key='${definition.key}']`);
        values[definition.key] = Boolean(input?.checked);
      }

      if (kind === "default") result.defaultPlayer = normalizePermissionSet(values);
      else if (kind === "user" && rowId) {
        const overrides = normalizePermissionOverrides(values, result.defaultPlayer);
        if (Object.keys(overrides).length) result.users[rowId] = overrides;
      }
    }

    return result;
  }

  async #confirmDiscard() {
    if (!this.#dirty) return true;
    const message = "Есть несохранённые изменения прав. Отбросить их перед закрытием?";
    const dialogApi = foundry.applications.api.DialogV2;
    const confirmed = dialogApi?.confirm
      ? await dialogApi.confirm({
        window: { title: "Несохранённые изменения" },
        content: `<p>${foundry.utils.escapeHTML(message)}</p>`,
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
    this.element?.removeEventListener?.("change", this.#onPermissionChange);
    this.element?.removeEventListener?.("keydown", this.#onKeyDown);
    if (permissionsAppInstance === this) permissionsAppInstance = null;
    await super._preClose?.(options);
  }

  #buildRow({ id, label, sublabel, kind, permissions, defaultPermissions = null, active = false }) {
    const normalized = normalizePermissionSet(permissions);
    const defaultNormalized = normalizePermissionSet(defaultPermissions ?? permissions);
    return {
      id,
      label,
      sublabel,
      kind,
      isDefault: kind === "default",
      active,
      values: PERMISSION_DEFINITIONS.map((definition) => {
        const checked = Boolean(normalized[definition.key]);
        const defaultChecked = Boolean(defaultNormalized[definition.key]);
        const overridden = kind === "user" && checked !== defaultChecked;
        return {
          ...definition,
          checked,
          overridden,
          inherited: kind === "user" && !overridden
        };
      })
    };
  }
}

export function getPermissionsApp() {
  return permissionsAppInstance;
}

export async function openPermissionsApp({ force = true } = {}) {
  if (!game.user.isGM) {
    ui.notifications.warn("Cassette Deck: права может открывать только GM.");
    return null;
  }

  if (!permissionsAppInstance) permissionsAppInstance = new CassettePermissionsApp();
  if (!permissionsAppInstance.rendered) {
    await permissionsAppInstance.render({ force: true });
  }
  if (force) permissionsAppInstance.bringToFront?.();
  return permissionsAppInstance;
}
