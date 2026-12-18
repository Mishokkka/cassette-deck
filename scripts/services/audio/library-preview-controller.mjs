import { MODULE_ID, SETTINGS } from "../../core/constants.mjs";
import { logger } from "../../core/logger.mjs";
import { isSafeAudioPath } from "../../models/validators.mjs";
import { EffectsService } from "../effects-service.mjs";
import { normalizeVolume } from "./command-generation.mjs";
import { NativeAudioHandle } from "./native-audio-handle.mjs";

function readPersonalGain() {
  let personalVolume = 1;
  let muted = false;
  try {
    personalVolume = Number(game.settings.get(MODULE_ID, SETTINGS.personalVolume) ?? 1);
    muted = Boolean(game.settings.get(MODULE_ID, SETTINGS.personalMute));
  } catch (_error) {}
  return muted ? 0 : (Number.isFinite(personalVolume) ? personalVolume : 1);
}

export class LibraryPreviewController {
  #handle = null;
  #active = null;
  #generation = 0;
  #volumeMultiplier = 1;
  #starting = false;
  #latestEffects = null;
  #effectsVersion = 0;
  #onStateChange;
  #createHandle;

  constructor({ onStateChange = null, createHandle = null } = {}) {
    this.#onStateChange = typeof onStateChange === "function" ? onStateChange : null;
    this.#createHandle = typeof createHandle === "function"
      ? createHandle
      : (path, options) => new NativeAudioHandle(path, options);
  }

  getState() {
    return this.#active ? { ...this.#active, playing: Boolean(this.#handle?.playing) } : null;
  }

  isPreviewingTrack(cassetteId, trackId) {
    return Boolean(this.#active && this.#active.cassetteId === cassetteId && this.#active.trackId === trackId);
  }

  async toggleTrack({ cassetteId = null, trackId = null, path = "", effects = {} } = {}) {
    const cleanPath = String(path || "").trim();
    if (this.#active && this.#active.cassetteId === cassetteId && this.#active.trackId === trackId && this.#active.path === cleanPath) {
      this.stop();
      return { ok: true, stopped: true };
    }
    if (!cleanPath || !isSafeAudioPath(cleanPath, { allowRemote: false })) {
      this.stop();
      globalThis.ui?.notifications?.warn?.("Cassette Deck: предпрослушка недоступна — путь пуст или небезопасен.");
      return { ok: false, reason: "unsafe audio path" };
    }

    this.stop();
    const generation = this.#generation;
    const isCurrent = () => generation === this.#generation;
    const options = EffectsService.getPlaybackOptions(effects ?? {}, { forceEffectsEnabled: true });
    this.#volumeMultiplier = options.volumeMultiplier;
    const volume = normalizeVolume(0.8, this.#volumeMultiplier * readPersonalGain());

    const handle = this.#createHandle(cleanPath, {
      onEnded: () => {
        if (isCurrent()) this.stop();
      },
      onDurationKnown: null
    });
    this.#handle = handle;
    this.#active = { cassetteId, trackId, path: cleanPath };
    this.#latestEffects = effects ?? {};
    const startEffectsVersion = ++this.#effectsVersion;
    this.#starting = true;
    this.#onStateChange?.(this.getState());

    try {
      let result;
      try {
        result = await handle.play({
          offset: 0,
          volume,
          playbackRate: options.playbackRate,
          loop: false,
          fadeInMs: 0,
          nativeEffects: options.nativeEffects,
          isCurrent
        });
      } finally {
        if (isCurrent()) this.#starting = false;
      }
      if (!isCurrent() || result?.ignored) {
        if (this.#handle === handle) this.stop();
        return { ok: true, ignored: true };
      }
      if (this.#effectsVersion !== startEffectsVersion && this.#latestEffects) {
        await this.updateEffects(this.#latestEffects);
        if (!isCurrent()) return { ok: true, ignored: true };
      } else {
        this.refreshPersonalVolume();
      }
      return { ok: true, playing: true };
    } catch (error) {
      if (isCurrent()) {
        this.stop();
        logger.warn("Library preview failed.", error);
        globalThis.ui?.notifications?.warn?.(`Cassette Deck: предпрослушка не запустилась (${error?.message ?? "ошибка"}).`);
      }
      return { ok: false, reason: error?.message ?? "preview failed" };
    }
  }

  async updateEffects(effects = {}) {
    const handle = this.#handle;
    const generation = this.#generation;
    if (!handle || !this.#active) return { ok: true, skipped: true };
    this.#latestEffects = effects ?? {};
    const version = ++this.#effectsVersion;
    const options = EffectsService.getPlaybackOptions(this.#latestEffects, { forceEffectsEnabled: true });
    this.#volumeMultiplier = options.volumeMultiplier;
    if (this.#starting) {
      return { ok: true, deferred: true, preset: options.preset, playbackRate: options.playbackRate };
    }
    try {
      await handle.refreshEffects?.({
        playbackRate: options.playbackRate,
        nativeEffects: options.nativeEffects
      });
    } catch (error) {
      if (generation === this.#generation) logger.warn("Library preview effect refresh failed.", error);
      return { ok: false, reason: error?.message ?? "refresh failed" };
    }
    if (generation !== this.#generation || this.#handle !== handle || version !== this.#effectsVersion) {
      return { ok: true, ignored: true };
    }
    const volume = normalizeVolume(0.8, this.#volumeMultiplier * readPersonalGain());
    handle.setVolume?.(volume);
    return { ok: true, preset: options.preset, playbackRate: options.playbackRate, volume };
  }

  refreshPersonalVolume() {
    if (!this.#handle || !this.#active) return { ok: true, skipped: true };
    const volume = normalizeVolume(0.8, this.#volumeMultiplier * readPersonalGain());
    this.#handle.setVolume?.(volume);
    return { ok: true, volume };
  }

  stopIfTrackOrPathChanged({ cassetteId = null, trackId = null, path = null } = {}) {
    if (!this.#active) return false;
    if (cassetteId !== null && this.#active.cassetteId !== cassetteId) {
      this.stop();
      return true;
    }
    if (trackId !== null && this.#active.trackId === trackId && path !== null && this.#active.path !== String(path).trim()) {
      this.stop();
      return true;
    }
    return false;
  }

  stop() {
    this.#generation += 1;
    const handle = this.#handle;
    this.#handle = null;
    this.#active = null;
    this.#volumeMultiplier = 1;
    this.#starting = false;
    this.#latestEffects = null;
    if (handle) {
      try {
        handle.destroy?.();
      } catch (error) {
        logger.log("Library preview handle cleanup failed.", error);
      }
    }
    this.#onStateChange?.(null);
  }
}
