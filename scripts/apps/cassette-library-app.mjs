import { MODULE_ID, MODULE_TITLE, SCHEMA_VERSIONS, TEMPLATES } from "../core/constants.mjs";
import { logger } from "../core/logger.mjs";
import { saveJsonFile } from "../core/file-utils.mjs";
import { getEffectPresetChoices } from "../services/effects-service.mjs";
import { CASSETTE_ACCESS_MODES, createEmptyTrack, normalizeCassetteLabel } from "../models/cassette.mjs";
import { isSafeAudioPath } from "../models/validators.mjs";
import { clampNumber, normalizeDuration } from "../core/utils.mjs";
import { PreloadService } from "../services/preload-service.mjs";
import { LibraryPreviewController } from "../services/audio/library-preview-controller.mjs";
import { openPermissionsApp } from "./permissions-app.mjs";
import {
  createCassette,
  deleteCassette,
  duplicateCassette,
  getLastWrittenLibraryRevision,
  importLibrary,
  previewLibraryImport,
  moveCassette,
  normalizeLibrarySort,
  getCassetteById,
  readLibrary,
  saveCassette
} from "../services/library-service.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

let libraryAppInstance = null;

export class CassetteLibraryApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "cassette-deck-library",
    classes: ["cassette-deck", "cd-library-app"],
    tag: "section",
    window: {
      frame: true,
      resizable: true,
      title: "Cassette Deck: библиотека кассет",
      icon: "fa-solid fa-compact-disc"
    },
    position: {
      width: 860,
      height: 660
    }
  };

  static PARTS = {
    body: {
      template: TEMPLATES.library
    }
  };

  #selectedCassetteId = null;
  #dirty = false;
  #draft = null;
  #draftBaseRevision = null;
  #lastSelfSavedRevision = null;
  #writeInFlightCount = 0;
  #awaitingEchoRevision = null;
  #awaitingEchoIncompatible = false;
  #missedExternalLibrary = null;
  #renderedRevision = null;
  #pendingSelectedCassetteId = undefined;
  #conflictRevision = null;
  #editGeneration = 0;
  #draftSessionId = 0;
  #disposed = false;
  #closingApproved = false;
  #confirmingClose = false;
  #importInput = null;
  #searchQuery = "";
  #pendingUiState = null;
  #previewController;

  constructor(options = {}) {
    super(options);
    this.#previewController = new LibraryPreviewController({
      createHandle: options?.createPreviewHandle ?? null,
      onStateChange: () => this.#syncPreviewButtons()
    });
  }

  refreshPreviewVolume() {
    return this.#previewController.refreshPersonalVolume();
  }

  stopPreview() {
    this.#previewController.stop();
  }

  getPreviewState() {
    return this.#previewController.getState();
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const library = readLibrary();
    const cassettes = library.cassettes ?? [];
    let selected = null;
    if (this.#dirty && this.#draft) {
      this.#selectedCassetteId = this.#draft.id;
      selected = this.#draft;
    } else {
      this.#draft = null;
      this.#draftBaseRevision = library.revision;
      if (!this.#selectedCassetteId && cassettes.length > 0) this.#selectedCassetteId = cassettes[0].id;
      if (this.#selectedCassetteId && !cassettes.some((cassette) => cassette.id === this.#selectedCassetteId)) {
        this.#selectedCassetteId = cassettes[0]?.id ?? null;
      }
      selected = this.#selectedCassetteId
        ? cassettes.find((cassette) => cassette.id === this.#selectedCassetteId) ?? null
        : null;
    }
    const decoratedSelected = selected ? this.#decorateCassette(selected) : null;
    const accessMode = decoratedSelected?.access?.mode ?? "unlocked";
    const hasConflict = Boolean(this.#dirty && this.#conflictRevision !== null && this.#conflictRevision !== this.#draftBaseRevision);
    const selectedIndex = cassettes.findIndex((cassette) => cassette.id === this.#selectedCassetteId);
    const searchNeedle = this.#searchQuery.trim().toLowerCase();
    this.#renderedRevision = library.revision;
    const cassetteItems = cassettes.map((cassette) => {
      const searchText = this.#buildCassetteSearchText(cassette);
      return {
        id: cassette.id,
        title: cassette.title,
        discovered: Boolean(cassette.discovered),
        selected: cassette.id === this.#selectedCassetteId,
        trackCount: Array.isArray(cassette.tracks) ? cassette.tracks.length : 0,
        searchText,
        hiddenByFilter: Boolean(searchNeedle) && !searchText.includes(searchNeedle)
      };
    });

    return {
      ...context,
      moduleTitle: MODULE_TITLE,
      isGM: game.user.isGM,
      cassettes: cassetteItems,
      hasFilterMatches: cassetteItems.some((item) => !item.hiddenByFilter),
      selected: decoratedSelected,
      hasCassettes: cassettes.length > 0,
      hasMultipleTracks: Boolean((decoratedSelected?.tracks?.length ?? 0) > 1),
      searchQuery: this.#searchQuery,
      isDirty: this.#dirty,
      canMoveCassetteUp: selectedIndex > 0,
      canMoveCassetteDown: selectedIndex >= 0 && selectedIndex < cassettes.length - 1,
      presetChoices: getEffectPresetChoices().map((preset) => ({
        ...preset,
        selected: preset.id === (decoratedSelected?.effects?.preset ?? "clean")
      })),
      labelFontChoices: this.#getLabelFontChoices(decoratedSelected?.label?.font ?? ""),
      accessModes: this.#getAccessModes(decoratedSelected?.access?.mode ?? "unlocked"),
      hasConflict,
      conflictRevision: this.#conflictRevision,
      showAccessUsers: accessMode === "users",
      showAccessRoles: accessMode === "roles",
      accessUsers: this.#getAccessUsers(decoratedSelected),
      accessRoles: this.#getAccessRoles(decoratedSelected)
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.#disposed = false;

    this.element.removeEventListener("click", this.#onActionClick);
    this.element.removeEventListener("input", this.#onFormInput);
    this.element.removeEventListener("change", this.#onFormChange);
    this.element.removeEventListener("keydown", this.#onKeyDown);
    this.element.addEventListener("click", this.#onActionClick);
    this.element.addEventListener("input", this.#onFormInput);
    this.element.addEventListener("change", this.#onFormChange);
    this.element.addEventListener("keydown", this.#onKeyDown);

    this.#importInput?.removeEventListener?.("change", this.#onImportFileSelected);
    this.#importInput = this.element.querySelector("[data-cd-import-input]");
    this.#importInput?.addEventListener("change", this.#onImportFileSelected);
    this.#updateAccessSectionVisibility();
    this.#syncPreviewButtons();
    this.#syncDirtyIndicator();
    this.#restoreUiState();
  }

  #isAlive() {
    return !this.#disposed && Boolean(this.rendered);
  }

  refreshUsers() {
    if (!this.#isAlive() || this.#dirty) return;
    void this.render({ force: true });
  }

  #resetDraftState(revision = readLibrary().revision) {
    this.#draftSessionId += 1;
    this.#dirty = false;
    this.#draft = null;
    this.#conflictRevision = null;
    const base = Number(revision ?? 0) || 0;
    const localRev = Number(readLibrary().revision ?? 0) || 0;
    this.#draftBaseRevision = this.#awaitingEchoRevision !== null && localRev < this.#awaitingEchoRevision
      ? Math.max(base, this.#awaitingEchoRevision)
      : base;
  }

  #canStartWrite() {
    if (this.#writeInFlightCount > 0) return false;
    if (this.#awaitingEchoRevision !== null) {
      if (readLibrary().revision >= this.#awaitingEchoRevision) {
        this.#awaitingEchoRevision = null;
      } else {
        ui.notifications.warn("Cassette Deck: дождитесь завершения синхронизации библиотеки.");
        return false;
      }
    }
    return true;
  }

  async #handleWriteConflict(error, { keepDraft = false } = {}) {
    if (!this.#isAlive()) return;
    const conflictRev = Math.max(Number(readLibrary().revision ?? 0) || 0, Number(error?.details?.actualRevision ?? 0) || 0);
    if (keepDraft) {
      this.#dirty = true;
      this.#conflictRevision = conflictRev;
    } else {
      this.#resetDraftState(readLibrary().revision);
    }
    ui.notifications.error(`Cassette Deck: ${error?.message ?? "конфликт ревизии библиотеки"}`);
    if (!this.#isAlive()) return;
    await this.render({ force: true });
  }

  async #finishLibraryWrite({
    selectedCassetteId = undefined,
    writtenRevision = null,
    submitGeneration = null,
    submitSessionId = null,
    rebaseEditedDraft = false
  } = {}) {
    if (!this.#isAlive()) return;
    const localRev = Number(readLibrary().revision ?? 0) || 0;
    const targetRev = writtenRevision !== null && Number.isFinite(Number(writtenRevision))
      ? Number(writtenRevision)
      : (this.#lastSelfSavedRevision ?? localRev);
    const nextBaseRev = Math.max(localRev, targetRev);
    const sessionChanged = submitSessionId !== null && submitSessionId !== this.#draftSessionId;
    if (sessionChanged) {
      // The user switched cassettes or reset the draft while this write was in flight.
      // Never transfer targetRev onto a newly opened draft from an older revision.
      this.#pendingSelectedCassetteId = undefined;
      this.#awaitingEchoRevision = localRev < targetRev ? targetRev : null;
      if (this.#dirty) {
        if (this.#draftBaseRevision !== null && nextBaseRev !== this.#draftBaseRevision) {
          this.#conflictRevision = nextBaseRev;
          if (this.#isAlive()) await this.render({ force: true });
        }
      } else if (localRev >= targetRev && this.#renderedRevision !== localRev) {
        this.#resetDraftState(localRev);
        if (this.#isAlive()) await this.render({ force: true });
      }
      return;
    }
    const editedDuringWrite = submitGeneration !== null && submitGeneration !== this.#editGeneration;
    if (editedDuringWrite) {
      this.#dirty = true;
      this.#pendingSelectedCassetteId = undefined;
      this.#awaitingEchoRevision = localRev < targetRev ? targetRev : null;
      if (rebaseEditedDraft) {
        this.#draftBaseRevision = targetRev;
        if (localRev > targetRev) {
          this.#conflictRevision = localRev;
          if (this.#isAlive()) await this.render({ force: true });
        } else {
          this.#conflictRevision = null;
        }
      } else if (this.#draftBaseRevision !== null && nextBaseRev !== this.#draftBaseRevision) {
        // Incompatible write (import/delete/move/normalize/create/duplicate):
        // preserve the user's new edits as a conflicting draft without advancing base revision.
        this.#conflictRevision = nextBaseRev;
        if (this.#isAlive()) await this.render({ force: true });
      }
      return;
    }
    if (localRev >= targetRev) {
      this.#resetDraftState(nextBaseRev);
      this.#awaitingEchoRevision = null;
      this.#awaitingEchoIncompatible = false;
      if (selectedCassetteId !== undefined) this.#selectedCassetteId = selectedCassetteId;
      this.#pendingSelectedCassetteId = undefined;
      if (!this.#isAlive()) return;
      await this.render({ force: true });
    } else {
      // Secondary GM: RPC resolved before Foundry delivered updateSetting(targetRev).
      // For incompatible writes (delete/import/move/normalize/create/duplicate), do NOT advance
      // #draftBaseRevision onto targetRev until the setting echo arrives & re-renders, so edits
      // typed into the stale DOM during the echo gap become a visible conflict instead of
      // silently resurrecting a deleted cassette or overwriting an import.
      this.#awaitingEchoRevision = targetRev;
      this.#awaitingEchoIncompatible = !rebaseEditedDraft;
      this.#pendingSelectedCassetteId = selectedCassetteId;
      this.#resetDraftState(rebaseEditedDraft ? nextBaseRev : localRev);
      if (!rebaseEditedDraft) this.#draftBaseRevision = localRev;
    }
  }

  handleExternalLibraryChange(incomingLibrary = null) {
    if (!this.#isAlive()) return;
    const currentRevision = Number(incomingLibrary?.revision ?? readLibrary().revision ?? 0) || 0;
    if (this.#writeInFlightCount > 0) {
      this.#missedExternalLibrary = incomingLibrary ?? readLibrary();
      return;
    }
    const wasIncompatibleEcho = this.#awaitingEchoIncompatible;
    if (this.#awaitingEchoRevision !== null && currentRevision >= this.#awaitingEchoRevision) {
      this.#awaitingEchoRevision = null;
      this.#awaitingEchoIncompatible = false;
    }
    const matchedOrPassedSelf = this.#lastSelfSavedRevision !== null && currentRevision >= this.#lastSelfSavedRevision;
    const exactSelfEcho = this.#lastSelfSavedRevision !== null && currentRevision === this.#lastSelfSavedRevision;
    if (this.#dirty) {
      if (matchedOrPassedSelf) {
        this.#lastSelfSavedRevision = null;
        this.#pendingSelectedCassetteId = undefined;
        if (exactSelfEcho && !wasIncompatibleEcho) return;
      }
      if (this.#draftBaseRevision !== null && currentRevision !== this.#draftBaseRevision && this.#conflictRevision !== currentRevision) {
        this.#conflictRevision = currentRevision;
        if (this.#isAlive()) void this.render({ force: true });
      }
      return;
    }
    if (matchedOrPassedSelf) {
      this.#lastSelfSavedRevision = null;
      if (this.#pendingSelectedCassetteId !== undefined) {
        this.#selectedCassetteId = this.#pendingSelectedCassetteId;
        this.#pendingSelectedCassetteId = undefined;
      }
      if (exactSelfEcho && this.#renderedRevision === currentRevision) return;
    }
    this.#resetDraftState(currentRevision);
    const preview = this.#previewController.getState();
    if (preview) {
      const cassette = getCassetteById(preview.cassetteId);
      const track = cassette?.tracks?.find?.((item) => item.id === preview.trackId) ?? null;
      if (!cassette || !track || String(track.path || "").trim() !== preview.path) {
        this.#previewController.stop();
      }
    }
    if (this.#isAlive()) void this.render({ force: true });
  }

  #buildCassetteSearchText(cassette) {
    const parts = [cassette?.title, cassette?.description];
    for (const track of cassette?.tracks ?? []) {
      parts.push(track?.title);
      parts.push(Array.isArray(track?.tags) ? track.tags.join(" ") : track?.tags);
    }
    return parts.filter(Boolean).join(" ").toLowerCase();
  }

  #applyLibraryFilter(rawQuery) {
    this.#searchQuery = String(rawQuery ?? "");
    const needle = this.#searchQuery.trim().toLowerCase();
    let visibleCount = 0;
    for (const item of this.element?.querySelectorAll?.("[data-action='select-cassette']") ?? []) {
      const hay = String(item.dataset?.searchText ?? item.textContent ?? "").toLowerCase();
      const hidden = Boolean(needle) && !hay.includes(needle);
      item.hidden = hidden;
      if (!hidden) visibleCount += 1;
    }
    const noMatches = this.element?.querySelector?.("[data-cd-no-matches]");
    if (noMatches) noMatches.hidden = visibleCount > 0;
  }

  #syncDirtyIndicator() {
    const saveBtn = this.element?.querySelector?.("[data-action='save-cassette']");
    saveBtn?.classList?.toggle("is-dirty", this.#dirty);
    const badge = this.element?.querySelector?.("[data-cd-dirty-badge]");
    if (badge) badge.hidden = !this.#dirty;
  }

  #setTrackRowInvalid(row, rawPath) {
    if (!row) return;
    const path = String(rawPath || "").trim();
    const invalid = Boolean(path) && !isSafeAudioPath(path, { allowRemote: false });
    row.classList?.toggle("is-invalid", invalid);
    const input = row.querySelector?.("[data-track-field='path']");
    input?.setAttribute?.("aria-invalid", String(invalid));
    const warning = row.querySelector?.("[data-track-warning]");
    if (warning) warning.hidden = !invalid;
    const warningId = warning?.id || warning?.getAttribute?.("id") || (row.dataset?.trackId ? `cd-track-warning-${row.dataset.trackId}` : "");
    if (invalid && warningId) input?.setAttribute?.("aria-describedby", warningId);
    else input?.removeAttribute?.("aria-describedby");
  }

  #captureUiState(focusTarget = null) {
    const editor = this.element?.querySelector?.(".cd-library__editor");
    const sidebar = this.element?.querySelector?.(".cd-library-list");
    this.#pendingUiState = {
      editorScrollTop: editor && Number.isFinite(Number(editor.scrollTop)) ? Number(editor.scrollTop) : null,
      sidebarScrollTop: sidebar && Number.isFinite(Number(sidebar.scrollTop)) ? Number(sidebar.scrollTop) : null,
      focusTarget
    };
  }

  #restoreUiState() {
    const state = this.#pendingUiState;
    this.#pendingUiState = null;
    if (!state || !this.element) return;

    const editor = this.element.querySelector?.(".cd-library__editor");
    if (editor && state.editorScrollTop !== null) editor.scrollTop = state.editorScrollTop;
    const sidebar = this.element.querySelector?.(".cd-library-list");
    if (sidebar && state.sidebarScrollTop !== null) sidebar.scrollTop = state.sidebarScrollTop;

    const target = state.focusTarget;
    if (!target) return;
    let node = null;
    if (target.trackId) {
      const row = Array.from(this.element.querySelectorAll?.("[data-track-row]") ?? [])
        .find((el) => el.dataset?.trackId === target.trackId);
      if (row) {
        if (target.selector) {
          const preferred = row.querySelector?.(target.selector);
          if (preferred && !preferred.disabled) node = preferred;
        }
        if (!node && target.fallbackSelector) {
          const fallback = row.querySelector?.(target.fallbackSelector);
          if (fallback && !fallback.disabled) node = fallback;
        }
        if (!node) node = row.querySelector?.("[data-track-field='title']");
      }
    } else if (target.selector) {
      node = this.element.querySelector?.(target.selector);
    }
    node?.focus?.({ preventScroll: true });
  }

  #onKeyDown = (event) => {
    if (!(event?.ctrlKey || event?.metaKey)) return;
    if (String(event?.key || "").toLowerCase() !== "s") return;
    event.preventDefault();
    if (!this.#selectedCassetteId || !this.element?.querySelector?.("[data-cd-library-form]")) return;
    void this.#saveCassette().catch((error) => {
      logger.error("Library shortcut save failed.", error);
      ui.notifications?.error?.(`Cassette Deck: ${error?.message ?? "ошибка библиотеки"}`);
    });
  };

  #syncDraftFromEvent(event) {
    const target = event?.target;
    if (target?.matches?.("[data-cd-import-input], [data-cd-library-filter]")) return null;
    if (!target?.closest?.("[data-cd-library-form]")) return null;
    if (this.#draftBaseRevision === null) this.#draftBaseRevision = readLibrary().revision;
    this.#editGeneration += 1;
    this.#dirty = true;
    this.#draft = this.#collectCassetteFromForm();
    this.#syncDirtyIndicator();
    return target;
  }

  #syncIntensityInputs(target) {
    const form = target?.closest?.("[data-cd-library-form]");
    if (!form) return false;
    if (target.matches?.("[data-effect-intensity-range]")) {
      const num = form.querySelector?.("input[name='effectIntensity']");
      if (num) num.value = String(target.value ?? "");
      return true;
    }
    if (target.name === "effectIntensity") {
      const range = form.querySelector?.("[data-effect-intensity-range]");
      const parsed = Number(target.value);
      if (range && Number.isFinite(parsed)) {
        range.value = String(clampNumber(parsed, 0, 5, 1));
      }
      return true;
    }
    return false;
  }

  #onFormInput = (event) => {
    if (event?.target?.matches?.("[data-cd-library-filter]")) {
      this.#applyLibraryFilter(event.target.value);
      return;
    }
    const intensityChanged = this.#syncIntensityInputs(event?.target);
    const target = this.#syncDraftFromEvent(event);
    if (!target) return;
    if (intensityChanged || target.name === "effectPreset" || target.name === "effectIntensity") {
      void this.#previewController.updateEffects(this.#draft?.effects ?? {});
    }
    if (target.matches?.("[data-track-field='path']")) {
      const row = target.closest?.("[data-track-row]");
      this.#setTrackRowInvalid(row, target.value);
      this.#previewController.stopIfTrackOrPathChanged({
        cassetteId: this.#selectedCassetteId,
        trackId: row?.dataset?.trackId ?? null,
        path: target.value
      });
    }
  };

  #onFormChange = (event) => {
    if (event?.target?.matches?.("[data-cd-library-filter]")) {
      this.#applyLibraryFilter(event.target.value);
      return;
    }
    const intensityChanged = this.#syncIntensityInputs(event?.target);
    const target = this.#syncDraftFromEvent(event);
    if (!target) return;
    if (target.name === "accessMode") this.#updateAccessSectionVisibility();
    if (intensityChanged || target.name === "effectPreset" || target.name === "effectIntensity") {
      void this.#previewController.updateEffects(this.#draft?.effects ?? {});
    }
    if (target.matches?.("[data-track-field='path']")) {
      const row = target.closest?.("[data-track-row]");
      this.#setTrackRowInvalid(row, target.value);
      this.#previewController.stopIfTrackOrPathChanged({
        cassetteId: this.#selectedCassetteId,
        trackId: row?.dataset?.trackId ?? null,
        path: target.value
      });
    }
  };

  #updateAccessSectionVisibility() {
    const form = this.element?.querySelector?.("[data-cd-library-form]");
    if (!form) return;
    const modeSelect = form.querySelector?.("[name='accessMode']");
    const mode = String(modeSelect?.value || this.#draft?.access?.mode || "unlocked");
    const usersSection = form.querySelector?.("[data-cd-access-section='users']");
    const rolesSection = form.querySelector?.("[data-cd-access-section='roles']");
    if (usersSection) usersSection.hidden = mode !== "users";
    if (rolesSection) rolesSection.hidden = mode !== "roles";
  }

  #syncPreviewButtons() {
    if (!this.element) return;
    for (const row of this.element.querySelectorAll?.("[data-track-row]") ?? []) {
      const button = row.querySelector?.("[data-action='preview-track']");
      if (!button) continue;
      const active = this.#previewController.isPreviewingTrack(this.#selectedCassetteId, row.dataset?.trackId);
      button.classList?.toggle("is-previewing", active);
      button.title = active ? "Остановить предпрослушку" : "Локальная предпрослушка";
      button.setAttribute?.("aria-pressed", String(active));
      const icon = button.querySelector?.("i");
      if (icon) {
        icon.classList?.toggle("fa-stop", active);
        icon.classList?.toggle("fa-headphones", !active);
      }
    }
  }

  async #runLibraryWrite(fn) {
    this.#writeInFlightCount += 1;
    const prevWritten = getLastWrittenLibraryRevision();
    let succeeded = false;
    try {
      const result = await fn();
      succeeded = true;
      const written = getLastWrittenLibraryRevision();
      if (written !== null && written !== prevWritten && Number.isFinite(Number(written))) {
        this.#lastSelfSavedRevision = Number(written);
      }
      return result;
    } finally {
      this.#writeInFlightCount = Math.max(0, this.#writeInFlightCount - 1);
      if (this.#writeInFlightCount === 0) {
        const missed = this.#missedExternalLibrary;
        this.#missedExternalLibrary = null;
        if (!succeeded && missed) {
          queueMicrotask(() => {
            if (this.#isAlive()) this.handleExternalLibraryChange(missed);
          });
        }
      }
    }
  }

  #onActionClick = async (event) => {
    const button = event.target?.closest?.("[data-action]");
    if (!button || !this.element?.contains?.(button)) return;
    if (button.closest?.(".window-header")) return;
    event.preventDefault();
    const action = button?.dataset?.action;
    if (!action) return;

    try {
      switch (action) {
        case "create-cassette":
          return await this.#createCassette();
        case "select-cassette":
          return await this.#selectCassette(button.dataset.cassetteId);
        case "save-cassette":
          return await this.#saveCassette();
        case "delete-cassette":
          return await this.#deleteCassette();
        case "duplicate-cassette":
          return await this.#duplicateCassette();
        case "move-cassette-up":
          return await this.#moveCassette(-1);
        case "move-cassette-down":
          return await this.#moveCassette(1);
        case "normalize-sort":
          return await this.#normalizeSort();
        case "export-library":
          return this.#exportLibrary();
        case "import-library":
          return this.#openImportFilePicker();
        case "add-track":
          return await this.#addTrack();
        case "remove-track":
          return await this.#removeTrack(button.closest("[data-track-row]")?.dataset?.trackId);
        case "move-track-up":
          return await this.#moveTrack(button.closest("[data-track-row]")?.dataset?.trackId, -1);
        case "move-track-down":
          return await this.#moveTrack(button.closest("[data-track-row]")?.dataset?.trackId, 1);
        case "open-permissions":
          return await openPermissionsApp();
        case "browse-audio":
          return await this.#browseTrackAudio(button.closest("[data-track-row]"));
        case "preview-track":
          return await this.#previewTrack(button.closest("[data-track-row]"));
        case "conflict-reload":
          return await this.#reloadAfterConflict();
        case "conflict-keep-draft":
          return await this.#keepDraftAfterConflict();
        default:
          logger.warn(`Unknown library action: ${action}`);
      }
    } catch (error) {
      logger.error("Library action failed.", error);
      ui.notifications.error(`Cassette Deck: ${error?.message ?? "ошибка библиотеки"}`);
    }
  };

  async #reloadAfterConflict() {
    if (!this.#isAlive()) return;
    this.#previewController.stop();
    this.#awaitingEchoRevision = null;
    this.#awaitingEchoIncompatible = false;
    this.#pendingSelectedCassetteId = undefined;
    this.#lastSelfSavedRevision = null;
    this.#missedExternalLibrary = null;
    this.#resetDraftState(readLibrary().revision);
    await this.render({ force: true });
  }

  async #keepDraftAfterConflict() {
    if (!this.#isAlive()) return;
    const localRev = Number(readLibrary().revision ?? 0) || 0;
    if (this.#conflictRevision !== null && localRev < this.#conflictRevision) {
      ui.notifications.warn("Cassette Deck: дождитесь синхронизации актуальной ревизии библиотеки перед сохранением черновика.");
      return;
    }
    this.#conflictRevision = null;
    this.#draftBaseRevision = localRev;
    this.#dirty = true;
    await this.render({ force: true });
  }

  async #createCassette() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    if (!this.#canStartWrite()) return;
    if (!await this.#confirmDiscard("созданием новой кассеты")) return;
    if (!this.#isAlive() || !this.#canStartWrite()) return;
    this.#previewController.stop();
    const submitGeneration = this.#editGeneration;
    const submitSessionId = this.#draftSessionId;
    let cassette;
    try {
      cassette = await this.#runLibraryWrite(() => createCassette({ expectedRevision: this.#draftBaseRevision }));
    } catch (error) {
      if (error?.code === "LIBRARY_CONFLICT") {
        await this.#handleWriteConflict(error, { keepDraft: false });
        return;
      }
      throw error;
    }
    ui.notifications.info("Cassette Deck: кассета создана.");
    await this.#finishLibraryWrite({ selectedCassetteId: cassette.id, submitGeneration, submitSessionId });
  }

  async #selectCassette(cassetteId) {
    if (cassetteId === this.#selectedCassetteId) return;
    if (!await this.#confirmDiscard("переходом к другой кассете")) return;
    if (!this.#isAlive()) return;
    this.#previewController.stop();
    this.#selectedCassetteId = cassetteId || null;
    this.#resetDraftState(readLibrary().revision);
    await this.render({ force: true });
  }

  async #saveCassette() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    if (!this.#selectedCassetteId || !this.element?.querySelector?.("[data-cd-library-form]")) return;
    if (!this.#canStartWrite()) return;
    const cassette = this.#collectCassetteFromForm();
    this.#draft = cassette;
    const submitGeneration = this.#editGeneration;
    const submitSessionId = this.#draftSessionId;
    let saved;
    try {
      saved = await this.#runLibraryWrite(() => saveCassette(cassette, { expectedRevision: this.#draftBaseRevision }));
    } catch (error) {
      if (error?.code === "LIBRARY_CONFLICT") {
        await this.#handleWriteConflict(error, { keepDraft: true });
        return;
      }
      throw error;
    }
    ui.notifications.info("Cassette Deck: кассета сохранена.");
    await this.#finishLibraryWrite({ selectedCassetteId: saved.id, submitGeneration, submitSessionId, rebaseEditedDraft: true });
  }

  async #deleteCassette() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    if (!this.#canStartWrite()) return;
    const cassette = getCassetteById(this.#selectedCassetteId);
    if (!cassette) return;
    if (!await this.#confirmDiscard("удалением кассеты", { applyDiscard: false })) return;
    if (!this.#isAlive()) return;

    const expectedRevision = this.#dirty ? readLibrary().revision : (this.#draftBaseRevision ?? readLibrary().revision);
    const latestCassette = getCassetteById(this.#selectedCassetteId);
    if (!latestCassette) return;

    const dialogApi = foundry.applications.api.DialogV2;
    const confirmed = dialogApi?.confirm
      ? await dialogApi.confirm({
        window: { title: "Удалить кассету" },
        content: `<p>Удалить кассету <strong>${foundry.utils.escapeHTML(latestCassette.title)}</strong>?</p><p>Это действие нельзя отменить.</p>`,
        yes: { label: "Удалить", icon: "fa-solid fa-trash" },
        no: { label: "Отмена" }
      })
      : globalThis.confirm(`Удалить кассету "${latestCassette.title}"?`);

    if (!confirmed || !this.#isAlive() || !this.#canStartWrite()) return;

    const submitGeneration = this.#editGeneration;
    const submitSessionId = this.#draftSessionId;
    let deleted;
    try {
      deleted = await this.#runLibraryWrite(() => deleteCassette(latestCassette.id, { expectedRevision }));
    } catch (error) {
      if (error?.code === "LIBRARY_CONFLICT") {
        await this.#handleWriteConflict(error, { keepDraft: this.#dirty });
        return;
      }
      throw error;
    }
    if (deleted === false) {
      ui.notifications.warn("Cassette Deck: кассета уже удалена.");
      if (!this.#isAlive()) return;
      this.#resetDraftState(readLibrary().revision);
      await this.render({ force: true });
      return;
    }
    this.#previewController.stop();
    ui.notifications.info("Cassette Deck: кассета удалена.");
    await this.#finishLibraryWrite({ selectedCassetteId: null, submitGeneration, submitSessionId });
  }

  async #duplicateCassette() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    if (!this.#selectedCassetteId) return;
    if (!this.#canStartWrite()) return;

    const source = this.#collectCassetteFromForm();
    this.#draft = source;
    const submitGeneration = this.#editGeneration;
    const submitSessionId = this.#draftSessionId;
    let copy;
    try {
      copy = await this.#runLibraryWrite(() => duplicateCassette(source, { expectedRevision: this.#draftBaseRevision }));
    } catch (error) {
      if (error?.code === "LIBRARY_CONFLICT") {
        await this.#handleWriteConflict(error, { keepDraft: true });
        return;
      }
      throw error;
    }
    if (submitSessionId === this.#draftSessionId && submitGeneration === this.#editGeneration) this.#previewController.stop();
    ui.notifications.info("Cassette Deck: кассета продублирована.");
    await this.#finishLibraryWrite({ selectedCassetteId: copy.id, submitGeneration, submitSessionId });
  }

  async #moveCassette(direction) {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    if (!this.#selectedCassetteId) return;
    if (!this.#canStartWrite()) return;
    if (!await this.#confirmDiscard("перестановкой кассет")) return;
    if (!this.#isAlive() || !this.#canStartWrite()) return;

    this.#previewController.stop();
    const submitGeneration = this.#editGeneration;
    const submitSessionId = this.#draftSessionId;
    let moved;
    try {
      moved = await this.#runLibraryWrite(() => moveCassette(this.#selectedCassetteId, direction, { expectedRevision: this.#draftBaseRevision }));
    } catch (error) {
      if (error?.code === "LIBRARY_CONFLICT") {
        await this.#handleWriteConflict(error, { keepDraft: false });
        return;
      }
      throw error;
    }
    await this.#finishLibraryWrite({ selectedCassetteId: moved?.id ?? this.#selectedCassetteId, submitGeneration, submitSessionId });
  }

  async #normalizeSort() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    if (!this.#canStartWrite()) return;
    if (!await this.#confirmDiscard("нормализацией сортировки")) return;
    if (!this.#isAlive() || !this.#canStartWrite()) return;
    this.#previewController.stop();
    const submitGeneration = this.#editGeneration;
    const submitSessionId = this.#draftSessionId;
    try {
      await this.#runLibraryWrite(() => normalizeLibrarySort({ expectedRevision: this.#draftBaseRevision }));
    } catch (error) {
      if (error?.code === "LIBRARY_CONFLICT") {
        await this.#handleWriteConflict(error, { keepDraft: false });
        return;
      }
      throw error;
    }
    ui.notifications.info("Cassette Deck: порядок кассет нормализован.");
    await this.#finishLibraryWrite({ submitGeneration, submitSessionId });
  }

  #exportLibrary() {
    const payload = {
      module: MODULE_ID,
      schemaVersion: SCHEMA_VERSIONS.library,
      exportedAt: new Date().toISOString(),
      library: readLibrary()
    };

    const filename = `cassette-deck-library-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    saveJsonFile(payload, filename);
  }

  #openImportFilePicker() {
    if (!game.user.isGM) return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    const input = this.element.querySelector("[data-cd-import-input]");
    input?.click();
  }

  #onImportFileSelected = async (event) => {
    const input = event.currentTarget;
    const file = input?.files?.[0];
    if (!file) return;
    if (!game.user.isGM) {
      input.value = "";
      return ui.notifications.warn("Cassette Deck: библиотеку может менять только GM.");
    }
    if (!this.#canStartWrite()) {
      input.value = "";
      return;
    }

    try {
      const text = await file.text();
      if (!this.#isAlive()) return;
      const data = JSON.parse(text);
      let preview = previewLibraryImport(data);
      if (!await this.#confirmDiscard("импортом библиотеки", { applyDiscard: false })) return;
      if (!this.#isAlive()) return;
      preview = previewLibraryImport(data);
      const confirmed = await this.#confirmImport(file.name, preview.diff);
      if (!confirmed || !this.#isAlive() || !this.#canStartWrite()) return;
      if (readLibrary().revision !== preview.current.revision) {
        await this.#handleWriteConflict({
          message: "библиотека изменилась в другом окне во время подтверждения импорта; повторите импорт.",
          details: { actualRevision: readLibrary().revision }
        }, { keepDraft: this.#dirty });
        return;
      }

      const submitGeneration = this.#editGeneration;
      const submitSessionId = this.#draftSessionId;
      let result;
      try {
        result = await this.#runLibraryWrite(() => importLibrary(data, { expectedRevision: preview.current.revision }));
      } catch (error) {
        if (error?.code === "LIBRARY_CONFLICT") {
          await this.#handleWriteConflict(error, { keepDraft: this.#dirty });
          return;
        }
        throw error;
      }

      this.#previewController.stop();
      const backupAt = new Date().toISOString();
      const backupName = `cassette-deck-library-backup-${backupAt.replace(/[:.]/g, "-")}.json`;
      let backupSaved = false;
      try {
        saveJsonFile({ module: MODULE_ID, backupAt, library: result.backup }, backupName);
        backupSaved = true;
      } catch (backupError) {
        logger.warn("Library backup download failed after successful import.", backupError);
      }
      if (backupSaved) {
        ui.notifications.info("Cassette Deck: библиотека импортирована; резервная копия сохранена.");
      } else {
        ui.notifications.warn("Cassette Deck: библиотека импортирована, но не удалось скачать резервную копию.");
      }
      try {
        await this.#finishLibraryWrite({
          selectedCassetteId: result.library.cassettes[0]?.id ?? null,
          writtenRevision: result.library.revision,
          submitGeneration,
          submitSessionId
        });
      } catch (renderError) {
        logger.warn("Library UI refresh failed after successful import.", renderError);
      }
    } catch (error) {
      logger.error("Library import failed.", error);
      ui.notifications.error(`Cassette Deck: импорт не выполнен: ${error?.message ?? "ошибка JSON"}`);
    } finally {
      input.value = "";
    }
  };

  async #confirmImport(filename, diff = {}) {
    const message = `Импортировать библиотеку из файла "${filename}"? Будет добавлено: ${diff.added ?? 0}, удалено: ${diff.removed ?? 0}, сохранено по ID: ${diff.retained ?? 0}. Перед заменой будет скачана резервная копия.`;
    const dialogApi = foundry.applications.api.DialogV2;
    if (dialogApi?.confirm) {
      return dialogApi.confirm({
        window: { title: "Импорт библиотеки" },
        content: `<p>${foundry.utils.escapeHTML(message)}</p>`,
        yes: { label: "Импортировать", icon: "fa-solid fa-file-import" },
        no: { label: "Отмена" }
      });
    }
    return globalThis.confirm(message);
  }

  async #addTrack() {
    if (!this.#selectedCassetteId) return;
    if (this.#draftBaseRevision === null) this.#draftBaseRevision = readLibrary().revision;
    const cassette = this.#collectCassetteFromForm();
    const newTrack = createEmptyTrack();
    cassette.tracks.push(newTrack);
    this.#captureUiState({ trackId: newTrack.id, selector: "[data-track-field='title']" });
    this.#editGeneration += 1;
    this.#draft = cassette;
    this.#dirty = true;
    await this.render({ force: true });
  }

  async #removeTrack(trackId) {
    if (!this.#selectedCassetteId || !trackId) return;
    if (this.#draftBaseRevision === null) this.#draftBaseRevision = readLibrary().revision;
    if (this.#previewController.isPreviewingTrack(this.#selectedCassetteId, trackId)) {
      this.#previewController.stop();
    }
    const cassette = this.#collectCassetteFromForm();
    const removedIndex = cassette.tracks.findIndex((track) => track.id === trackId);
    cassette.tracks = cassette.tracks.filter((track) => track.id !== trackId);
    const nextTrack = cassette.tracks[Math.min(Math.max(0, removedIndex), cassette.tracks.length - 1)] ?? null;
    this.#captureUiState(
      nextTrack
        ? { trackId: nextTrack.id, selector: "[data-track-field='title']" }
        : { selector: "[data-action='add-track']" }
    );
    this.#editGeneration += 1;
    this.#draft = cassette;
    this.#dirty = true;
    await this.render({ force: true });
  }

  async #moveTrack(trackId, direction) {
    if (!this.#selectedCassetteId || !trackId) return;
    if (this.#draftBaseRevision === null) this.#draftBaseRevision = readLibrary().revision;
    const cassette = this.#collectCassetteFromForm();
    const index = cassette.tracks.findIndex((track) => track.id === trackId);
    if (index < 0) return;

    const delta = Number(direction) < 0 ? -1 : 1;
    const targetIndex = Math.max(0, Math.min(cassette.tracks.length - 1, index + delta));
    if (targetIndex === index) return;

    const [track] = cassette.tracks.splice(index, 1);
    cassette.tracks.splice(targetIndex, 0, track);
    this.#captureUiState({
      trackId,
      selector: delta < 0 ? "[data-action='move-track-up']" : "[data-action='move-track-down']",
      fallbackSelector: delta < 0 ? "[data-action='move-track-down']" : "[data-action='move-track-up']"
    });
    this.#editGeneration += 1;
    this.#draft = cassette;
    this.#dirty = true;
    await this.render({ force: true });
  }

  async #previewTrack(row) {
    if (!row || !this.#selectedCassetteId) return;
    const trackId = row.dataset?.trackId ?? null;
    const path = row.querySelector?.("[data-track-field='path']")?.value?.trim() || "";
    const form = this.element?.querySelector?.("[data-cd-library-form]");
    const preset = form?.querySelector?.("[name='effectPreset']")?.value ?? this.#draft?.effects?.preset ?? "clean";
    const intensity = clampNumber(form?.querySelector?.("[name='effectIntensity']")?.value ?? this.#draft?.effects?.intensity, 0, 5, 1);
    await this.#previewController.toggleTrack({
      cassetteId: this.#selectedCassetteId,
      trackId,
      path,
      effects: { preset, intensity }
    });
  }

  #collectCassetteFromForm() {
    const form = this.element.querySelector("[data-cd-library-form]");
    if (!form) throw new Error("Library form is not rendered.");

    const current = (this.#dirty && this.#draft?.id === this.#selectedCassetteId ? this.#draft : getCassetteById(this.#selectedCassetteId)) ?? {};
    const formData = new FormData(form);

    const cassette = foundry.utils.deepClone(current);
    cassette.id = String(formData.get("id") || current.id || foundry.utils.randomID());
    cassette.title = String(formData.get("title") || "").trim() || "Безымянная кассета";
    cassette.description = String(formData.get("description") || "");
    delete cassette.cover;
    cassette.discovered = formData.get("discovered") === "on";
    cassette.sort = Number(formData.get("sort") || 0);
    cassette.access = {
      ...(current.access ?? {}),
      mode: String(formData.get("accessMode") || "unlocked"),
      users: Array.from(form.querySelectorAll("[data-access-user]:checked")).map((input) => input.value),
      roles: Array.from(form.querySelectorAll("[data-access-role]:checked")).map((input) => input.value)
    };
    cassette.effects = {
      ...(current.effects ?? {}),
      preset: String(formData.get("effectPreset") || "clean"),
      intensity: clampNumber(formData.get("effectIntensity"), 0, 5, 1)
    };
    cassette.label = normalizeCassetteLabel({
      ...(current.label ?? {}),
      font: String(formData.get("labelFont") || "")
    });

    const currentTracks = new Map((current.tracks ?? []).map((track) => [track.id, track]));
    cassette.tracks = Array.from(form.querySelectorAll("[data-track-row]")).map((row, index) => {
      const id = row.dataset.trackId || foundry.utils.randomID();
      const path = row.querySelector("[data-track-field='path']")?.value?.trim() || "";
      const previous = currentTracks.get(id);
      const duration = previous?.path === path ? previous.duration ?? null : null;

      return {
        id,
        title: row.querySelector("[data-track-field='title']")?.value?.trim() || `Дорожка ${index + 1}`,
        path,
        transcript: row.querySelector("[data-track-field='transcript']")?.value || "",
        tags: row.querySelector("[data-track-field='tags']")?.value || "",
        duration
      };
    });

    return cassette;
  }

  #getLabelFontChoices(currentFont = "") {
    const current = String(currentFont || "").trim();
    const choices = [{ id: "", label: "По умолчанию", selected: !current }];
    const seen = new Set([""]);

    for (const font of collectFoundryFonts()) {
      const id = String(font.id || font.family || font.label || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      choices.push({
        id,
        label: String(font.label || font.family || id),
        selected: id === current
      });
    }

    if (current && !seen.has(current)) choices.push({ id: current, label: `${current} (нет в списке Foundry)`, selected: true });
    return choices;
  }

  #getAccessModes(currentMode) {
    return CASSETTE_ACCESS_MODES.map((mode) => ({
      ...mode,
      selected: mode.id === currentMode
    }));
  }

  #getAccessUsers(cassette) {
    if (!cassette) return [];
    const selectedUsers = new Set(cassette.access?.users ?? []);
    return game.users.contents
      .filter((user) => !user.isGM)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((user) => ({
        id: user.id,
        name: user.name,
        active: user.active,
        checked: selectedUsers.has(user.id)
      }));
  }


  async #confirmDiscard(actionLabel = "продолжением", { applyDiscard = true } = {}) {
    if (!this.#dirty) {
      if (applyDiscard) this.#draftBaseRevision = readLibrary().revision;
      return true;
    }
    const message = `Есть несохранённые изменения. Отбросить их перед ${actionLabel}?`;
    const dialogApi = foundry.applications.api.DialogV2;
    const confirmed = dialogApi?.confirm
      ? await dialogApi.confirm({
        window: { title: "Несохранённые изменения" },
        content: `<p>${foundry.utils.escapeHTML(message)}</p>`,
        yes: { label: "Отбросить", icon: "fa-solid fa-triangle-exclamation" },
        no: { label: "Остаться" }
      })
      : globalThis.confirm(message);
    if (confirmed && applyDiscard) {
      this.#resetDraftState(readLibrary().revision);
    }
    return Boolean(confirmed);
  }

  async close(options = {}) {
    if (!options?.forceClose && !this.#closingApproved) {
      if (this.#confirmingClose) return this;
      this.#confirmingClose = true;
      let confirmed;
      try { confirmed = await this.#confirmDiscard("закрытием редактора"); }
      finally { this.#confirmingClose = false; }
      if (!confirmed) return this;
    }
    this.#closingApproved = true;
    try { return await super.close(options); }
    finally { this.#closingApproved = false; }
  }

  async _preClose(options) {
    this.#disposed = true;
    this.#pendingUiState = null;
    this.#previewController.stop();
    this.#awaitingEchoRevision = null;
    this.#awaitingEchoIncompatible = false;
    this.#pendingSelectedCassetteId = undefined;
    this.#lastSelfSavedRevision = null;
    this.#missedExternalLibrary = null;
    this.element?.removeEventListener?.("click", this.#onActionClick);
    this.element?.removeEventListener?.("input", this.#onFormInput);
    this.element?.removeEventListener?.("change", this.#onFormChange);
    this.element?.removeEventListener?.("keydown", this.#onKeyDown);
    this.#importInput?.removeEventListener?.("change", this.#onImportFileSelected);
    this.#importInput = null;
    if (libraryAppInstance === this) libraryAppInstance = null;
    await super._preClose?.(options);
  }

  #getAccessRoles(cassette) {
    if (!cassette) return [];
    const selectedRoles = new Set((cassette.access?.roles ?? []).map((role) => String(role)));
    const roles = globalThis.CONST?.USER_ROLES ?? {};
    const roleLabels = {
      1: "Игрок",
      2: "Доверенный игрок",
      3: "Ассистент GM"
    };

    return Object.entries(roles)
      .map(([key, value]) => ({ key, value: String(value) }))
      .filter((role) => Number(role.value) > 0 && Number(role.value) < Number(roles.GAMEMASTER ?? 4))
      .sort((a, b) => Number(a.value) - Number(b.value))
      .map((role) => ({
        id: role.value,
        name: roleLabels[role.value] ?? role.key,
        checked: selectedRoles.has(role.value)
      }));
  }

  #decorateCassette(cassette) {
    const clone = foundry.utils.deepClone(cassette);
    clone.label = normalizeCassetteLabel(clone.label ?? {});
    clone.hasDescription = Boolean(String(clone.description || "").trim());
    const tracks = clone.tracks ?? [];
    clone.tracks = tracks.map((track, index) => {
      const knownDuration = normalizeDuration(track.duration)
        ?? (track.path ? PreloadService.getCachedDuration(track.path) : null);
      const tagText = Array.isArray(track.tags) ? track.tags.join(", ") : String(track.tags || "");
      const hasTranscript = Boolean(String(track.transcript || "").trim());
      const hasTags = Boolean(tagText.trim());
      return {
        ...track,
        trackNumber: String(index + 1).padStart(2, "0"),
        isFirst: index === 0,
        isLast: index === tracks.length - 1,
        durationLabel: knownDuration ? formatTrackDuration(knownDuration) : "",
        isPreviewing: this.#previewController.isPreviewingTrack(clone.id, track.id),
        pathIsInvalid: Boolean(track.path) && !isSafeAudioPath(track.path, { allowRemote: false }),
        tagText,
        hasTranscript,
        hasTags,
        hasExtras: hasTranscript || hasTags
      };
    });
    return clone;
  }

  async #browseTrackAudio(row) {
    if (!row) return;
    const input = row.querySelector("[data-track-field='path']");
    if (!input) return;

    const picker = foundry.applications?.apps?.FilePicker;
    const FilePickerClass = picker?.implementation ?? picker ?? globalThis.FilePicker;
    if (!FilePickerClass) return ui.notifications.warn("Cassette Deck: FilePicker недоступен.");
    const expectedCassetteId = this.#selectedCassetteId;
    const expectedTrackId = row.dataset?.trackId ?? null;
    new FilePickerClass({
      type: "audio",
      current: input.value || "",
      callback: (path) => {
        if (!this.#isAlive() || this.#selectedCassetteId !== expectedCassetteId || !expectedTrackId) return;
        const liveRow = Array.from(this.element?.querySelectorAll?.("[data-track-row]") ?? []).find((node) => node.dataset?.trackId === expectedTrackId);
        const liveInput = liveRow?.querySelector?.("[data-track-field='path']");
        if (!liveInput) return;
        liveInput.value = path;
        liveInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }).render(picker ? { force: true } : true);
  }
}

function formatTrackDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function collectFoundryFonts() {
  const found = [];
  const pushFont = (id, label = null, family = null) => {
    const value = String(id || family || label || "").trim();
    if (!value) return;
    found.push({ id: value, label: String(label || family || value), family: String(family || value) });
  };

  const fontConfig = foundry.applications?.settings?.menus?.FontConfig ?? globalThis.FontConfig;
  try {
    const available = fontConfig?.getAvailableFonts?.();
    if (available instanceof Map) {
      for (const [key, value] of available.entries()) pushFont(key, value?.label, value?.family ?? key);
    } else if (Array.isArray(available)) {
      for (const value of available) {
        if (typeof value === "string") pushFont(value);
        else pushFont(value?.id ?? value?.family ?? value?.name, value?.label ?? value?.name, value?.family);
      }
    } else if (available && typeof available === "object") {
      for (const [key, value] of Object.entries(available)) pushFont(key, value?.label ?? value?.name, value?.family ?? key);
    }
  } catch (_error) {
    // FontConfig is optional across Foundry versions.
  }

  const definitions = globalThis.CONFIG?.fontDefinitions ?? globalThis.CONFIG?.fonts ?? null;
  if (definitions instanceof Map) {
    for (const [key, value] of definitions.entries()) pushFont(key, value?.label ?? value?.name, value?.family ?? key);
  } else if (Array.isArray(definitions)) {
    for (const value of definitions) {
      if (typeof value === "string") pushFont(value);
      else pushFont(value?.id ?? value?.family ?? value?.name, value?.label ?? value?.name, value?.family);
    }
  } else if (definitions && typeof definitions === "object") {
    for (const [key, value] of Object.entries(definitions)) pushFont(key, value?.label ?? value?.name, value?.family ?? key);
  }

  try {
    const coreFonts = game.settings?.get?.("core", "fonts");
    if (Array.isArray(coreFonts)) {
      for (const value of coreFonts) typeof value === "string" ? pushFont(value) : pushFont(value?.id ?? value?.family ?? value?.name, value?.label ?? value?.name, value?.family);
    } else if (coreFonts && typeof coreFonts === "object") {
      for (const [key, value] of Object.entries(coreFonts)) pushFont(key, value?.label ?? value?.name, value?.family ?? key);
    }
  } catch (_error) {
    // Some worlds do not expose core font settings to modules.
  }

  found.sort((a, b) => a.label.localeCompare(b.label));
  return found;
}

export function getLibraryApp() {
  return libraryAppInstance;
}

export async function openLibraryApp({ force = true } = {}) {
  if (!game.user.isGM) {
    ui.notifications.warn("Cassette Deck: библиотеку может открывать только GM.");
    return null;
  }

  if (!libraryAppInstance) libraryAppInstance = new CassetteLibraryApp();
  if (!libraryAppInstance.rendered) {
    await libraryAppInstance.render({ force: true });
  }
  if (force) libraryAppInstance.bringToFront?.();
  return libraryAppInstance;
}
