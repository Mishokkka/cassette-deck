import { EffectsService } from "./services/effects-service.mjs";
import { HOOKS, MODULE_ID } from "./core/constants.mjs";
import { AuthorityService } from "./core/authority.mjs";
import { logger } from "./core/logger.mjs";
import { canOpenWidget } from "./core/permissions.mjs";
import { CassetteSocket } from "./core/socket.mjs";
import { closeWidget, getWidget, toggleWidget } from "./apps/cassette-widget.mjs";
import { getLibraryApp } from "./apps/cassette-library-app.mjs";
import { getPermissionsApp } from "./apps/permissions-app.mjs";
import { getDiagnosticsApp } from "./apps/diagnostics-app.mjs";
import { getButtonSfxApp } from "./apps/button-sfx-app.mjs";
import { PreloadService } from "./services/preload-service.mjs";
import { gmHandleNaturalEnd, gmReconcileDeckStateWithLibrary } from "./services/deck-service.mjs";
import { invalidateLibraryCache } from "./services/library-service.mjs";
import { SyncService } from "./services/sync-service.mjs";
import { AudioEngine } from "./services/audio-engine.mjs";
import { isMigrationInProgress } from "./core/migration.mjs";
import { getDeckState } from "./core/settings.mjs";

let lastDeckState = null;

function rerenderIfRendered(app) {
  if (!app?.rendered) return;
  if (typeof app.requestRender === "function") app.requestRender();
  else app.render({ force: true });
}

function rerenderDiagnosticsIfAllowed() {
  if (!game.user?.isGM) return;
  rerenderIfRendered(getDiagnosticsApp());
}

function closeGmAppsIfNotGM() {
  if (game.user?.isGM) return;
  for (const app of [getLibraryApp(), getPermissionsApp(), getDiagnosticsApp(), getButtonSfxApp()]) {
    if (app?.rendered) void app.close?.({ forceClose: true });
  }
}

async function broadcastResult(result, label) {
  if (!result?.ok || !result.command || !AuthorityService.isLocalAuthority) return;
  try {
    await CassetteSocket.broadcastTransportCommand(result.command);
  } catch (error) {
    logger.warn(`${label} transport broadcast failed.`, error);
  }
}

