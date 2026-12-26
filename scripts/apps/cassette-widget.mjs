import { SETTINGS, TEMPLATES } from "../core/constants.mjs";
import { canOpenWidget, canUseControl } from "../core/permissions.mjs";
import { CassetteSocket } from "../core/socket.mjs";
import { getDeckState, getSetting, getWidgetState, setSetting, updateWidgetState } from "../core/settings.mjs";
import { clampOffset, estimateOffset, normalizeTrackPath } from "../models/deck-state.mjs";
import { getSharedNow, normalizeDuration } from "../core/utils.mjs";
import { AudioEngine } from "../services/audio-engine.mjs";
import { openLibraryApp } from "./cassette-library-app.mjs";
import { openPermissionsApp } from "./permissions-app.mjs";
import { openDiagnosticsApp } from "./diagnostics-app.mjs";
import { SyncService } from "../services/sync-service.mjs";
import { PreloadService } from "../services/preload-service.mjs";

import { BUTTON_ASSETS, getLayoutOverride } from "./widget/widget-layout.mjs";
import { getCassetteById, getCassetteSummaries, isCassetteVisibleToUser } from "../services/library-service.mjs";
import { WidgetVolumeController } from "./widget/widget-volume-controller.mjs";
import { WidgetDragController } from "./widget/widget-drag-controller.mjs";
import { WidgetResizeController } from "./widget/widget-resize-controller.mjs";
import { WidgetCalibrationController } from "./widget/widget-calibration-controller.mjs";
import { WidgetActionController } from "./widget/widget-action-controller.mjs";
import {
  isShuttling,
  effectiveDeckStateFromRuntime,
  formatTime,
  fixedTimeLabel,
  preloadSummaryLabel
} from "./widget/widget-state.mjs";
import { buildWidgetContext, cassetteLabelFontValue, cassetteLabelText, formatTrackCounter, resolveDrawerPlacement, resolveOpenButtonState, resolveReelSpin, resolveTranscriptPlacement } from "./widget/widget-context.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

let pressedImages;
let opening;
let closing;

