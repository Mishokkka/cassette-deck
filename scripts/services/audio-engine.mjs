import { getSharedAudioContext, resumeSharedAudioContextSync } from "./audio/shared-audio-context.mjs";
import { AuthorityService } from "../core/authority.mjs";
import { buildCommandFromDeckState } from "./deck-service.mjs";
import { getDeckState } from "../core/settings.mjs";
import { PreloadService } from "./preload-service.mjs";
import { HOOKS, MODULE_ID, MODULE_TITLE, SETTINGS } from "../core/constants.mjs";
import { logger } from "../core/logger.mjs";
import { EffectsService } from "./effects-service.mjs";
import { NativeAudioHandle } from "./audio/native-audio-handle.mjs";
import { commandMayMutatePlayback, makeCommandEpochContext, normalizeVolume } from "./audio/command-generation.mjs";
import { getSharedNow, normalizeTimestamp } from "../core/utils.mjs";
import { compareCommandOrder, normalizeTrackPath, playbackAnchor, projectPlaybackOffset } from "../models/deck-state.mjs";

function playbackIdentity(state) {
  return JSON.stringify([state.authorityEpoch ?? 0, state.playbackSeq ?? 0, state.status, state.cassetteId, state.trackId,
    normalizeTrackPath(state.trackPath ?? state.path)]);
}

function mediaSessionIdentity(state) {
  return JSON.stringify([state.playbackSeq ?? 0, state.status, state.cassetteId, state.trackId,
    normalizeTrackPath(state.trackPath ?? state.path)]);
}

function effectsSignature(command = {}) {
  const rate = Math.max(0.1, Number(command.playbackRate ?? 1) || 1);
  const multiplier = Number.isFinite(Number(command.volumeMultiplier)) ? Number(command.volumeMultiplier) : 1;
  const fx = command.nativeEffects?.enabled
    ? {
        enabled: true,
        preset: command.nativeEffects.preset ?? command.effectPreset ?? null,
        lowpass: Number(command.nativeEffects.lowpass ?? 0) || 0,
        highpass: Number(command.nativeEffects.highpass ?? 0) || 0,
        noise: Number(command.nativeEffects.noise ?? 0) || 0,
        hum: Number(command.nativeEffects.hum ?? 0) || 0,
        saturation: Number(command.nativeEffects.saturation ?? 0) || 0,
        compression: Number(command.nativeEffects.compression ?? 0) || 0,
        wowFlutter: Number(command.nativeEffects.wowFlutter ?? 0) || 0,
        toneWobble: Number(command.nativeEffects.toneWobble ?? 0) || 0,
        dropout: Number(command.nativeEffects.dropout ?? 0) || 0,
        dropoutDepth: Number(command.nativeEffects.dropoutDepth ?? 0) || 0,
        dropoutHoldMs: Number(command.nativeEffects.dropoutHoldMs ?? 0) || 0
      }
    : null;
  return JSON.stringify([rate, multiplier, fx]);
}

const activationEvents = ["pointerdown", "keydown", "touchstart"];

function isAutoplayError(error) {
  return error?.name === "NotAllowedError" || (error?.name !== "AbortError" && /autoplay|user (?:interaction|gesture)|didn.t interact/i.test(String(error?.message ?? "")));
}

class CassetteAudioEngine {
  #autoplayBlocked = false;
  #recovering = false;
  #recoverySeq = 0;
  #lastAutoplayNotice = -Infinity;
  #dspUnlockPending = false;
  #deferredDspParams = null;
  #dspUnlockGeneration = 0;