export function isEditableElementFocused(doc = globalThis.document) {
  const active = doc?.activeElement;
  if (!active) return false;
  const tag = String(active.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (active.isContentEditable) return true;
  const hasAttr = Boolean(active.hasAttribute?.("contenteditable"));
  const contentEditable = String(active.getAttribute?.("contenteditable") ?? "").toLowerCase();
  if (hasAttr && contentEditable === "false") return false;
  if (contentEditable === "" && hasAttr) return true;
  if (contentEditable === "true" || contentEditable === "plaintext-only") return true;
  return Boolean(active.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], .ProseMirror"));
}

export function registerKeybindings() {
  game.keybindings?.register?.(MODULE_ID, "toggleWidget", {
    name: "Открыть / закрыть кассетный проигрыватель",
    hint: "Переключает отображение виджета Cassette Deck. По умолчанию клавиша не назначена.",
    editable: [],
    restricted: false,
    precedence: globalThis.CONST?.KEYBINDING_PRECEDENCE?.NORMAL ?? 0,
    onDown: (context) => {
      if (context?.event?.repeat || context?.isRepeat || isEditableElementFocused() || !canOpenWidget(game.user)) return false;
      void toggleWidget();
      return true;
    }
  });
}

export function registerHooks() {
  Hooks.on(HOOKS.effectsEnabledChanged, () => {
    if (isMigrationInProgress()) return;
    if (!AuthorityService.isLocalAuthority) {
      AudioEngine.scheduleStateRecovery(getDeckState());
      return;
    }
    void gmReconcileDeckStateWithLibrary({ reason: "effects-setting-changed" })
      .then(result => broadcastResult(result, "Effects reconciliation"))
      .catch(error => logger.warn("Effects reconciliation failed.", error));
  });

  Hooks.on(HOOKS.libraryChanged, (library) => {
    invalidateLibraryCache();
    getWidget()?.invalidatePreloadWarmKey?.();
    PreloadService.invalidateWarm("library-changed");
    void PreloadService.warmFromCurrentContext({ reason: "library-changed" });
    if (!isMigrationInProgress()) {
      if (AuthorityService.isLocalAuthority) {
        void gmReconcileDeckStateWithLibrary({ reason: "library-changed" })
          .then((result) => broadcastResult(result, "Library reconciliation"))
          .catch((error) => logger.warn("Library reconciliation failed.", error));
      } else {
        AudioEngine.scheduleStateRecovery(getDeckState());
      }
    }
    getWidget()?.refreshLibrary?.();
    getLibraryApp()?.handleExternalLibraryChange?.(library);
    rerenderDiagnosticsIfAllowed();
  });

  Hooks.on(HOOKS.deckStateChanged, (deckState) => {
    if (!isMigrationInProgress()) {
      AudioEngine.scheduleStateRecovery(deckState);
      SyncService.handleDeckStateChanged(deckState);
    }
    const widget = getWidget();
    widget?.cacheDeckState?.(deckState);
    const preloadContextChanged = !lastDeckState
      || lastDeckState.cassetteId !== deckState?.cassetteId
      || lastDeckState.trackId !== deckState?.trackId
      || lastDeckState.trackPath !== deckState?.trackPath;
    lastDeckState = foundry.utils.deepClone(deckState ?? {});
    if (preloadContextChanged) {
      widget?.invalidatePreloadWarmKey?.();
      PreloadService.invalidateWarm("deck-state-track-changed");
      void PreloadService.warmFromCurrentContext({ reason: "deck-state-track-changed" });
    }
    rerenderDiagnosticsIfAllowed();
  });

  Hooks.on(HOOKS.permissionsChanged, () => {
    closeGmAppsIfNotGM();
    const widget = getWidget();
    if (widget && !canOpenWidget(game.user)) void closeWidget();
    else {
      widget?.handlePermissionsChanged?.();
      rerenderIfRendered(widget);
    }
    if (ui.controls?.rendered !== false) ui.controls?.render?.({ reset: true });
    if (game.user?.isGM) {
      const permissionsApp = getPermissionsApp();
      if (typeof permissionsApp?.handleExternalChange === "function") permissionsApp.handleExternalChange();
      else rerenderIfRendered(permissionsApp);
    }
    rerenderDiagnosticsIfAllowed();
  });

  Hooks.on(HOOKS.transportSfxChanged, () => {
    if (game.user?.isGM) getButtonSfxApp()?.handleExternalChange?.();
    rerenderDiagnosticsIfAllowed();
  });

  Hooks.on(HOOKS.audioRuntimeChanged, (runtime = {}) => {
    if (runtime?.personalVolumeChanged) {
      AudioEngine.refreshPersonalVolume?.();
      EffectsService.refreshPersonalVolume?.();
      getLibraryApp()?.refreshPreviewVolume?.();
    }
    const widget = getWidget();
    rerenderDiagnosticsIfAllowed();
    if (!widget?.rendered) return;

    const action = runtime?.command?.action;
    if (action) {
      void widget.refreshFromTransportCommand?.(runtime.command);
    }
  });

  Hooks.on(HOOKS.trackDurationKnown, event => SyncService.handleTrackDurationKnown(event));

  Hooks.on(HOOKS.audioTrackEnded, (payload = {}) => {
    if (!AuthorityService.isLocalAuthority) return;
    void gmHandleNaturalEnd(payload)
      .then((result) => broadcastResult(result, "Natural end"))
      .catch((error) => logger.warn("Natural end handling failed.", error));
  });


  Hooks.on("getSceneControlButtons", (controls) => {
    try {
      if (!controls?.tokens?.tools || typeof controls.tokens.tools !== "object") return;
      const tools = controls.tokens.tools;
      const maxOrder = Object.values(tools).reduce((max, tool) => {
        const order = Number(tool?.order);
        return Number.isFinite(order) ? Math.max(max, order) : max;
      }, 0);
      tools.cassetteDeck = {
        name: "cassetteDeck",
        title: "Кассетный проигрыватель",
        order: maxOrder + 1,
        icon: "fa-solid fa-radio",
        button: true,
        visible: canOpenWidget(game.user),
        onChange: () => {
          void toggleWidget();
        }
      };
    } catch (error) {
      logger.warn("Failed to register Cassette Deck scene control button.", error);
    }
  });
  Hooks.on(HOOKS.layoutOverrideChanged, () => rerenderIfRendered(getWidget()));
  Hooks.on(HOOKS.syncPulseIntervalChanged, () => SyncService.restartPulseTimer());
  Hooks.on("userConnected", () => SyncService.refreshAuthority({ reason: "user-connected" }));
  Hooks.on("deleteUser", () => SyncService.refreshAuthority({ reason: "user-deleted" }));
  Hooks.on("updateUser", (_user, changes) => {
    if (!changes || (!("role" in changes) && !("active" in changes))) return;
    SyncService.refreshAuthority({ reason: "user-activity" });
    if ("role" in changes) {
      closeGmAppsIfNotGM();
      Hooks.callAll(HOOKS.permissionsChanged);
    } else if ("active" in changes) {
      if (game.user?.isGM) getPermissionsApp()?.handleExternalChange?.();
    }
    if (game.user?.isGM) getLibraryApp()?.refreshUsers?.();
  });

  logger.log("Hooks registered.");
}