let widgetInstance = null;
export class CassetteWidget extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "cassette-deck-widget",
    classes: ["cassette-deck", "cd-widget-app"],
    tag: "aside",
    window: { frame: false },
    position: { width: "auto", height: "auto" }
  };

  static PARTS = { body: { template: TEMPLATES.widget } };

  #progressTimer = null;
  #renderTimer = null;
  #pendingRender = false;
  #closing = false;
  #resizeTimer = null;
  #shuttleTimer = null;
  #pendingClamp = false;
  #renderDepth = 0;
  #canStartInteraction = () => !this.#closing && this.#renderDepth === 0;
  #interacting() {
    return this.#dragController.active || this.#resizeController.active || this.#calibrationController.active || this.#volumeController.active;
  }
  #interactionEnded = () => {
    if (this.#closing || this.#interacting()) return;
    if (this.#pendingClamp) this.#clampViewport();
    this.#updateDrawerPlacement();
    this.#updateTranscriptMaxHeight();
    if (this.#pendingRender) this.requestRender({ delay: 0 });
  };
  #clampViewport() {
    if (this.#closing || !this.rendered) return;
    this.#pendingClamp = this.#interacting();
    if (this.#pendingClamp) return;
    this.#resizeController.applySavedSize();
    this.#dragController.clampToViewport();
    this.#updateDrawerPlacement();
    this.#updateTranscriptMaxHeight();
  }
  #onResize = () => {
    window.clearTimeout(this.#resizeTimer);
    this.#resizeTimer = window.setTimeout(() => this.#clampViewport(), 120);
  };
  #momentaryTimers = new Set();
  #cachedDeckState = null;
  #lastStrategyWarmKey = null;
  #momentaryPressed = new Map();
  #currentPlayerCanvas = null;
  #scaleObserver = null;
  #scaleRaf = null;
  #titleMeasureCanvas = null;
  #timeSlotRefs = null;
  #lastTimeLabels = { current: null, duration: null };
  #currentSelectedTrack = null;
  #transcriptOpen = false;
  #transcriptTrackKey = null;
  #lastTickerMeasureKey = null;
  #boundVisibilityChange = () => {
    if (document.visibilityState === "hidden") this.#stopProgressTimer();
    else this.#startProgressTimer();
  };
  #boundFontsLoaded = () => {
    if (!this.#closing && this.rendered) {
      this.#fitCassetteTitle();
      this.#updateTickerOverflow();
    }
  };
  #resizeController = new WidgetResizeController({
    canStart: this.#canStartInteraction,
    onInteractionEnd: this.#interactionEnded,
    getElement: () => this.element,
    isRendered: () => this.rendered,
    getSavedSize: () => getWidgetState().lastKnownSize,
    saveSize: (size) => updateWidgetState({ lastKnownSize: size }),
    setAppPosition: (position) => this.#setApplicationPosition(position),
    savePosition: (position) => updateWidgetState({ lastKnownPosition: position })
  });
  #dragController = new WidgetDragController({
    canStart: this.#canStartInteraction,
    onInteractionEnd: this.#interactionEnded,
    getElement: () => this.element,
    isRendered: () => this.rendered,
    getSavedPosition: () => getWidgetState().lastKnownPosition,
    savePosition: (position) => updateWidgetState({ lastKnownPosition: position }),
    setAppPosition: (position) => this.#setApplicationPosition(position)
  });
  #calibrationController = new WidgetCalibrationController({
    canStart: this.#canStartInteraction,
    onInteractionEnd: this.#interactionEnded,
    getElement: () => this.element,
    canEdit: () => game.user?.isGM && getWidgetState().calibrationMode,
    getCanvas: () => this.#currentPlayerCanvas,
    saveArea: (id, area) => this.#saveLayoutArea(id, area)
  });
  #volumeController = new WidgetVolumeController({
    canStart: this.#canStartInteraction,
    onInteractionEnd: this.#interactionEnded,
    getElement: () => this.element,
    getDeckState: () => getDeckState(),
    transportVolume: (volume) => CassetteSocket.transport("volume", { volume }),
    previewVolume: (volume) => AudioEngine.previewVolume?.(volume),
    isSilentResult: (result) => this.#isSilentPermissionResult(result)
  });

  #actionController = new WidgetActionController({
    getElement: () => this.element,
    rememberPosition: () => this.#dragController.rememberCurrentPosition(),
    callbacks: {
      close: () => closeWidget(),
      openSettings: () => this.#openSettings(),
      requestSync: () => SyncService.requestSync({ reason: "widget", notify: true }),
      openLibrary: () => openLibraryApp(),
      openPermissions: () => openPermissionsApp(),
      openDiagnostics: () => openDiagnosticsApp(),
      toggleDebugOverlay: () => this.#toggleDebugOverlay(),
      toggleCalibrationMode: () => this.#toggleCalibrationMode(),
      resetLayoutOverride: () => this.#resetLayoutOverride(),
      exportLayoutOverride: () => this.#exportLayoutOverride(),
      toggleLibrary: () => this.#toggleLibrary(),
      openLid: () => this.#openLid(),
      closeLid: () => this.#closeLid(),
      selectCassette: (cassetteId) => this.#selectCassette(cassetteId),
      toggleTranscript: () => this.#toggleTranscript(),
      transport: (action, options = {}) => this.#transport(action, options),
      pulseMomentary: (id, duration) => this.#pulseMomentaryButton(id, duration)
    }
  });

  render(options = {}) {
    if (this.#closing) return Promise.resolve(this);
    if (this.#interacting()) {
      this.#pendingRender = true;
      return Promise.resolve(this);
    }
    this.#pendingRender = false;
    if (this.#renderTimer !== null) {
      window.clearTimeout(this.#renderTimer);
      this.#renderTimer = null;
    }
    this.#dragController.rememberCurrentPosition();

    // This widget has its own resize system. ApplicationV2 must not own its
    // width: a numeric AppV2 width is re-applied during later positioning
    // passes and was the source of the repeated snap-back. Keep AppV2 at
    // width:auto and let the persisted CSS width remain authoritative.
    if (this.rendered) this.#resizeController.applySavedSize();
    this.#renderDepth += 1;
    let rendered;
    try {
      rendered = super.render(options);
    } catch (error) {
      this.#renderDepth = Math.max(0, this.#renderDepth - 1);
      throw error;
    }
    return Promise.resolve(rendered).finally(() => {
      this.#renderDepth = Math.max(0, this.#renderDepth - 1);
    });
  }

  _updatePosition(position) {
    return super._updatePosition({
      ...(position ?? {}),
      width: "auto"
    });
  }

  requestRender({ delay = 35 } = {}) {
    if (this.#closing) return;
    this.#pendingRender = true;
    if (!this.rendered || this.#interacting()) return;
    if (this.#renderTimer !== null) return;
    this.#renderTimer = window.setTimeout(() => {
      this.#renderTimer = null;
      if (this.rendered && this.#pendingRender) void this.render({ force: true });
    }, Math.max(0, Number(delay) || 0));
  }

  #setApplicationPosition(position = {}) {
    const left = Math.round(Number(position.left));
    const top = Math.round(Number(position.top));
    if (!Number.isFinite(left) || !Number.isFinite(top)) return;

    try {
      this.setPosition?.({ left, top });
    } catch (_error) {
      // Direct style assignment below is enough when ApplicationV2 rejects partial position updates.
    }

    const element = this.element;
    if (!element?.style) return;
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    element.style.right = "auto";
    element.style.bottom = "auto";
  }

  #isMomentaryPressed(id) {
    const expiresAt = this.#momentaryPressed.get(id);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      this.#momentaryPressed.delete(id);
      return false;
    }
    return true;
  }

  #pulseMomentaryButton(id, duration = 300) {
    const expires = Date.now() + duration;
    this.#momentaryPressed.set(id, expires);
    this.#setButtonPressedDom(id, true);
    const timer = window.setTimeout(() => {
      this.#momentaryTimers.delete(timer);
      if (this.#momentaryPressed.get(id) !== expires) return;
      this.#momentaryPressed.delete(id);
      if (!this.rendered) return;
      this.#setButtonPressedDom(id, this.#isPersistentButtonPressed(id));
    }, duration);
    this.#momentaryTimers.add(timer);
  }

  #isPersistentButtonPressed(id, state = this.#effectiveDeckState()) {
    if (id === "play") return state.status === "playing";
    if (id === "pause") return state.status === "paused";
    if (id === "stop") return state.status === "stopped";
    if (id === "open") {
      const canBrowseUnlocked = Boolean(game.user?.isGM || canUseControl("browseUnlocked", game.user));
      const canSelectCassette = Boolean(game.user?.isGM || canUseControl("selectCassette", game.user));
      if (canBrowseUnlocked && !canSelectCassette) return Boolean(getWidgetState().browserOpen);
      return Boolean(state.lidOpen);
    }
    return false;
  }

  #setButtonPressedDom(id, pressed) {
    const button = this.element?.querySelector?.(`[data-button-id="${CSS.escape(String(id))}"]`);
    if (!button) return;
    button.classList.toggle("is-pressed", Boolean(pressed));
    const image = button.querySelector?.(".cd-shell-button__image");
    if (!image) return;
    const src = pressed ? button.dataset.pressedSrc : button.dataset.normalSrc;
    if (src && image.getAttribute("src") !== src) image.setAttribute("src", src);
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const runtime = AudioEngine.getRuntimeState();
    this.#cachedDeckState ??= getDeckState();
    const deckState = this.#effectiveDeckState(runtime);
    const prepared = await buildWidgetContext({
      baseContext: context,
      deckState,
      runtime,
      resolveDuration: (track, currentRuntime) => this.#resolveDuration(track, currentRuntime),
      getVolumePercent: (state) => this.#volumeController.getUiPercent(state),
      isMomentaryPressed: (id) => this.#isMomentaryPressed(id),
      preloadSummary: () => this.#preloadSummary()
    });
    this.#currentPlayerCanvas = prepared.canvas;
    this.#currentSelectedTrack = prepared.selectedTrack ?? null;
    return prepared.context;
  }
  async _onRender(context, options) {
    if (this.#closing) return;
    await super._onRender(context, options);
    if (this.#closing || !this.rendered) return;
    if (!pressedImages && typeof Image === "function") {
      pressedImages = Object.values(BUTTON_ASSETS).map(({ pressed }) => {
        const image = new Image();
        image.src = pressed;
        return image;
      });
    }
    window.removeEventListener("resize", this.#onResize);
    window.addEventListener("resize", this.#onResize);
    const root = this.element;
    document.fonts?.ready?.then?.(() => {
      if (!this.#closing && this.rendered && root === this.element) {
        this.#fitCassetteTitle();
        this.#updateTickerOverflow();
      }
    });
    document.fonts?.removeEventListener?.("loadingdone", this.#boundFontsLoaded);
    document.fonts?.addEventListener?.("loadingdone", this.#boundFontsLoaded);
    this.#resizeController.applySavedSize();
    this.#dragController.applySavedPosition();
    this.#dragController.attach();
    this.#resizeController.attach();
    this.#calibrationController.attach();

    this.#actionController.attach();
    this.#volumeController.attach();
    document.removeEventListener("visibilitychange", this.#boundVisibilityChange);
    document.addEventListener("visibilitychange", this.#boundVisibilityChange);

    this.#lastTickerMeasureKey = null;
    this.#cacheProgressDom();
    this.#syncDomFromState();
    this.#ensureDurationPreload();
    this.#ensureStrategyPreload();
    this.#updateProgressDom();
    this.#volumeController.updateThumb();
    this.#attachScaleObserver();
    if (this.#pendingRender) this.requestRender();
  }

  markClosing() {
    this.#closing = true;
    this.#pendingRender = false;
    this.#pendingClamp = false;
    if (this.#renderTimer !== null) {
      window.clearTimeout(this.#renderTimer);
      this.#renderTimer = null;
    }
    if (this.#resizeTimer !== null) {
      window.clearTimeout(this.#resizeTimer);
      this.#resizeTimer = null;
    }
    if (this.#shuttleTimer !== null) {
      window.clearTimeout(this.#shuttleTimer);
      this.#shuttleTimer = null;
    }
    this.#stopProgressTimer();
    this.#detachScaleObserver();
  }

  async _preClose(options) {
    this.markClosing();
    window.removeEventListener("resize", this.#onResize);
    document.fonts?.removeEventListener?.("loadingdone", this.#boundFontsLoaded);
    this.#stopProgressTimer();
    if (this.#renderTimer !== null) window.clearTimeout(this.#renderTimer);
    this.#renderTimer = null;
    document.removeEventListener("visibilitychange", this.#boundVisibilityChange);
    this.#detachScaleObserver();
    this.#timeSlotRefs = null;
    this.#currentSelectedTrack = null;
    this.#transcriptOpen = false;
    this.#transcriptTrackKey = null;
    this.#lastTickerMeasureKey = null;
    for (const timer of this.#momentaryTimers) window.clearTimeout(timer);
    this.#momentaryTimers.clear();
    this.#momentaryPressed.clear();
    this.#dragController.detach();
    this.#resizeController.detach();
    this.#calibrationController.detach();
    this.#volumeController.detach();
    this.#actionController.detach();
    if (widgetInstance === this) widgetInstance = null;
    await super._preClose?.(options);
  }

  #attachScaleObserver() {
    this.#detachScaleObserver();
    const shell = this.element?.querySelector?.(".cd-player-shell");
    if (!shell) return;

    const schedule = () => this.#scheduleScaleUpdate(shell);
    schedule();

    if (typeof ResizeObserver === "function") {
      this.#scaleObserver = new ResizeObserver(schedule);
      this.#scaleObserver.observe(shell);
    }
  }

  #scheduleScaleUpdate(shell) {
    if (this.#scaleRaf !== null) return;
    const run = () => {
      this.#scaleRaf = null;
      if (!this.rendered || !shell?.isConnected) return;
      const rect = shell.getBoundingClientRect?.();
      const width = Number(rect?.width);
      if (Number.isFinite(width) && width > 0) {
        const scale = Math.min(3, Math.max(0.45, width / 430));
        shell.style.setProperty("--cd-player-scale", scale.toFixed(4));
      }
      this.#fitCassetteTitle();
      this.#updateTickerOverflow();
      this.#updateDrawerPlacement();
      this.#updateTranscriptMaxHeight();
    };
    if (typeof window.requestAnimationFrame === "function") this.#scaleRaf = window.requestAnimationFrame(run);
    else run();
  }

  #detachScaleObserver() {
    this.#scaleObserver?.disconnect?.();
    this.#scaleObserver = null;
    if (this.#scaleRaf !== null && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(this.#scaleRaf);
    this.#scaleRaf = null;
  }

  #fitCassetteTitle() {
    const box = this.element?.querySelector?.("[data-cd-cassette-title]");
    const label = box?.querySelector?.("[data-cd-cassette-title-text]");
    if (!box || !label) return;

    const original = String(label.dataset.cdOriginalText || label.textContent || "").replace(/\s+/g, " ").trim();
    if (!original) return;
    label.dataset.cdOriginalText = original;

    const rect = box.getBoundingClientRect?.();
    const width = Number(rect?.width);
    const height = Number(rect?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;

    const style = getComputedStyle(label);
    const family = style.fontFamily || "sans-serif";
    const weight = style.fontWeight || "700";
    const canvas = this.#titleMeasureCanvas ??= document.createElement("canvas");
    const context = canvas.getContext?.("2d");
    const measureAt = 100;
    if (context) context.font = `${weight} ${measureAt}px ${family}`;

    const measureLine = (line) => {
      if (context) {
        const measured = context.measureText(line).width;
        if (Number.isFinite(measured) && measured > 0) return measured;
      }
      return Math.max(1, String(line).length * 52);
    };

    const lineHeight = 1.06;
    const allowedWidth = Math.max(1, width * 0.92);
    const allowedHeight = Math.max(1, height * 0.86);
    const maxSize = 42;

    const scoreLines = (lines) => {
      const maxWidthAtMeasure = Math.max(1, ...lines.map(measureLine));
      const sizeByWidth = (allowedWidth * measureAt) / maxWidthAtMeasure;
      const sizeByHeight = allowedHeight / Math.max(1, lines.length * lineHeight);
      return Math.max(4, Math.min(sizeByWidth, sizeByHeight, maxSize));
    };

    let bestLines = [original];
    let bestSize = scoreLines(bestLines);

    const singleWidthAtMax = (measureLine(original) * maxSize) / measureAt;
    if (singleWidthAtMax > allowedWidth) {
      const words = original.split(/\s+/g).filter(Boolean);
      if (words.length > 1) {
        for (let index = 1; index < words.length; index += 1) {
          const candidate = [words.slice(0, index).join(" "), words.slice(index).join(" ")];
          const size = scoreLines(candidate);
          if (size > bestSize + 0.4) {
            bestSize = size;
            bestLines = candidate;
          }
        }
      }
    }

    label.textContent = bestLines.join("\n");
    let size = bestSize;
    label.style.fontSize = `${size.toFixed(2)}px`;

    // One verification read catches font/canvas measurement differences without a read/write layout loop.
    const labelRect = label.getBoundingClientRect?.();
    if (labelRect && (labelRect.width > width * 0.96 || labelRect.height > height * 0.94)) {
      const widthRatio = (width * 0.96) / Math.max(1, labelRect.width);
      const heightRatio = (height * 0.94) / Math.max(1, labelRect.height);
      const ratio = Math.min(1, widthRatio, heightRatio);
      const estimatedDecrease = Math.max(1, Math.ceil(size - (size * ratio)));
      size = Math.max(4, size - Math.min(12, estimatedDecrease));
      label.style.fontSize = `${size.toFixed(2)}px`;
    }
  }

  #toggleTranscript() {
    if (this.#closing || !this.rendered) return;
    const state = this.#effectiveDeckState();
    const cassette = state.cassetteId ? getCassetteById(state.cassetteId) : null;
    const track = cassette?.tracks?.find?.(entry => entry.id === state.trackId) ?? null;
    const canView = Boolean(cassette && (game.user?.isGM || isCassetteVisibleToUser(cassette, game.user)));
    const hasTranscript = canView && Boolean(String(track?.transcript ?? "").trim());
    if (!hasTranscript) {
      this.#transcriptOpen = false;
    } else {
      this.#transcriptOpen = !this.#transcriptOpen;
    }
    this.#syncDomFromState();
  }

  #updateDrawerPlacement(drawer = this.element?.querySelector?.(".cd-library-drawer")) {
    if (!drawer || !this.element) return;
    const rect = this.element.getBoundingClientRect?.();
    if (!rect) return;
    const placement = resolveDrawerPlacement(rect, window.innerWidth || 1440);
    drawer.classList.toggle("is-drawer-right", placement.side === "right");
    drawer.classList.toggle("is-drawer-inset", placement.inset);
    drawer.style?.setProperty?.("--cd-drawer-max-width", `${placement.maxWidth}px`);
  }

  #updateTickerOverflow({ force = false } = {}) {
    const root = this.element;
    const viewport = root?.querySelector?.("[data-cd-ticker-viewport]");
    const ticker = root?.querySelector?.("[data-cd-ticker]");
    if (!viewport || !ticker) return;
    const parsePx = (value) => Number.parseFloat(value) || 0;
    const viewportStyle = typeof getComputedStyle === "function" ? getComputedStyle(viewport) : null;
    const paddingX = parsePx(viewportStyle?.paddingLeft) + parsePx(viewportStyle?.paddingRight);
    const borderX = parsePx(viewportStyle?.borderLeftWidth) + parsePx(viewportStyle?.borderRightWidth);
    const clientWidth = Number(viewport.clientWidth);
    let viewportWidth = 0;
    if (Number.isFinite(clientWidth) && clientWidth > 0) {
      viewportWidth = Math.max(0, Math.round(clientWidth - paddingX));
    } else {
      const rect = viewport.getBoundingClientRect?.();
      viewportWidth = Math.max(0, Math.round((Number(rect?.width ?? 0) || 0) - paddingX - borderX));
    }
    if (viewportWidth <= 0) return;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(ticker) : null;
    const font = style?.font || `${style?.fontWeight || "600"} ${style?.fontSize || "12px"} ${style?.fontFamily || "sans-serif"}`;
    const text = String(ticker.textContent ?? "");
    const measureKey = `${viewportWidth}|${font}|${text}`;
    if (!force && measureKey === this.#lastTickerMeasureKey) return;
    this.#lastTickerMeasureKey = measureKey;
    const scrollWidth = Number(ticker.scrollWidth);
    let textWidth = 0;
    if (Number.isFinite(scrollWidth) && scrollWidth > 0) {
      textWidth = scrollWidth;
    } else {
      const canvas = this.#titleMeasureCanvas ??= document.createElement?.("canvas");
      const context = canvas?.getContext?.("2d");
      if (context) {
        context.font = font;
        textWidth = Number(context.measureText(text)?.width ?? 0) || 0;
      } else {
        textWidth = Number(ticker.getBoundingClientRect?.()?.width ?? 0) || 0;
      }
    }
    const overflow = Math.ceil(textWidth - viewportWidth);
    if (overflow > 2 && text) {
      const durationSec = Math.max(5, Math.min(28, 3.5 + (overflow / 36)));
      ticker.style?.setProperty?.("--cd-ticker-shift", `-${overflow + 12}px`);
      ticker.style?.setProperty?.("--cd-ticker-duration", `${durationSec.toFixed(2)}s`);
      ticker.classList.add("is-scrolling");
    } else {
      ticker.classList.remove("is-scrolling");
      ticker.style?.removeProperty?.("--cd-ticker-shift");
      ticker.style?.removeProperty?.("--cd-ticker-duration");
    }
  }

  #updateTranscriptMaxHeight() {
    const root = this.element;
    const transcript = root?.querySelector?.("[data-cd-transcript]");
    if (!transcript || transcript.hidden) return;
    const anchor = root.querySelector?.(".cd-retro-bar") ?? root;
    const shell = root.querySelector?.(".cd-player-shell") ?? root;
    const anchorRect = anchor?.getBoundingClientRect?.() ?? {};
    const widgetRect = shell?.getBoundingClientRect?.() ?? anchorRect;
    const viewportHeight = Number(window.innerHeight || 900) || 900;
    const { placement, maxHeight } = resolveTranscriptPlacement(anchorRect, widgetRect, viewportHeight);
    transcript.classList?.toggle?.("is-above", placement === "above");
    transcript.classList?.toggle?.("is-inset", placement === "inset");
    transcript.style.maxHeight = `${maxHeight}px`;
  }

  async #toggleLibrary() {
    const current = getWidgetState();
    await updateWidgetState({ browserOpen: !current.browserOpen });
    this.#syncDomFromState();
  }

  async #openLid() {
    const result = await CassetteSocket.transport("open");
    if (!result?.ok) {
      if (!this.#isSilentPermissionResult(result)) {
        ui.notifications.warn(`Cassette Deck: крышку нельзя открыть (${result?.reason ?? "unknown"}).`);
      }
      return result;
    }

    await updateWidgetState({ browserOpen: true });
    this.#syncDomFromState();
    return result;
  }

  async #closeLid() {
    const result = await CassetteSocket.transport("closeLid");
    if (!result?.ok && !this.#isSilentPermissionResult(result)) {
      ui.notifications.warn(`Cassette Deck: крышку нельзя закрыть (${result?.reason ?? "unknown"}).`);
    }
    this.#syncDomFromState();
    return result;
  }

  async #toggleDebugOverlay() {
    const current = getWidgetState();
    await updateWidgetState({ debugOverlay: !current.debugOverlay });
    this.#syncDomFromState();
  }

  async #toggleCalibrationMode() {
    const current = getWidgetState();
    const enabled = !current.calibrationMode;
    await updateWidgetState({ calibrationMode: enabled, debugOverlay: enabled ? true : current.debugOverlay });
    this.requestRender();
  }

  async #resetLayoutOverride() {
    await setSetting(SETTINGS.playerLayoutOverride, {});
    ui.notifications.info("Cassette Deck: layout override сброшен.");
    this.requestRender();
  }

  #exportLayoutOverride() {
    const override = getLayoutOverride();
    console.log("Cassette Deck layout override", JSON.stringify(override, null, 2));
    ui.notifications.info("Cassette Deck: layout override выведен в консоль браузера.");
  }

  async #openSettings() {
    const sheet = game.settings?.sheet;
    if (sheet?.render) {
      try {
        return sheet.render({ force: true });
      } catch (error) {
        return sheet.render(true);
      }
    }
    const SettingsConfig = foundry.applications?.settings?.SettingsConfig;
    if (SettingsConfig) return new SettingsConfig().render({ force: true });
    ui.notifications?.info?.("Открой Configure Settings → Module Settings → Cassette Deck.");
    return null;
  }

  async #selectCassette(cassetteId) {
    if (!cassetteId) return;
    const result = await CassetteSocket.selectCassette(cassetteId);
    if (result?.ok) {
      this.#syncDomFromState();
      if (game.user.isGM) ui.notifications.info("Cassette Deck: кассета вставлена.");
    } else if (!this.#isSilentPermissionResult(result)) {
      ui.notifications.warn(`Cassette Deck: кассету нельзя выбрать (${result?.reason ?? "unknown"}).`);
    }
  }

  async #transport(action, options = {}) {
    const result = await CassetteSocket.transport(action, options);
    if (result?.ok) return;
    if (this.#isSilentPermissionResult(result)) return;
    ui.notifications.warn(`Cassette Deck: команда отклонена (${result?.reason ?? "unknown"}).`);
  }

  refreshFromTransportCommand(command = null) {
    this.#syncDomFromState();
    if (command?.action === "volume") {
      this.#volumeController.syncFromDeckState(command);
    }
  }

  refreshLibrary() {
    if (this.#closing) return;
    if (!this.rendered) return;
    if (!this.element) return;
    const drawer = this.element.querySelector(".cd-library-drawer");
    if (drawer) {
      const canBrowse = Boolean(game.user?.isGM || canUseControl("browseUnlocked", game.user));
      const rows = [...drawer.querySelectorAll("[data-cassette-id]")];
      const visible = canBrowse ? getCassetteSummaries({ visibleTo: game.user }) : [];
      const visibleById = new Map(visible.map((entry) => [entry.id, entry]));
      for (const row of rows) {
        const entry = visibleById.get(row.dataset.cassetteId);
        row.hidden = !entry;
        if (entry) {
          row.title = entry.title;
          const titleNode = row.querySelector(".cd-widget-cassette__title");
          if (titleNode) titleNode.textContent = entry.title;
        }
      }
      if (!canBrowse) {
        drawer.classList.remove("is-open");
        drawer.hidden = true;
        drawer.inert = true;
      }
      if (rows.length !== visible.length || rows.some((row, index) => row.dataset.cassetteId !== visible[index].id)) {
        this.requestRender();
      }
    }
    this.#syncDomFromState();
  }

  handlePermissionsChanged() {
    this.#transcriptOpen = false;
    if (this.#closing || !this.rendered || !this.element) return;
    const root = this.element;
    const state = this.#effectiveDeckState();
    const cassette = state.cassetteId ? getCassetteById(state.cassetteId) : null;
    const track = cassette?.tracks?.find?.(entry => entry.id === state.trackId) ?? null;
    const canViewCassette = Boolean(cassette && (game.user?.isGM || isCassetteVisibleToUser(cassette, game.user)));
    const canBrowse = Boolean(game.user?.isGM || canUseControl("browseUnlocked", game.user));
    const drawer = root.querySelector(".cd-library-drawer");
    if (drawer) {
      if (!canBrowse) {
        drawer.classList.remove("is-open");
        drawer.hidden = true;
        drawer.inert = true;
      } else {
        const visibleIds = new Set(getCassetteSummaries({ visibleTo: game.user }).map((entry) => entry.id));
        for (const row of drawer.querySelectorAll("[data-cassette-id]")) {
          row.hidden = !visibleIds.has(row.dataset.cassetteId);
        }
      }
    }
    const libToggle = root.querySelector('[data-action="toggle-widget-library"]');
    if (libToggle && !canBrowse) libToggle.hidden = true;
    const transcriptText = canViewCassette ? String(track?.transcript ?? "").trim() : "";
    const hasTranscript = Boolean(transcriptText);
    this.#transcriptTrackKey = `${cassette?.id ?? ""}:${track?.id ?? ""}:${canViewCassette ? "1" : "0"}`;
    const transcriptBtn = root.querySelector('[data-action="toggle-transcript"]');
    if (transcriptBtn) {
      transcriptBtn.hidden = !hasTranscript;
      transcriptBtn.classList?.remove("is-active");
      transcriptBtn.setAttribute?.("aria-expanded", "false");
    }
    const transcript = root.querySelector("[data-cd-transcript]");
    if (transcript) {
      transcript.textContent = "";
      transcript.hidden = true;
    }
    const counter = root.querySelector("[data-cd-track-counter]");
    if (counter) counter.textContent = canViewCassette ? formatTrackCounter(cassette, track) : "--/--";
    const ticker = root.querySelector("[data-cd-ticker]");
    if (ticker) {
      const nextTicker = !cassette
        ? "Кассета не выбрана"
        : (canViewCassette ? (track?.title || cassette.title) : "Скрытая запись");
      if (ticker.textContent !== nextTicker) ticker.textContent = nextTicker;
      this.#updateTickerOverflow();
    }
    const label = root.querySelector("[data-cd-cassette-title-text]");
    const title = cassetteLabelText(cassette, { visible: canViewCassette });
    const font = cassetteLabelFontValue(cassette, { visible: canViewCassette });
    if (label) {
      label.dataset.cdOriginalText = label.textContent = title;
      label.dataset.font = font;
      if (font) label.parentElement?.style?.setProperty?.("--cd-cassette-label-font", font);
      else label.parentElement?.style?.removeProperty?.("--cd-cassette-label-font");
      const baseImg = root.querySelector(".cd-player-shell__cassette-base");
      if (baseImg) baseImg.alt = title;
      if (cassette) this.#fitCassetteTitle();
    }
  }

  #syncDomFromState() {
    if (this.#closing || !this.rendered || !this.element) return;
    const root = this.element;
    const runtime = AudioEngine.getRuntimeState();
    const state = this.#effectiveDeckState(runtime);
    const widget = getWidgetState();
    const cassette = state.cassetteId ? getCassetteById(state.cassetteId) : null;
    const track = cassette?.tracks?.find?.(entry => entry.id === state.trackId) ?? null;
    const canViewCassette = Boolean(cassette && (game.user?.isGM || isCassetteVisibleToUser(cassette, game.user)));
    const hidden = (selector, value) => {
      const node = root.querySelector(selector);
      if (node) node.hidden = Boolean(value);
    };
    const titleBox = root.querySelector("[data-cd-cassette-title]");
    const titleWasHidden = Boolean(titleBox?.hidden);
    const canBrowseUnlocked = Boolean(game.user?.isGM || canUseControl("browseUnlocked", game.user));
    const canSelectCassette = Boolean(game.user?.isGM || canUseControl("selectCassette", game.user));
    const canCloseLid = canSelectCassette;
    hidden(".cd-player-shell__lid--open", !state.lidOpen);
    hidden(".cd-player-shell__lid--closed", state.lidOpen);
    hidden('.cd-library-drawer [data-action="close-lid"]', !canSelectCassette || !state.lidOpen);
    hidden('.cd-library-drawer [data-action="open-lid"]', !canSelectCassette || state.lidOpen);
    hidden('.cd-library-drawer [data-action="transport-eject"]', !cassette);
    hidden(".cd-player-shell__cassette-layer", !cassette);
    hidden("[data-cd-cassette-title]", !cassette);
    const label = root.querySelector("[data-cd-cassette-title-text]");
    const title = cassetteLabelText(cassette, { visible: canViewCassette });
    const font = cassetteLabelFontValue(cassette, { visible: canViewCassette });
    const labelChanged = Boolean(label && (label.dataset.cdOriginalText !== title || label.dataset.font !== font));
    if (label && (labelChanged || (cassette && titleWasHidden))) {
      label.dataset.cdOriginalText = label.textContent = title;
      label.dataset.font = font;
      if (font) label.parentElement?.style?.setProperty?.("--cd-cassette-label-font", font);
      else label.parentElement?.style?.removeProperty?.("--cd-cassette-label-font");
      const baseImg = root.querySelector(".cd-player-shell__cassette-base");
      if (baseImg) baseImg.alt = title;
      if (cassette) this.#fitCassetteTitle();
    }
    const spin = resolveReelSpin(runtime, state);
    for (const wheel of root.querySelectorAll(".cd-cassette-wheel")) {
      wheel.classList.toggle("is-spinning", spin.active);
      if (spin.active) {
        wheel.classList.toggle("is-fast", spin.fast);
        wheel.classList.toggle("is-backward", spin.direction === "backward");
        wheel.classList.toggle("is-forward", spin.direction === "forward");
        wheel.style.setProperty("--cd-wheel-duration", `${spin.durationMs}ms`);
      }
    }
    if (spin.fast) {
      const cmd = runtime?.command;
      const delayMs = Number(cmd?.transportDelayMs ?? 0) || 0;
      const nowMs = getSharedNow();
      const elapsed = Number.isFinite(cmd?.receivedAtPerf)
        ? performance.now() - cmd.receivedAtPerf
        : nowMs - Number(cmd?.issuedAt ?? cmd?.dispatchedAt ?? nowMs);
      const remainingMs = Math.min(5000, Math.max(25, Math.ceil(delayMs + 95 - Math.max(0, elapsed))));
      if (this.#shuttleTimer !== null) window.clearTimeout(this.#shuttleTimer);
      this.#shuttleTimer = window.setTimeout(() => {
        this.#shuttleTimer = null;
        this.#syncDomFromState();
      }, remainingMs);
    } else if (this.#shuttleTimer !== null) {
      window.clearTimeout(this.#shuttleTimer);
      this.#shuttleTimer = null;
    }
    for (const id of Object.keys(BUTTON_ASSETS)) {
      this.#setButtonPressedDom(id, this.#isMomentaryPressed(id) || this.#isPersistentButtonPressed(id, state));
    }
    const openButton = root.querySelector('[data-button-id="open"]');
    if (openButton) {
      const openState = resolveOpenButtonState({
        lidOpen: Boolean(state.lidOpen),
        canBrowseUnlocked,
        canSelectCassette,
        canCloseLid,
        localDrawerOpen: Boolean(widget.browserOpen)
      });
      openButton.dataset.action = openState.action;
      openButton.title = openState.allowed ? openState.title : `${openState.title} · Нет доступа к этой кнопке`;
      const openImg = openButton.querySelector?.(".cd-shell-button__image");
      if (openImg) openImg.alt = openButton.title;
      openButton.disabled = !openState.allowed;
      openButton.classList?.toggle("is-disabled", !openState.allowed);
      if (openState.allowed) openButton.removeAttribute?.("aria-disabled");
      else openButton.setAttribute?.("aria-disabled", "true");
    }
    const drawer = root.querySelector(".cd-library-drawer");
    const open = Boolean(canBrowseUnlocked && widget.browserOpen);
    if (drawer) {
      drawer.hidden = !canBrowseUnlocked;
      drawer.classList.toggle("is-open", open);
      this.#updateDrawerPlacement(drawer);
      drawer.inert = !open;
      for (const row of drawer.querySelectorAll("[data-cassette-id]")) {
        row.classList.toggle("is-selected", row.dataset.cassetteId === cassette?.id);
      }
    }
    const toggle = root.querySelector('[data-action="toggle-widget-library"]');
    if (toggle && toggle !== openButton) {
      toggle.classList.toggle("is-active", open);
      toggle.setAttribute("aria-expanded", String(open));
    }
    const debug = Boolean(game.user?.isGM && widget.debugOverlay);
    const widgetRoot = root.matches?.("[data-cd-widget]") ? root : root.querySelector("[data-cd-widget]");
    widgetRoot?.classList.toggle("is-debug", debug);
    const debugToggle = root.querySelector('[data-action="toggle-debug-overlay"]');
    debugToggle?.classList.toggle("is-active", debug);
    debugToggle?.setAttribute?.("aria-pressed", String(debug));
    const counter = root.querySelector("[data-cd-track-counter]");
    if (counter) counter.textContent = canViewCassette ? formatTrackCounter(cassette, track) : "--/--";
    const transcriptText = canViewCassette ? String(track?.transcript ?? "").trim() : "";
    const hasTranscript = Boolean(transcriptText);
    const nextTrackKey = `${cassette?.id ?? ""}:${track?.id ?? ""}:${canViewCassette ? "1" : "0"}`;
    if (!hasTranscript || nextTrackKey !== this.#transcriptTrackKey) this.#transcriptOpen = false;
    this.#transcriptTrackKey = nextTrackKey;
    const transcriptBtn = root.querySelector('[data-action="toggle-transcript"]');
    if (transcriptBtn) {
      transcriptBtn.hidden = !hasTranscript;
      transcriptBtn.classList?.toggle("is-active", hasTranscript && this.#transcriptOpen);
      transcriptBtn.setAttribute?.("aria-expanded", String(Boolean(hasTranscript && this.#transcriptOpen)));
    }
    const ticker = root.querySelector("[data-cd-ticker]");
    if (ticker) {
      const nextTicker = !cassette
        ? "Кассета не выбрана"
        : (canViewCassette ? (track?.title || cassette.title) : "Скрытая запись");
      if (ticker.textContent !== nextTicker) ticker.textContent = nextTicker;
      this.#updateTickerOverflow();
    }
    const transcript = root.querySelector("[data-cd-transcript]");
    if (transcript) {
      transcript.textContent = transcriptText;
      transcript.hidden = !(hasTranscript && this.#transcriptOpen);
      if (!transcript.hidden) this.#updateTranscriptMaxHeight();
    }
    const changed = track?.path !== this.#currentSelectedTrack?.path;
    this.#currentSelectedTrack = track;
    if (changed) this.#ensureDurationPreload();
    this.#ensureStrategyPreload();
    this.#volumeController.syncFromDeckState(state);
    this.#updateProgressDom();
    if (state.status !== "playing") this.#stopProgressTimer();
    else if (this.#progressTimer === null) this.#startProgressTimer();
  }

  #effectiveDeckState(runtime = AudioEngine.getRuntimeState(), baseState = this.#cachedDeckState) {
    return effectiveDeckStateFromRuntime({ runtime, baseState: baseState ?? getDeckState() });
  }

  #startProgressTimer() {
    this.#stopProgressTimer();
    const tick = () => {
      this.#progressTimer = null;
      if (!this.rendered || document.visibilityState === "hidden") return;
      this.#updateProgressDom();
      const state = this.#effectiveDeckState(AudioEngine.getRuntimeState());
      if (state.status === "playing") this.#progressTimer = window.setTimeout(tick, 200);
    };

    const state = this.#effectiveDeckState(AudioEngine.getRuntimeState());
    if (state.status !== "playing" || document.visibilityState === "hidden") return;
    this.#updateProgressDom();
    this.#progressTimer = window.setTimeout(tick, 200);
  }

  #stopProgressTimer() {
    if (this.#progressTimer !== null) window.clearTimeout(this.#progressTimer);
    this.#progressTimer = null;
  }

  #cacheProgressDom() {
    const build = (kind) => {
      const container = this.element?.querySelector?.(`[data-cd-time-slots="${kind}"]`);
      if (!container) return null;
      return { container, chars: Array.from(container.querySelectorAll?.("[data-cd-time-char]") ?? []) };
    };
    this.#timeSlotRefs = { current: build("current"), duration: build("duration") };
    this.#lastTimeLabels = { current: null, duration: null };
  }

  #updateProgressDom() {
    if (!this.rendered || !this.element) return;
    const runtime = AudioEngine.getRuntimeState();
    const deckState = this.#effectiveDeckState(runtime);
    const deckTrackPath = normalizeTrackPath(deckState.trackPath);
    const runtimeMatchesPath = Boolean(deckTrackPath && normalizeTrackPath(runtime?.path) === deckTrackPath);
    const duration = normalizeDuration(deckState.duration)
      ?? (deckTrackPath ? PreloadService.getCachedDuration(deckTrackPath) : null)
      ?? (runtimeMatchesPath ? normalizeDuration(runtime?.duration) : null);
    const useRuntime = deckState.status === "playing" && runtime.playing && !isShuttling(runtime.command)
      && normalizeDuration(runtime.duration) > 0
      && runtimeMatchesPath;
    const offset = useRuntime ? clampOffset(runtime.currentTime, duration) : clampOffset(estimateOffset(deckState), duration);

    this.#updateTimeSlots("current", formatTime(offset));
    this.#updateTimeSlots("duration", formatTime(duration));
  }

  #updateTimeSlots(kind, label) {
    const normalized = fixedTimeLabel(label);
    if (this.#lastTimeLabels[kind] === normalized) return;
    const refs = this.#timeSlotRefs?.[kind];
    if (!refs?.container) return;
    this.#lastTimeLabels[kind] = normalized;
    refs.container.setAttribute("aria-label", normalized);
    const chars = normalized.split("");
    refs.chars.forEach((node, index) => {
      const char = chars[index] ?? "-";
      if (node.textContent !== char) node.textContent = char;
      node.classList.toggle("is-digit", /\d/.test(char));
      node.classList.toggle("is-separator", char === ":");
      node.classList.toggle("is-blank", char === "-");
    });
  }

  #resolveDuration(track = null, runtime = null) {
    const trackDuration = normalizeDuration(track?.duration);
    if (trackDuration !== null) return trackDuration;
    const trackPath = normalizeTrackPath(track?.path);
    if (!trackPath) return null;
    const cachedDuration = PreloadService.getCachedDuration(trackPath);
    if (cachedDuration !== null) return cachedDuration;
    if (normalizeTrackPath(runtime?.path) === trackPath) {
      const runtimeDuration = normalizeDuration(runtime?.duration);
      if (runtimeDuration !== null) return runtimeDuration;
    }
    return null;
  }

  #ensureDurationPreload() {
    const selectedTrack = this.#currentSelectedTrack;
    if (!selectedTrack?.path) return;
    void PreloadService.preloadTrack(selectedTrack).then(() => this.#updateProgressDom());
  }

  #ensureStrategyPreload() {
    const deckState = this.#effectiveDeckState(AudioEngine.getRuntimeState());
    const strategy = String(getSetting(SETTINGS.preloadStrategy) || "cassette");
    const key = `${strategy}:${deckState.cassetteId ?? "none"}:${deckState.trackId ?? "none"}`;
    if (key === this.#lastStrategyWarmKey) return;
    this.#lastStrategyWarmKey = key;
    void PreloadService.warmFromCurrentContext({ reason: "widget-render" }).then(() => this.#updateProgressDom());
  }

  #preloadSummary() {
    return preloadSummaryLabel(PreloadService.getSummary());
  }


  async #saveLayoutArea(id, area) {
    const current = getLayoutOverride();
    const next = foundry.utils.mergeObject(current, { areas: { [id]: area } }, { inplace: false });
    await setSetting(SETTINGS.playerLayoutOverride, next);
  }

  cacheDeckState(deckState) {
    this.#cachedDeckState = foundry.utils.mergeObject(this.#cachedDeckState ?? getDeckState(), deckState ?? {}, { inplace: false });
    this.#syncDomFromState();
  }

  invalidatePreloadWarmKey() {
    this.#lastStrategyWarmKey = null;
  }

  #isSilentPermissionResult(result) {
    if (game.user?.isGM) return false;
    return ["PERMISSION_DENIED", "NOT_VISIBLE", "NOT_AVAILABLE", "NOT_PLAYING", "WIDGET_CLOSED"].includes(String(result?.code || ""));
  }
}

export function getWidget() {
  return widgetInstance;
}

export async function openWidget({ force = false, silent = true } = {}) {
  while (closing) await closing;
  if (!canOpenWidget(game.user)) {
    if (!silent && game.user?.isGM) ui.notifications.warn("Cassette Deck: у этого пользователя нет доступа к виджету.");
    return null;
  }
  const widget = widgetInstance ??= new CassetteWidget();
  if (!widget.rendered) {
    opening ??= widget.render({ force: true })
      .catch((error) => {
        if (widgetInstance === widget && !widget.rendered && !closing) widgetInstance = null;
        throw error;
      })
      .finally(() => { opening = null; });
    await opening;
  }
  if (widgetInstance === widget && !closing && !widget.rendered) {
    widgetInstance = null;
    return null;
  }
  if (widgetInstance !== widget || closing || !widget.rendered) return null;
  if (force) widget.bringToFront?.();
  return widget;
}

export async function closeWidget() {
  if (closing) return closing;
  if (!widgetInstance) return null;
  const widget = widgetInstance;
  widget.markClosing();
  const pendingOpen = opening;
  closing = Promise.resolve(pendingOpen)
    .catch(() => null)
    .then(() => (widget.rendered ? widget.close() : null))
    .finally(() => {
      if (widgetInstance === widget) widgetInstance = null;
      closing = null;
    });
  return closing;
}

export async function toggleWidget() {
  if (widgetInstance && !closing) return closeWidget();
  return openWidget({ force: true, silent: false });
}