  #scheduleDeferredDspUnlock(params) {
    if (!params?.nativeEffects?.enabled) {
      this.#clearDeferredDspUnlock();
      return;
    }
    this.#dspUnlockGeneration += 1;
    this.#deferredDspParams = params;
    if (this.#dspUnlockPending) return;
    this.#dspUnlockPending = true;
    for (const type of activationEvents) window.addEventListener(type, this.#unlockDeferredDsp, { capture: true });
  }

  #clearDeferredDspUnlock() {
    this.#dspUnlockGeneration += 1;
    this.#deferredDspParams = null;
    if (!this.#dspUnlockPending) return;
    this.#dspUnlockPending = false;
    for (const type of activationEvents) window.removeEventListener(type, this.#unlockDeferredDsp, { capture: true });
  }

  #unlockDeferredDsp = (event) => {
    if (!this.#dspUnlockPending || event?.isTrusted === false || ["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event?.key)) return;
    const params = this.#deferredDspParams;
    const handle = this.#handle;
    if (!params || !handle?.playing) return this.#clearDeferredDspUnlock();
    const resume = resumeSharedAudioContextSync();
    this.#clearDeferredDspUnlock();
    const unlockGen = this.#dspUnlockGeneration;
    void Promise.resolve(resume)
      .then(() => {
        if (unlockGen === this.#dspUnlockGeneration && this.#handle === handle && handle.playing) {
          return handle.refreshEffects(params);
        }
      })
      .catch((error) => logger.log("Deferred DSP gesture unlock failed.", error));
  };

  #blockAutoplay() {
    if (this.#autoplayBlocked) return;
    this.#autoplayBlocked = true;
    if (Date.now() - this.#lastAutoplayNotice >= 8000) {
      this.#lastAutoplayNotice = Date.now();
      globalThis.ui?.notifications?.warn?.("Cassette Deck: кликните в любом месте экрана, чтобы включить звук кассетника.");
    }
    for (const type of activationEvents) window.addEventListener(type, this.#recover, { capture: true });
  }

  #clearRecovery() {
    this.#recovering = false;
    this.#recoverySeq += 1;
    this.#clearDeferredDspUnlock();
    if (!this.#autoplayBlocked) return;
    this.#autoplayBlocked = false;
    for (const type of activationEvents) window.removeEventListener(type, this.#recover, { capture: true });
  }

  #recover = event => {
    if (!this.#autoplayBlocked || this.#recovering || event.isTrusted === false || ["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return;
    const state = getDeckState();
    const intent = this.#lastPlaybackCommand;
    const stateOrder = intent ? compareCommandOrder(state, intent) : 1;
    if (stateOrder > 0 && state.status !== "playing") return this.#clearRecovery();
    const useIntent = Boolean(intent?.path && intent.status === "playing" && stateOrder <= 0);
    const activeIntent = useIntent ? intent : (state.status === "playing" ? buildCommandFromDeckState(state) : null);
    if (!activeIntent?.path) return this.#clearRecovery();

    const samePlaybackAsState = stateOrder >= 0 && playbackIdentity(activeIntent) === playbackIdentity(state);
    const stateStartedAt = samePlaybackAsState ? normalizeTimestamp(state.startedAt) : null;
    const timing = stateStartedAt
      ? { anchorAt: stateStartedAt, offset: state.offset ?? 0 }
      : { anchorAt: activeIntent.anchorAt, offset: activeIntent.offset };
    const latestOrdered = this.#lastOrderedCommand;
    const orderSource = latestOrdered && compareCommandOrder(latestOrdered, activeIntent) > 0
      && Number(latestOrdered.authorityEpoch ?? 0) === Number(activeIntent.authorityEpoch ?? 0)
      && Number(latestOrdered.playbackSeq ?? 0) === Number(activeIntent.playbackSeq ?? 0)
      ? latestOrdered
      : activeIntent;
    const orderSourceNewerThanState = compareCommandOrder(orderSource, state) > 0;
    const volume = !orderSourceNewerThanState && samePlaybackAsState && Number.isFinite(Number(state.volume))
      ? state.volume
      : (Number.isFinite(Number(orderSource.volume)) ? orderSource.volume : activeIntent.volume);
    const freshAcoustics = useIntent && samePlaybackAsState && state.status === "playing" && state.cassetteId
      ? buildCommandFromDeckState(state)
      : null;
    const acoustics = freshAcoustics
      ? {
          effectPreset: freshAcoustics.effectPreset,
          playbackRate: freshAcoustics.playbackRate,
          volumeMultiplier: freshAcoustics.volumeMultiplier,
          nativeEffects: freshAcoustics.nativeEffects
        }
      : {};

    void resumeSharedAudioContextSync().catch(error => logger.log("Audio unlock failed.", error));
    this.#recovering = true;
    const recoverySeq = ++this.#recoverySeq;
    void this.applyTransportCommand({
      ...activeIntent,
      ...acoustics,
      action: "sync",
      commandId: `unlock-${recoverySeq}`,
      authorityEpoch: orderSource.authorityEpoch ?? activeIntent.authorityEpoch,
      playbackSeq: orderSource.playbackSeq ?? activeIntent.playbackSeq,
      seq: orderSource.seq ?? activeIntent.seq,
      revision: orderSource.revision ?? activeIntent.revision,
      ...timing,
      volume,
      clickSfx: false,
      fadeInMs: 0,
      fromUserGesture: true
    })
      .catch(error => logger.warn("Audio unlock failed.", error))
      .finally(() => {
        if (this.#recoverySeq === recoverySeq) this.#recovering = false;
      });
  };

  #handle = null;
  #path = null;
  #lastSeq = 0;
  #lastCommand = null;
  #lastPlaybackCommand = null;
  #lastError = null;
  #desiredVolume = null;
  #worldVolume = null;
  #worldVolumeMultiplier = 1;
  #commandEpoch = 0;
  #lastOrderedCommand = null;
  #appliedPlaybackIdentity = null;
  #appliedMediaSession = null;
  #appliedEffectsSignature = null;
  #pendingPlayback = null;
  #deferredAcousticCheck = false;
  #stateTimer = null;

  #recordWorldVolume(volume, multiplier) {
    if (Number.isFinite(Number(volume))) {
      this.#worldVolume = Math.min(1, Math.max(0, Number(volume)));
    }
    if (multiplier !== undefined && multiplier !== null && Number.isFinite(Number(multiplier))) {
      this.#worldVolumeMultiplier = Number(multiplier);
    }
    if (this.#worldVolume !== null) {
      this.#desiredVolume = this.#normalizeOutputVolume(this.#worldVolume, this.#worldVolumeMultiplier);
    }
  }

  #stateNeedsRecovery(state) {
    if (!state || typeof state !== "object") return false;
    if (playbackIdentity(state) !== this.#appliedPlaybackIdentity) return true;
    if (state.status !== "playing") return false;
    if (Number.isFinite(Number(state.volume)) && this.#worldVolume !== null
      && Math.abs(Math.min(1, Math.max(0, Number(state.volume))) - this.#worldVolume) > 0.001) {
      return true;
    }
    if (this.#appliedEffectsSignature !== null) {
      const expected = effectsSignature(buildCommandFromDeckState(state));
      if (expected !== this.#appliedEffectsSignature) return true;
    }
    return false;
  }

  cancelStateRecovery() {
    if (this.#stateTimer !== null) window.clearTimeout(this.#stateTimer);
    this.#stateTimer = null;
  }

  scheduleStateRecovery(state) {
    if (AuthorityService.isLocalAuthority || !this.#stateNeedsRecovery(state)) return this.cancelStateRecovery();
    if (this.#stateTimer !== null) return;
    this.#stateTimer = window.setTimeout(async () => {
      this.#stateTimer = null;
      try {
        const fresh = getDeckState();
        if (AuthorityService.isLocalAuthority || !AuthorityService.isStateAuthorityCurrent(fresh)
          || !this.#stateNeedsRecovery(fresh)
          || (this.#autoplayBlocked && this.#lastPlaybackCommand && playbackIdentity(fresh) === playbackIdentity(this.#lastPlaybackCommand))) return;
        await this.applyTransportCommand(buildCommandFromDeckState(fresh, { syncReason: "missed-transport" }));
      } catch (error) {
        logger.warn("Missed transport recovery failed.", error);
      }
    }, 1000);
  }

  async #applyEffectsRefresh({ command, playbackRate, targetEffectsSig, isCurrent }) {
    this.#clearDeferredDspUnlock();
    await this.#handle?.refreshEffects?.({
      playbackRate,
      nativeEffects: command.nativeEffects ?? null
    });
    if (!isCurrent()) return false;
    this.#appliedEffectsSignature = targetEffectsSig;
    const sharedCtx = getSharedAudioContext();
    if (command.nativeEffects?.enabled && this.#handle?.effectsState?.enabled === false && sharedCtx && sharedCtx.state !== "running") {
      this.#scheduleDeferredDspUnlock({ playbackRate, nativeEffects: command.nativeEffects });
    } else {
      this.#clearDeferredDspUnlock();
    }
    return true;
  }

  async #reconcileDeferredAcoustics(identity, isCurrent) {
    if (!isCurrent() || !this.#handle?.playing) return;
    const fresh = getDeckState();
    if (!fresh || fresh.status !== "playing" || !fresh.cassetteId) return;
    if (playbackIdentity(fresh) !== identity) {
      if (!AuthorityService.isLocalAuthority && this.#stateNeedsRecovery(fresh)) this.scheduleStateRecovery(fresh);
      return;
    }
    if (!AuthorityService.isStateAuthorityCurrent(fresh)) return;
    if (this.#lastOrderedCommand && compareCommandOrder(fresh, this.#lastOrderedCommand) < 0) return;

    const freshCommand = buildCommandFromDeckState(fresh, { syncReason: "deferred-acoustics" });
    if (this.#lastOrderedCommand && compareCommandOrder(freshCommand, this.#lastOrderedCommand) > 0) {
      this.#lastOrderedCommand = foundry.utils.deepClone(freshCommand);
    }
    if (this.#lastPlaybackCommand && playbackIdentity(this.#lastPlaybackCommand) === identity) {
      this.#lastPlaybackCommand = {
        ...this.#lastPlaybackCommand,
        effectPreset: freshCommand.effectPreset,
        playbackRate: freshCommand.playbackRate,
        volumeMultiplier: freshCommand.volumeMultiplier,
        nativeEffects: foundry.utils.deepClone(freshCommand.nativeEffects),
        volume: freshCommand.volume
      };
    }
    this.#recordWorldVolume(freshCommand.volume, freshCommand.volumeMultiplier);
    const targetEffectsSig = effectsSignature(freshCommand);
    const effectsChanged = this.#appliedEffectsSignature === null || targetEffectsSig !== this.#appliedEffectsSignature;
    if (effectsChanged) {
      const playbackRate = Math.max(0.1, Number(freshCommand.playbackRate ?? 1) || 1);
      const applied = await this.#applyEffectsRefresh({ command: freshCommand, playbackRate, targetEffectsSig, isCurrent });
      if (!applied) return;
    }
    const targetVolume = this.#desiredVolume ?? this.#normalizeOutputVolume(freshCommand.volume ?? 0.8, freshCommand.volumeMultiplier ?? this.#worldVolumeMultiplier ?? 1);
    if (effectsChanged || this.#handle.volume === null || Math.abs(Number(this.#handle.volume) - targetVolume) > 0.001) {
      this.#handle.setVolume?.(targetVolume);
    }
  }

  #lastErrorNotice = { key: null, at: 0 };

  get lastSeq() {
    return this.#lastSeq;
  }

  get lastError() {
    return this.#lastError;
  }

  getRuntimeState() {
    return {
      path: this.#path,
      seq: this.#lastSeq,
      command: this.#lastCommand,
      playbackCommand: this.#lastPlaybackCommand,
      error: this.#lastError,
      autoplayBlocked: this.#autoplayBlocked,
      playing: this.#handle?.playing ?? false,
      currentTime: this.#handle?.currentTime ?? 0,
      duration: this.#handle?.duration ?? null,
      volume: this.#handle?.volume ?? null,
      engine: this.#handle?.kind ?? null,
      effects: this.#handle?.effectsState ?? null
    };
  }

  async applyTransportCommand(command = {}) {
    const seq = Number(command.seq ?? 0);
    if (this.#lastCommand?.commandId && command.commandId === this.#lastCommand.commandId) {
      return { ok: true, ignored: true, reason: "duplicate command" };
    }
    const order = this.#lastOrderedCommand ? compareCommandOrder(command, this.#lastOrderedCommand) : 1;
    if (this.#lastOrderedCommand) {
      if (order < 0) {
        logger.log("Ignoring stale audio command.", command);
        return { ok: true, ignored: true, reason: "stale command" };
      }
      if (order === 0 && command.action !== "sync") {
        logger.warn("Ignoring conflicting audio command with an already-applied order tuple.", command);
        return { ok: false, ignored: true, reason: "conflicting command order" };
      }
    }

    const clonedCommand = foundry.utils.deepClone(command);
    clonedCommand.receivedAtPerf = performance.now();
    if (order > 0) this.#lastOrderedCommand = clonedCommand;
    const identity = playbackIdentity(command);
    const sessionIdentity = mediaSessionIdentity(command);
    const mediaSessionChanged = sessionIdentity !== this.#appliedMediaSession;
    if (command.action === "sync" && identity === this.#pendingPlayback && !command.forceRefreshEffects) {
      if (order > 0) {
        this.#recordWorldVolume(command.volume, command.volumeMultiplier);
        if (this.#desiredVolume !== null) this.#handle?.setVolume?.(this.#desiredVolume);
      }
      this.#deferredAcousticCheck = true;
      return { ok: true, ignored: true, reason: "playback in progress" };
    }
    const playbackMutating = commandMayMutatePlayback(command, {
      identityChanged: identity !== this.#appliedPlaybackIdentity,
      activePath: this.#path,
      hasActiveHandle: Boolean(this.#handle),
      isPlaying: Boolean(this.#handle?.playing)
    });
    const epoch = playbackMutating ? ++this.#commandEpoch : this.#commandEpoch;
    const { isCurrent } = makeCommandEpochContext(epoch, () => this.#commandEpoch);

    this.#lastSeq = Math.max(this.#lastSeq, seq || this.#lastSeq);
    this.#lastCommand = clonedCommand;
    if (playbackMutating) {
      this.#pendingPlayback = identity;
      this.#deferredAcousticCheck = false;
      this.#appliedPlaybackIdentity = null;
      this.#appliedMediaSession = null;
    }
    if (["stop", "pause", "eject", "open", "select", "cue"].includes(command.action)
      || (command.action === "sync" && command.status !== "playing")) this.#clearRecovery();
    if (playbackMutating || command.action === "sync") this.#lastPlaybackCommand = clonedCommand;
    this.#recordWorldVolume(command.volume, command.volumeMultiplier);
    this.#lastError = null;

    try {
      switch (command.action) {
        case "play":
          this.#triggerTransportClick(command.clickAction || "play", command);
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.play(command, { epoch, isCurrent });
          break;
        case "pause":
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.pause(command, { epoch, isCurrent });
          this.#triggerTransportClick(command.clickAction || "pause", command);
          break;
        case "stop":
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.stop(command, { epoch, isCurrent });
          this.#triggerTransportClick(command.clickAction || "stop", command);
          break;
        case "eject":
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.stop(command, { epoch, isCurrent });
          this.#path = null;
          this.#triggerTransportClick(command.clickAction || "eject", command);
          break;
        case "open":
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.stop(command, { epoch, isCurrent });
          this.#triggerTransportClick(command.clickAction || "open", command);
          break;
        case "closeLid":
        case "noop":
          this.#triggerTransportClick(command.clickAction || command.action || "click", command);
          break;
        case "seek":
          this.#triggerTransportClick(command.clickAction || "seek", command);
          Hooks.callAll(HOOKS.audioRuntimeChanged, this.getRuntimeState());
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.#performShuttle({ command, epoch, isCurrent, mode: "play" });
          break;
        case "cue":
          this.#triggerTransportClick(command.clickAction || "seek", command);
          Hooks.callAll(HOOKS.audioRuntimeChanged, this.getRuntimeState());
          if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
          await this.#performShuttle({ command, epoch, isCurrent, mode: "cue" });
          break;
        case "volume":
          await this.setVolume(command, { epoch, isCurrent });
          break;
        case "sync":
          await this.sync(command, { epoch, isCurrent, mediaSessionChanged });
          break;
        case "select":
          await this.stop({ ...command, fadeOutMs: 0 }, { epoch, isCurrent });
          this.#triggerTransportClick(command.clickAction || "select", command);
          break;
        default:
          logger.warn("Unknown audio command action.", command);
          return { ok: false, reason: `unknown command action: ${command.action}` };
      }

      if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
      if (playbackMutating) {
        this.#appliedPlaybackIdentity = identity;
        this.#appliedMediaSession = sessionIdentity;
        this.#pendingPlayback = null;
      }
      if (this.#deferredAcousticCheck && isCurrent()) {
        this.#deferredAcousticCheck = false;
        await this.#reconcileDeferredAcoustics(identity, isCurrent);
        if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
      }
      if (this.#stateTimer !== null && !this.#stateNeedsRecovery(getDeckState())) this.cancelStateRecovery();
      Hooks.callAll(HOOKS.audioRuntimeChanged, this.getRuntimeState());
      return { ok: true };
    } catch (error) {
      if (!isCurrent()) return { ok: true, ignored: true, reason: "superseded command" };
      if (error?.name === "AbortError") return { ok: true, ignored: true, reason: "aborted" };
      if (isAutoplayError(error)) {
        this.#blockAutoplay();
        Hooks.callAll(HOOKS.audioRuntimeChanged, this.getRuntimeState());
        return { ok: false, reason: "autoplay blocked" };
      }
      this.#clearRecovery();
      this.#lastError = error?.message ?? "audio command failed";
      logger.error("Audio command failed.", error);
      Hooks.callAll(HOOKS.audioRuntimeChanged, this.getRuntimeState());

      this.#notifyAudioError(this.#lastError);
      return { ok: false, reason: this.#lastError };
    } finally {
      if (playbackMutating && isCurrent()) {
        this.#pendingPlayback = null;
        this.#deferredAcousticCheck = false;
      }
    }
  }


  #triggerTransportClick(action = "click", command = {}) {
    if (command.clickSfx === false) return;
    void EffectsService.playTransportClick(action, { enabled: command.clickSfx }).catch((error) => {
      logger.log("Transport click SFX failed.", error);
    });
  }


  async play(command = {}, context = {}) {
    if (!command.path) throw new Error("audio command has no path");
    const isCurrent = context.isCurrent ?? (() => true);

    const offset = context.projectedOffset ?? projectPlaybackOffset(command);
    const playbackRate = Math.max(0.1, Number(command.playbackRate ?? 1) || 1);
    const fadeInMs = Math.max(0, Number(command.fadeInMs ?? 0) || 0);

    if (!isCurrent()) return { ok: true, ignored: true };

    if (!this.#handle || this.#path !== command.path) {
      const oldHandle = this.#handle;
      await this.#disposeHandle(oldHandle);
      if (!isCurrent()) return { ok: true, ignored: true };

      const nextHandle = this.#createNativeHandle(command.path);
      if (!isCurrent()) {
        await this.#disposeHandle(nextHandle);
        return { ok: true, ignored: true };
      }

      this.#handle = nextHandle;
      this.#path = command.path;
    }

    const activeHandle = this.#handle;
    const volume = this.#desiredVolume ?? this.#normalizeOutputVolume(command.volume ?? 0.8, command.volumeMultiplier ?? this.#worldVolumeMultiplier ?? 1);
    const playOptions = {
      offset,
      volume,
      playbackRate,
      loop: Boolean(command.loop),
      fadeInMs,
      nativeEffects: command.nativeEffects ?? null,
      isCurrent
    };

    const result = await activeHandle.play(playOptions);
    if (!isCurrent() || result?.ignored) return { ok: true, ignored: true };
    this.#appliedEffectsSignature = effectsSignature(command);
    this.#clearRecovery();
    const sharedCtx = getSharedAudioContext();
    if (command.nativeEffects?.enabled && activeHandle.effectsState?.enabled === false && sharedCtx && sharedCtx.state !== "running") {
      this.#scheduleDeferredDspUnlock({ playbackRate, nativeEffects: command.nativeEffects });
    }
    this.#lastError = null;

    return { ok: true };
  }

  async #performShuttle({ command = {}, epoch = 0, isCurrent = () => true, mode = "play" } = {}) {
    const now = getSharedNow();
    const anchorAt = playbackAnchor(command, now);
    const delayMs = Math.max(0, anchorAt - now);
    const targetOffset = Math.max(0, Number(command.offset ?? 0) || 0);
    const previewToOffset = Number.isFinite(Number(command.shuttleToOffset))
      ? Math.max(0, Number(command.shuttleToOffset))
      : targetOffset;
    const fromOffset = Number.isFinite(Number(command.shuttleFromOffset))
      ? Math.max(0, Number(command.shuttleFromOffset))
      : Math.max(0, Number(this.#handle?.currentTime ?? previewToOffset) || 0);

    let previewed = false;
    if (this.#handle?.shuttlePreview && delayMs > 0) {
      try {
        const result = await this.#handle.shuttlePreview({
          fromOffset,
          toOffset: previewToOffset,
          durationMs: delayMs,
          volume: this.#desiredVolume ?? this.#normalizeOutputVolume(command.volume ?? 0.8, command.volumeMultiplier ?? 1),
          playbackRate: command.playbackRate ?? 1,
          isCurrent
        });
        previewed = Boolean(result?.ok && result.previewed);
      } catch (error) {
        logger.log("Shuttle preview failed; falling back to delayed seek.", error);
      }
    }

    if (!isCurrent()) return { ok: true, ignored: true };
    if (!previewed && this.#handle) {
      try {
        if (this.#handle.playing) await this.pause({ fadeOutMs: 0 }, { epoch, isCurrent });
      } catch (_error) {
        // If pause fails, the delayed seek will still restart from target offset.
      }
      if (!isCurrent()) return { ok: true, ignored: true };
    }

    const remainingDelayMs = Math.max(0, anchorAt - getSharedNow());
    if (remainingDelayMs > 0) {
      await new Promise((resolve) => window.setTimeout(resolve, remainingDelayMs));
      if (!isCurrent()) return { ok: true, ignored: true };
    }

    if (mode === "cue") return this.cue(command, { epoch, isCurrent });
    return this.play({ ...command, action: "play", clickSfx: false }, { epoch, isCurrent });
  }

  async cue(command = {}, context = {}) {
    this.#clearRecovery();
    const isCurrent = context.isCurrent ?? (() => true);
    if (!this.#handle) return { ok: true, skipped: true, reason: "no matching active handle to cue" };
    if (!command.path || this.#path !== command.path) {
      await this.stop({ fadeOutMs: 0 }, context);
      return { ok: true, skipped: true, reason: "stopped mismatched handle before cue" };
    }

    const offset = Math.max(0, Number(command.offset ?? 0) || 0);
    const volume = this.#desiredVolume ?? this.#normalizeOutputVolume(command.volume ?? this.#handle.volume ?? 0.8, command.volumeMultiplier ?? this.#worldVolumeMultiplier ?? 1);
    await this.#handle.cue?.({ offset, volume, isCurrent });
    if (!isCurrent()) return { ok: true, ignored: true };
    return { ok: true };
  }

  async sync(command = {}, context = {}) {
    const isCurrent = context.isCurrent ?? (() => true);
    if (command.status !== "playing") {
      if (command.status === "paused" || command.action === "cue") await this.cue(command, context);
      else if (command.status === "stopped" || command.status === "idle" || command.action === "select") await this.stop({ ...command, fadeOutMs: 0 }, context);
      return { ok: true, skipped: true, status: command.status };
    }

    if (!command.path) throw new Error("sync command has no path");

    const playbackRate = Math.max(0.1, Number(command.playbackRate ?? 1) || 1);
    const now = getSharedNow();
    const remaining = playbackAnchor(command, now) - now;
    if (remaining > 0 && !this.#autoplayBlocked && !command.fromUserGesture) {
      await new Promise(resolve => window.setTimeout(resolve, remaining));
      if (!isCurrent()) return { ok: true, ignored: true };
    }
    const expectedOffset = projectPlaybackOffset(command);

    if (this.#autoplayBlocked || !this.#handle || this.#path !== command.path || !this.#handle.playing || context.mediaSessionChanged) {
      await this.play({ ...command, fadeInMs: 0 }, { ...context, projectedOffset: expectedOffset });
      return { ok: true, corrected: true, reason: context.mediaSessionChanged ? "playback session changed" : "not playing or path changed" };
    }

    if (!isCurrent()) return { ok: true, ignored: true };

    const actualOffset = Number(this.#handle.currentTime ?? 0) || 0;
    const drift = actualOffset - expectedOffset;

    if (Math.abs(drift) > 2.0) {
      await this.play({ ...command, fadeInMs: 0, clickSfx: false }, { ...context, projectedOffset: expectedOffset });
      logger.log("Audio drift hard-corrected.", { drift, expectedOffset, actualOffset });
      return { ok: true, corrected: true, mode: "hard", drift };
    }

    const targetEffectsSig = effectsSignature(command);
    const effectsChanged = Boolean(command.forceRefreshEffects)
      || (this.#appliedEffectsSignature !== null && targetEffectsSig !== this.#appliedEffectsSignature);
    if (effectsChanged) {
      const applied = await this.#applyEffectsRefresh({ command, playbackRate, targetEffectsSig, isCurrent });
      if (!applied) return { ok: true, ignored: true };
    }
    const targetVolume = this.#desiredVolume ?? this.#normalizeOutputVolume(command.volume ?? 0.8, command.volumeMultiplier ?? this.#worldVolumeMultiplier ?? 1);
    if (effectsChanged || this.#handle.volume === null || Math.abs(Number(this.#handle.volume) - targetVolume) > 0.001) {
      this.#handle.setVolume?.(targetVolume);
    }

    if (Math.abs(drift) > 0.75) {
      this.#handle.nudgeSync?.({ drift, playbackRate, durationMs: 2400 });
      logger.log("Audio drift soft-corrected.", { drift, expectedOffset, actualOffset });
      return { ok: true, corrected: true, mode: "soft", drift };
    }

    logger.log("Audio sync pulse accepted.", { drift, expectedOffset, actualOffset });
    return { ok: true, corrected: false, drift };
  }

  async pause(command = {}, context = {}) {
    this.#clearRecovery();
    const handle = this.#handle;
    if (!handle) return;
    await handle.pause({ fadeOutMs: Math.max(0, Number(command.fadeOutMs ?? 0) || 0), isCurrent: context.isCurrent });
  }

  async stop(command = {}, context = {}) {
    this.#clearRecovery();
    const handle = this.#handle;
    if (!handle) return;
    await handle.stop({ fadeOutMs: Math.max(0, Number(command.fadeOutMs ?? 0) || 0), isCurrent: context.isCurrent });
    if (context.isCurrent?.() ?? true) this.#appliedEffectsSignature = null;
  }

  async setVolume(command = {}, context = {}) {
    if (command.volume !== undefined && (context.isCurrent?.() ?? true)) {
      this.#recordWorldVolume(command.volume, command.volumeMultiplier);
    }
    if (!this.#handle) return { ok: true, skipped: true, reason: "no active audio handle" };
    const isCurrent = context.isCurrent ?? (() => true);
    if (!isCurrent()) return { ok: true, ignored: true };
    const volume = this.#desiredVolume ?? this.#normalizeOutputVolume(command.volume ?? this.#handle.volume ?? 0.8, command.volumeMultiplier ?? this.#worldVolumeMultiplier ?? 1);
    this.#handle.setVolume?.(volume);
    return { ok: true, volume };
  }

  previewVolume(volume = 0.8) {
    if (!this.#handle) return { ok: true, skipped: true, reason: "no active audio handle" };
    const normalized = this.#normalizeOutputVolume(volume, this.#worldVolumeMultiplier ?? this.#lastPlaybackCommand?.volumeMultiplier ?? 1);
    this.#handle.setVolume?.(normalized);
    return { ok: true, volume: normalized };
  }

  refreshPersonalVolume() {
    if (!this.#handle && this.#worldVolume === null && !this.#lastCommand && !this.#lastPlaybackCommand) return { ok: true, skipped: true };
    const deckVolume = this.#worldVolume ?? this.#lastCommand?.volume ?? this.#lastPlaybackCommand?.volume ?? 0.8;
    const multiplier = this.#worldVolumeMultiplier ?? this.#lastPlaybackCommand?.volumeMultiplier ?? this.#lastCommand?.volumeMultiplier ?? 1;
    const volume = this.#normalizeOutputVolume(deckVolume, multiplier);
    this.#desiredVolume = volume;
    if (!this.#handle) return { ok: true, skipped: true, volume };
    this.#handle.setVolume?.(volume);
    Hooks.callAll(HOOKS.audioRuntimeChanged, this.getRuntimeState());
    return { ok: true, volume };
  }

  #normalizeOutputVolume(volume, multiplier = 1) {
    let personalVolume = 1;
    let muted = false;
    try {
      personalVolume = Number(game.settings.get(MODULE_ID, SETTINGS.personalVolume) ?? 1);
      muted = Boolean(game.settings.get(MODULE_ID, SETTINGS.personalMute));
    } catch (_error) {}
    return muted ? 0 : normalizeVolume(volume, Number(multiplier ?? 1) * (Number.isFinite(personalVolume) ? personalVolume : 1));
  }

  #notifyAudioError(message) {
    const key = String(message || "audio command failed");
    const now = Date.now();
    if (this.#lastErrorNotice.key === key && now - this.#lastErrorNotice.at < 8000) return;
    this.#lastErrorNotice = { key, at: now };
    ui.notifications?.warn?.(`${MODULE_TITLE}: звук не запустился (${key}).`);
  }

  async unload() {
    this.cancelStateRecovery();
    this.#appliedPlaybackIdentity = this.#pendingPlayback = null;
    this.#deferredAcousticCheck = false;
    this.#appliedMediaSession = null;
    this.#appliedEffectsSignature = null;
    this.#worldVolume = null;
    this.#worldVolumeMultiplier = 1;
    this.#lastOrderedCommand = null;
    this.#lastSeq = 0;
    this.#lastCommand = null;
    this.#lastPlaybackCommand = null;
    this.#desiredVolume = null;
    this.#lastError = null;
    this.#clearRecovery();
    this.#commandEpoch += 1;
    await this.#disposeHandle(this.#handle);
    this.#path = null;
    await NativeAudioHandle.closeSharedContext?.();
  }

  async #disposeHandle(handle = this.#handle) {
    if (!handle) return;
    try {
      await handle.stop?.({ fadeOutMs: 0 });
      handle.destroy?.();
    } catch (error) {
      logger.warn("Audio handle disposal failed.", error);
    } finally {
      if (this.#handle === handle) {
        this.#handle = null;
        this.#appliedEffectsSignature = null;
        this.#path = null;
      }
    }
  }

  #createNativeHandle(path) {
    const handle = new NativeAudioHandle(path, {
      onEnded: event => this.#handleEnded(handle, event),
      onDurationKnown: event => {
        PreloadService.recordDuration(event.path, event.duration);
        Hooks.callAll(HOOKS.trackDurationKnown, event);
      }
    });
    return handle;
  }

  #handleEnded(handle, event = {}) {
    if (!handle || this.#handle !== handle) return;
    const command = this.#lastPlaybackCommand ?? {};
    if (command.status !== "playing") return;

    Hooks.callAll(HOOKS.audioTrackEnded, {
      seq: Number(command.seq ?? this.#lastSeq ?? 0),
      playbackSeq: Number(command.playbackSeq ?? command.seq ?? this.#lastSeq ?? 0),
      authorityEpoch: Number(command.authorityEpoch ?? 0),
      commandId: command.commandId ?? null,
      cassetteId: command.cassetteId ?? null,
      trackId: command.trackId ?? null,
      path: command.path ?? this.#path ?? event.path ?? null,
      currentTime: event.currentTime ?? handle.currentTime ?? 0,
      duration: event.duration ?? handle.duration ?? null,
      endedAt: getSharedNow()
    });
  }
}

export const AudioEngine = new CassetteAudioEngine();
