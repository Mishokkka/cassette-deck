import { getSharedAudioContext, resumeSharedAudioContextSync, closeSharedAudioContext } from "./shared-audio-context.mjs";
import { logger } from "../../core/logger.mjs";
import { clampNumber, resolveFoundryAudioPath } from "../../core/utils.mjs";
import { createShuttleAudio, normalizeShuttleSourceVolume, playHtmlShuttleScan, releaseShuttleAudio, resolveShuttlePreviewVolume } from "./shuttle-preview.mjs";

export class NativeAudioHandle {
  kind = "native";
  #dryGain = null;
  #wetGain = null;
  #cancelFade = null;
  #cancelPendingSeek = null;
  #cancelShuttleScan = null;
  #durationHandler;
  #attachmentAttempted = false;
  #effectsGeneration = 0;
  #outputMuted = true;

  get outputState() {
    if (!this.#sourceNode) return "direct";
    return this.effectsState.enabled ? "attached-dsp" : "attached-dry";
  }

  static closeSharedContext() {
    return closeSharedAudioContext();
  }

  constructor(path, { onEnded = null, onDurationKnown = null } = {}) {
    this.path = path;
    this.src = resolveFoundryAudioPath(path);
    this.#onEnded = typeof onEnded === "function" ? onEnded : null;
    this.#endedHandler = () => this.#emitEnded();
    this.#durationHandler = () => {
      const duration = this.duration;
      if (duration > 0 && Number.isFinite(duration)) onDurationKnown?.({ path: this.path, duration });
    };
    this.#createElement();
    this.volume = 0.8;
    this.effectsState = { enabled: false, preset: "clean" };

    this.#sourceNode = null;
    this.#highpassNode = null;
    this.#lowpassNode = null;
    this.#dropoutGain = null;
    this.#saturationNode = null;
    this.#compressorNode = null;
    this.#masterGain = null;
    this.#noiseHighpassNode = null;
    this.#noiseLowpassNode = null;
    this.#noiseGain = null;
    this.#noiseSource = null;
    this.#noiseBuffer = null;
    this.#toneTimer = null;
    this.#dropoutTimer = null;
    this.#syncNudgeTimer = null;
    this.#basePlaybackRate = 1;
    this.#syncRateMultiplier = 1;
    this.#random = Math.random;
    this.#graphReady = false;
    this.#playToken = 0;
    this.#destroyed = false;
    this.#shuttleAudio = null;
  }

  #sourceNode;
  #highpassNode;
  #lowpassNode;
  #dropoutGain;
  #saturationNode;
  #compressorNode;
  #masterGain;
  #noiseHighpassNode;
  #noiseLowpassNode;
  #noiseGain;
  #noiseSource;
  #noiseBuffer;
  #delayNode;
  #warmthNode;
  #humGain;
  #oscillators = [];
  #noiseSeed;
  #activeProfile;
  #toneTimer;
  #dropoutTimer;
  #syncNudgeTimer;
  #basePlaybackRate;
  #syncRateMultiplier;
  #random;
  #graphReady;
  #playToken;
  #destroyed;
  #shuttleAudio;
  #onEnded;
  #endedHandler;

  #createElement() {
    this.audio = new Audio(this.src);
    this.audio.preload = "auto";
    this.audio.addEventListener("ended", this.#endedHandler);
    this.audio.addEventListener("loadedmetadata", this.#durationHandler);
    this.audio.addEventListener("durationchange", this.#durationHandler);
    this.#attachmentAttempted = false;
  }

  #releaseElement() {
    this.#cancelPendingSeek?.();
    this.audio.pause();
    this.audio.removeEventListener("ended", this.#endedHandler);
    this.audio.removeEventListener("loadedmetadata", this.#durationHandler);
    this.audio.removeEventListener("durationchange", this.#durationHandler);
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  get playing() {
    if (this.#sourceNode?.context.state === "closed") return false;
    return !this.audio.paused && !this.audio.ended;
  }

  get currentTime() {
    return Number(this.audio.currentTime ?? 0) || 0;
  }

  get duration() {
    const duration = Number(this.audio.duration ?? 0);
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  }

  #stopShuttleAudio() {
    this.#cancelShuttleScan?.();
    this.#cancelShuttleScan = null;
    try { this.#shuttleAudio?.pause?.(); } catch (_error) {}
  }

  async play({ offset = 0, volume = 0.8, playbackRate = 1, loop = false, fadeInMs = 0, nativeEffects = null, isCurrent = () => true } = {}) {
    if (!isCurrent() || this.#destroyed) return { ok: true, ignored: true };
    this.#stopShuttleAudio();
    this.#cancelFade?.();
    this.#cancelPendingSeek?.();
    const playToken = ++this.#playToken;
    const owns = () => isCurrent() && !this.#destroyed && playToken === this.#playToken;
    if (this.#sourceNode?.context.state === "closed") {
      this.#stopDynamicEffects({ keepGraph: false });
      this.#releaseElement();
      this.#createElement();
    }
    this.audio.pause();
    this.volume = clampNumber(volume, 0, 1, 0.8);
    this.#outputMuted = true;
    this.#setOutputGain(0);
    this.audio.loop = loop;
    this.#basePlaybackRate = playbackRate;
    window.clearTimeout(this.#syncNudgeTimer);
    this.#syncRateMultiplier = 1;
    this.#applyPlaybackRate();

    const targetOffset = Math.max(0, Number(offset) || 0);
    const offsetApplied = this.#trySetCurrentTime(targetOffset);
    if (!offsetApplied && targetOffset > 0) {
      this.#setCurrentTimeWhenMetadataReady(targetOffset, playToken, isCurrent);
    }

    if (!isCurrent() || this.#destroyed || playToken !== this.#playToken) return { ok: true, ignored: true };

    const context = this.#sourceNode?.context ?? (nativeEffects?.enabled ? getSharedAudioContext() : null);
    const resume = context && context.state !== "running" ? resumeSharedAudioContextSync() : null;
    resume?.catch(() => {});
    try {
      this.#configureNativeEffects(nativeEffects, playbackRate);
      const effectsGeneration = this.#effectsGeneration;
      const playback = this.audio.play();
      await playback;
      if (!owns()) {
        if (playToken === this.#playToken && !this.#destroyed) this.audio.pause();
        return { ok: true, ignored: true };
      }
      if (this.#sourceNode && resume && this.#sourceNode.context.state !== "running") {
        await waitWithTimeout(resume, 150).catch(() => {});
        if (!owns()) {
          if (playToken === this.#playToken && !this.#destroyed) this.audio.pause();
          return { ok: true, ignored: true };
        }
        if (this.#sourceNode.context.state !== "running") {
          this.audio.pause();
          throw Object.assign(new Error("AudioContext is suspended; user gesture required."), { name: "NotAllowedError" });
        }
      }
      if (effectsGeneration === this.#effectsGeneration && !this.#sourceNode && nativeEffects?.enabled && resume) {
        void resume.then(() => {
          if (owns() && this.playing && effectsGeneration === this.#effectsGeneration && getSharedAudioContext()?.state === "running") {
            return this.refreshEffects({ nativeEffects, playbackRate });
          }
        }).catch(error => logger.log("Deferred DSP unavailable.", error));
      }
      if (effectsGeneration === this.#effectsGeneration) this.#startDynamicEffects(nativeEffects);
      this.#outputMuted = false;
      if (fadeInMs > 0) await this.#fadeElementVolume(this.volume, fadeInMs, { isCurrent: owns });
      else this.#setOutputGain(this.volume);
      return owns() ? { ok: true } : { ok: true, ignored: true };
    } catch (error) {
      if (!owns()) return { ok: true, ignored: true };
      this.#outputMuted = true;
      this.#setOutputGain(0);
      this.#stopDynamicEffects({ keepGraph: true });
      throw error;
    }
  }

  setVolume(volume = 0.8) {
    this.#cancelFade?.();
    this.volume = clampNumber(volume, 0, 1, 0);
    if (!this.#outputMuted) this.#setOutputGain(this.volume);
    if (this.#shuttleAudio) {
      try {
        this.#shuttleAudio.volume = resolveShuttlePreviewVolume(this.volume);
        if (this.volume <= 0) this.#stopShuttleAudio();
      } catch (_error) {}
    }
  }

  #setOutputGain(value, { rampMs = 0 } = {}) {
    const target = clampNumber(value, 0, 1, 0);
    if (!this.#sourceNode) {
      this.audio.volume = target;
      return;
    }
    this.audio.volume = 1;
    const gain = this.#masterGain.gain;
    const now = this.#sourceNode.context.currentTime;
    const current = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(current, now);
    if (rampMs > 0) gain.linearRampToValueAtTime(target, now + rampMs / 1000);
    else gain.setValueAtTime(target, now);
  }

  pause(options = {}) {
    return this.#halt(options, false);
  }

  stop(options = {}) {
    return this.#halt(options, true);
  }

  async #halt({ fadeOutMs = 0, isCurrent = () => true }, reset) {
    this.#stopShuttleAudio();
    this.#cancelFade?.();
    this.#cancelPendingSeek?.();
    this.#outputMuted = true;
    const token = ++this.#playToken;
    const owns = () => isCurrent() && !this.#destroyed && token === this.#playToken;
    if (fadeOutMs > 0 && this.playing) await this.#fadeElementVolume(0, fadeOutMs, { isCurrent: owns });
    if (!owns()) return;
    this.audio.pause();
    this.#stopDynamicEffects({ keepGraph: true });
    this.#setOutputGain(0);
    if (reset) this.#trySetCurrentTime(0);
  }

  async shuttlePreview({ fromOffset = this.currentTime, toOffset = this.currentTime, durationMs = 500, volume = this.volume, playbackRate = this.#basePlaybackRate, isCurrent = () => true } = {}) {
    this.#stopShuttleAudio();
    this.#cancelFade?.();
    this.#cancelPendingSeek?.();
    const playToken = ++this.#playToken;
    const previewMs = Math.max(80, Number(durationMs) || 500);
    const start = Math.max(0, Number(fromOffset) || 0);
    const target = Math.max(0, Number(toOffset) || 0);
    const distance = Math.abs(target - start);

    if (!isCurrent() || this.#destroyed) return { ok: true, ignored: true };
    if (distance < 0.05) {
      if (Number.isFinite(target)) this.#trySetCurrentTime(target);
      return { ok: true, skipped: true, reason: "no shuttle distance" };
    }

    await this.#ensureMetadata();
    if (!isCurrent() || this.#destroyed || playToken !== this.#playToken) return { ok: true, ignored: true };

    const normalRate = Math.max(0.1, Number(playbackRate ?? this.#basePlaybackRate ?? 1) || 1);
    const normalizedVolume = normalizeShuttleSourceVolume(volume, this.volume);

    this.volume = normalizedVolume;
    this.audio.pause();
    (window.clearTimeout ?? clearTimeout)(this.#syncNudgeTimer);
    this.#syncNudgeTimer = null;
    this.#syncRateMultiplier = 1;
    this.audio.playbackRate = normalRate;
    this.#outputMuted = true;
    this.#setOutputGain(0);

    const previewed = await this.#playAudibleShuttlePreview({
      start,
      target,
      previewMs,
      volume: normalizedVolume,
      isCurrent,
      playToken
    });

    if (!isCurrent() || this.#destroyed || playToken !== this.#playToken) return { ok: true, ignored: true };

    this.audio.pause();
    this.audio.playbackRate = normalRate;
    this.#trySetCurrentTime(target);
    this.#setOutputGain(0);
    return { ok: true, previewed, mode: previewed ? "audible-scan" : "silent-delay", fromOffset: start, toOffset: target };
  }

  async #playAudibleShuttlePreview({ start = 0, target = 0, previewMs = 500, volume = this.volume, isCurrent = () => true, playToken = this.#playToken } = {}) {
    this.#shuttleAudio ??= createShuttleAudio(this.src);
    return playHtmlShuttleScan({
      audio: this.#shuttleAudio,
      start,
      target,
      previewMs,
      volume,
      isCurrent: () => isCurrent() && !this.#destroyed && playToken === this.#playToken,
      onCancelRegister: (abortFn, previousFn = null) => {
        if (abortFn) this.#cancelShuttleScan = abortFn;
        else if (!previousFn || this.#cancelShuttleScan === previousFn) this.#cancelShuttleScan = null;
      }
    });
  }

  async cue({ offset = 0, volume = this.volume, isCurrent = () => true } = {}) {
    this.#stopShuttleAudio();
    this.#cancelFade?.();
    this.#cancelPendingSeek?.();
    this.#outputMuted = true;
    const playToken = ++this.#playToken;
    this.volume = Math.min(1, Math.max(0, Number(volume) || 0));
    this.#stopDynamicEffects({ keepGraph: true });
    this.#setOutputGain(0);
    await this.#ensureMetadata();
    if (!isCurrent() || this.#destroyed || playToken !== this.#playToken) return { ok: true, ignored: true };
    try {
      this.audio.currentTime = Math.max(0, Number(offset) || 0);
    } catch (error) {
      logger.warn("Could not cue native audio offset.", error);
    }
    this.audio.pause();
    this.#stopDynamicEffects({ keepGraph: true });
    return { ok: true };
  }

  async refreshEffects({ playbackRate = this.#basePlaybackRate, nativeEffects = null } = {}) {
    if (!this.playing || this.#destroyed) return;
    const generation = ++this.#effectsGeneration;
    const playToken = this.#playToken;
    let resume = null;
    if (nativeEffects?.enabled && !this.#sourceNode) {
      const context = getSharedAudioContext();
      if (context && context.state !== "running") {
        resume = resumeSharedAudioContextSync();
        resume.catch(() => {});
        await waitWithTimeout(resume, 80).catch(() => {});
        if (!this.playing || this.#destroyed || generation !== this.#effectsGeneration || playToken !== this.#playToken) return;
      }
    }
    this.#basePlaybackRate = playbackRate;
    this.#configureNativeEffects(nativeEffects, playbackRate);
    const configuredGeneration = this.#effectsGeneration;
    if (!this.playing || this.#destroyed || playToken !== this.#playToken) return;
    if (!this.#sourceNode && nativeEffects?.enabled && resume) {
      void resume.then(() => {
        if (this.playing && !this.#destroyed && playToken === this.#playToken && configuredGeneration === this.#effectsGeneration && getSharedAudioContext()?.state === "running") {
          return this.refreshEffects({ nativeEffects, playbackRate });
        }
      }).catch(error => logger.log("Deferred DSP unavailable.", error));
    }
    this.#startDynamicEffects(nativeEffects);
  }

  nudgeSync({ drift = 0, playbackRate = this.#basePlaybackRate, durationMs = 2400 } = {}) {
    if (!this.playing) return;
    if (this.#syncNudgeTimer) window.clearTimeout(this.#syncNudgeTimer);

    const direction = Number(drift) > 0 ? -1 : 1;
    const correction = Math.min(0.035, Math.max(0.008, Math.abs(Number(drift) || 0) * 0.012));
    this.#basePlaybackRate = Math.max(0.1, Number(playbackRate || this.#basePlaybackRate || 1));
    this.#syncRateMultiplier = 1 + direction * correction;
    this.#applyPlaybackRate();

    this.#syncNudgeTimer = window.setTimeout(() => {
      this.#syncRateMultiplier = 1;
      this.#applyPlaybackRate();
      this.#syncNudgeTimer = null;
    }, Math.max(300, Number(durationMs) || 2400));
  }

  destroy() {
    this.#destroyed = true;
    this.#outputMuted = true;
    this.#stopShuttleAudio();
    this.#cancelFade?.();
    this.#cancelPendingSeek?.();
    this.#playToken += 1;
    this.#stopDynamicEffects({ keepGraph: false });
    releaseShuttleAudio(this.#shuttleAudio);
    this.#shuttleAudio = null;
    this.#releaseElement();
  }

  #emitEnded() {
    if (this.#destroyed || this.audio.loop) return;
    this.#outputMuted = true;
    this.#setOutputGain(0);
    this.#stopDynamicEffects({ keepGraph: true });
    this.#onEnded?.({
      path: this.path,
      currentTime: this.currentTime,
      duration: this.duration
    });
  }


  #trySetCurrentTime(offset = 0) {
    try {
      this.audio.currentTime = Math.max(0, Number(offset) || 0);
      return true;
    } catch (error) {
      logger.log("Could not set native audio offset immediately.", error);
      return false;
    }
  }

  #setCurrentTimeWhenMetadataReady(offset = 0, playToken = this.#playToken, isCurrent = () => true) {
    this.#cancelPendingSeek?.();
    const audio = this.audio;
    const target = Math.max(0, Number(offset) || 0);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      audio.removeEventListener("loadedmetadata", apply);
      audio.removeEventListener("canplay", apply);
      audio.removeEventListener("error", onError);
      if (this.#cancelPendingSeek === cleanup) this.#cancelPendingSeek = null;
    };
    const apply = () => {
      cleanup();
      if (!isCurrent() || this.#destroyed || playToken !== this.#playToken) return;
      this.#trySetCurrentTime(target);
    };
    const onError = () => cleanup();
    this.#cancelPendingSeek = cleanup;
    audio.addEventListener("loadedmetadata", apply, { once: true });
    audio.addEventListener("canplay", apply, { once: true });
    audio.addEventListener("error", onError, { once: true });
    try {
      audio.load();
    } catch (_error) {
      // play() will also trigger loading; this is only a best-effort offset hook.
    }
  }

  async #ensureMetadata() {
    if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) return;
    await new Promise((resolve) => {
      let settled = false;
      let timeout = null;
      const done = () => {
        if (settled) return;
        settled = true;
        this.audio.removeEventListener("loadedmetadata", done);
        this.audio.removeEventListener("canplay", done);
        this.audio.removeEventListener("error", done);
        if (timeout !== null) window.clearTimeout(timeout);
        timeout = null;
        resolve();
      };
      this.audio.addEventListener("loadedmetadata", done, { once: true });
      this.audio.addEventListener("canplay", done, { once: true });
      this.audio.addEventListener("error", done, { once: true });
      this.audio.load();
      timeout = window.setTimeout(done, 2500);
    });
  }

  #configureNativeEffects(profile = null, playbackRate = 1) {
    this.#effectsGeneration++;
    const enabled = Boolean(profile?.enabled && profile.preset !== "clean");
    this.#basePlaybackRate = playbackRate;
    this.#applyPlaybackRate();
    if (enabled && this.#activeProfile === JSON.stringify(profile)) return;
    this.#stopDynamicEffects({ keepGraph: true });

    if (!enabled) {
      if (this.#sourceNode) {
        const context = this.#sourceNode.context;
        const now = context.currentTime;
        this.#dryGain?.gain?.cancelScheduledValues?.(now);
        this.#dryGain?.gain?.setValueAtTime?.(1, now);
        this.#wetGain?.gain?.cancelScheduledValues?.(now);
        this.#wetGain?.gain?.setValueAtTime?.(0, now);
        for (const [param, value] of [[this.#lowpassNode?.frequency, 22050], [this.#highpassNode?.frequency, 10],
          [this.#dropoutGain?.gain, 1], [this.#noiseGain?.gain, 0]]) {
          param?.cancelScheduledValues(now);
          param?.setValueAtTime(value, now);
        }
        if (this.#saturationNode) this.#saturationNode.curve = null;
        configureCompressor(this.#compressorNode, 0);
      }
      this.#basePlaybackRate = playbackRate;
      this.#applyPlaybackRate();
      this.effectsState = { enabled: false, preset: profile?.preset ?? "clean" };
      return;
    }

    const context = this.#sourceNode?.context ?? getSharedAudioContext();
    if (!context || (!this.#sourceNode && context.state !== "running")) {
      this.effectsState = { enabled: false, preset: profile?.preset ?? "unknown", reason: "Web Audio unavailable or suspended" };
      return;
    }

    if (!this.#graphReady && !this.#createAudioGraph(context)) {
      this.effectsState = { enabled: false, preset: profile?.preset ?? "unknown", reason: "Web Audio graph unavailable" };
      return;
    }

    const now = context.currentTime;
    const lowpass = Number(profile.lowpass ?? 0);
    const highpass = Number(profile.highpass ?? 0);
    const noise = clampNumber(profile.noise, 0, 0.32, 0);
    const saturation = clampNumber(profile.saturation, 0, 2, 0);
    const compression = clampNumber(profile.compression, 0, 2, 0);
    this.#setPreservesPitch(false);
    const seed = profile.seed ?? this.path;
    if (this.#noiseSeed !== seed) this.#noiseBuffer = null;
    this.#noiseSeed = seed;
    this.#random = createSeededRandom(seed);

    const immediate = this.#outputMuted;
    setAudioParam(this.#lowpassNode.frequency, lowpass > 0 ? lowpass : 22050, now, 0.08, immediate);
    setAudioParam(this.#highpassNode.frequency, highpass > 0 ? highpass : 10, now, 0.08, immediate);
    setAudioParam(this.#dropoutGain.gain, 1, now, 0.02, immediate);
    setAudioParam(this.#noiseGain.gain, noise, now, 0.18, immediate);

    if (this.#saturationNode) this.#saturationNode.curve = saturation > 0 ? createSaturationCurve(saturation) : null;
    configureCompressor(this.#compressorNode, compression, { immediate });
    configureNoiseTone(this.#noiseHighpassNode, this.#noiseLowpassNode, { highpass, lowpass }, now, { immediate });

    this.#basePlaybackRate = playbackRate;
    this.#applyPlaybackRate();

    this.#dryGain?.gain?.cancelScheduledValues?.(now);
    this.#dryGain?.gain?.setValueAtTime?.(0, now);
    this.#wetGain?.gain?.cancelScheduledValues?.(now);
    this.#wetGain?.gain?.setValueAtTime?.(1, now);

    this.effectsState = {
      enabled: true,
      preset: profile.preset,
      lowpass: lowpass || null,
      highpass: highpass || null,
      noise,
      hum: clampNumber(profile.hum, 0, 0.012, 0),
      saturation,
      compression,
      wowFlutter: clampNumber(profile.wowFlutter, 0, 1, 0),
      toneWobble: clampNumber(profile.toneWobble, 0, 1, 0),
      dropout: clampNumber(profile.dropout, 0, 1, 0),
      dropoutDepth: clampNumber(profile.dropoutDepth, 0, 0.995, 0),
      dropoutHoldMs: clampNumber(profile.dropoutHoldMs, 0, 900, 0)
    };
  }

  #createAudioGraph(context) {
    if (this.#attachmentAttempted) return this.#graphReady;
    try {
      const initialGain = this.audio.volume;
      this.#masterGain = context.createGain();
      this.#dryGain = context.createGain();
      this.#masterGain.gain.value = initialGain;
      this.#dryGain.connect(this.#masterGain).connect(context.destination);
      this.#attachmentAttempted = true;
      this.#sourceNode = context.createMediaElementSource(this.audio);
      this.#sourceNode.connect(this.#dryGain);
      this.#setOutputGain(initialGain);
      this.#wetGain = context.createGain();
      this.#wetGain.gain.value = 0;
      this.#wetGain.connect(this.#masterGain);
      const highpass = context.createBiquadFilter();
      const lowpass = context.createBiquadFilter();
      const dropoutGain = context.createGain();
      const saturation = context.createWaveShaper();
      const compressor = context.createDynamicsCompressor();
      const noiseHighpass = context.createBiquadFilter();
      const noiseLowpass = context.createBiquadFilter();
      const noiseGain = context.createGain();
      const delay = context.createDelay(0.05);
      delay.delayTime.value = 0.020;
      const warmth = context.createBiquadFilter();
      warmth.type = "peaking";
      warmth.frequency.value = 160;
      warmth.Q.value = 0.75;
      warmth.gain.value = 1.4;
      const humGain = context.createGain();
      humGain.gain.value = 0;
      humGain.connect(this.#masterGain);

      highpass.type = "highpass";
      lowpass.type = "lowpass";
      noiseHighpass.type = "highpass";
      noiseLowpass.type = "lowpass";
      dropoutGain.gain.value = 1;
      noiseGain.gain.value = 0;
      saturation.oversample = "2x";
      configureCompressor(compressor, 0);

      this.#sourceNode.connect(delay).connect(highpass).connect(warmth).connect(lowpass)
        .connect(saturation).connect(dropoutGain).connect(compressor).connect(this.#wetGain);
      noiseHighpass.connect(noiseLowpass).connect(noiseGain).connect(dropoutGain);

      this.#highpassNode = highpass;
      this.#delayNode = delay;
      this.#warmthNode = warmth;
      this.#humGain = humGain;
      this.#lowpassNode = lowpass;
      this.#dropoutGain = dropoutGain;
      this.#saturationNode = saturation;
      this.#compressorNode = compressor;
      this.#noiseHighpassNode = noiseHighpass;
      this.#noiseLowpassNode = noiseLowpass;
      this.#noiseGain = noiseGain;
      this.#graphReady = true;
      return true;
    } catch (error) {
      logger.warn("Native DSP unavailable; retaining dry output.", error);
      return false;
    }
  }

  #ensureNoiseSource(context) {
    if (this.#noiseSource) return;

    this.#noiseBuffer ??= createNoiseBuffer(context, createSeededRandom(`noise:${this.#noiseSeed}`));
    if (!this.#noiseBuffer) return;

    try {
      const source = context.createBufferSource();
      source.buffer = this.#noiseBuffer;
      source.loop = true;
      source.connect(this.#noiseHighpassNode ?? this.#noiseGain);
      source.start();
      this.#noiseSource = source;
    } catch (error) {
      logger.log("Noise source creation failed.", error);
    }
  }

  #setPreservesPitch(value) {
    for (const key of ["preservesPitch", "mozPreservesPitch", "webkitPreservesPitch"]) {
      if (key !== "preservesPitch" && !(key in this.audio)) continue;
      try { this.audio[key] = value; } catch {}
    }
  }

  #addOscillator(frequency, amplitude, destination) {
    const context = this.#sourceNode.context;
    const oscillator = context.createOscillator();
    const depth = context.createGain();
    oscillator.frequency.value = frequency;
    depth.gain.value = amplitude;
    oscillator.connect(depth).connect(destination);
    oscillator.start();
    this.#oscillators.push({ oscillator, depth });
  }

  #startDynamicEffects(profile) {
    if (!profile?.enabled || !this.effectsState.enabled) return;
    if (this.#activeProfile) {
      if (this.effectsState.noise > 0 && !this.#noiseSource && this.#sourceNode) {
        this.#ensureNoiseSource(this.#sourceNode.context);
      }
      return;
    }
    this.#activeProfile = JSON.stringify(profile);
    if (this.effectsState.noise > 0) this.#ensureNoiseSource(this.#sourceNode.context);

    const wow = clampNumber(profile.wowFlutter, 0, 1, 0);
    const toneWobble = clampNumber(profile.toneWobble, 0, 1, 0);
    const dropout = clampNumber(profile.dropout, 0, 1, 0);

    if (wow > 0) {
      let remaining = 0.015;
      for (const [frequency, deviation] of [[0.55, 0.003 + wow * 0.022], [6.8, 0.0012 + wow * 0.0048]]) {
        const depth = Math.min(remaining, deviation / (2 * Math.PI * frequency));
        this.#addOscillator(frequency, depth, this.#delayNode.delayTime);
        remaining -= depth;
      }
    }
    if (this.effectsState.hum > 0) {
      this.#addOscillator(50, 1, this.#humGain);
      this.#addOscillator(100, 0.28, this.#humGain);
      setAudioParam(this.#humGain.gain, this.effectsState.hum, this.#sourceNode.context.currentTime, 0.04, this.#outputMuted);
    }

    let recoveringUntil = 0;
    if (toneWobble > 0 && this.#lowpassNode) {
      this.#toneTimer = (window.setInterval ?? setInterval)(() => {
        if (!this.playing || !this.#lowpassNode) return;
        const context = this.#lowpassNode.context;
        const now = context.currentTime;
        if (now < recoveringUntil) return;
        const base = Number(profile.lowpass ?? 5000) || 5000;
        const swing = (this.#random() * 2 - 1) * toneWobble * 0.55;
        const target = Math.max(140, base * (1 + swing));
        this.#lowpassNode.frequency.setTargetAtTime(target, now, 0.35);
      }, 480 + Math.round(this.#random() * 520));
    }

    if (dropout > 0 && this.#dropoutGain) {
      const dropoutDepth = clampNumber(profile.dropoutDepth, 0, 0.995, 0.35);
      const dropoutHoldMs = clampNumber(profile.dropoutHoldMs, 0, 900, 80);

      this.#dropoutTimer = (window.setInterval ?? setInterval)(() => {
        if (!this.playing || !this.#dropoutGain) return;
        if (this.#random() > dropout) return;

        const context = this.#dropoutGain.context;
        const now = context.currentTime;
        const targetGain = Math.max(0.001, 1 - dropoutDepth * (0.72 + this.#random() * 0.28));
        const hold = (dropoutHoldMs * (0.45 + this.#random() * 0.95)) / 1000;
        const attack = Math.max(0.004, Math.min(0.035, hold * 0.16));
        const release = Math.max(0.018, Math.min(0.22, hold * 0.42));
        if (now < recoveringUntil) return;
        recoveringUntil = now + attack + hold + release;
        if (this.#lowpassNode) {
          const cutoff = this.#lowpassNode.frequency;
          const targetBase = Number(profile.lowpass ?? 0) > 0 ? Number(profile.lowpass) : 22050;
          if (targetBase > 140) {
            const currentFreq = Number(cutoff.value);
            const startFreq = Number.isFinite(currentFreq) && currentFreq > 0 ? currentFreq : targetBase;
            const dip = Math.max(140, targetBase * (0.25 + 0.75 * targetGain));
            if (dip < startFreq) {
              cutoff.cancelScheduledValues(now);
              cutoff.setValueAtTime(startFreq, now);
              cutoff.linearRampToValueAtTime(dip, now + attack);
              cutoff.setValueAtTime(dip, now + attack + hold);
              cutoff.linearRampToValueAtTime(targetBase, recoveringUntil);
            }
          }
        }

        this.#dropoutGain.gain.cancelScheduledValues(now);
        this.#dropoutGain.gain.setValueAtTime(this.#dropoutGain.gain.value || 1, now);
        this.#dropoutGain.gain.linearRampToValueAtTime(targetGain, now + attack);
        this.#dropoutGain.gain.setValueAtTime(targetGain, now + attack + hold);
        this.#dropoutGain.gain.linearRampToValueAtTime(1, now + attack + hold + release);
      }, 180);
    }
  }

  #stopDynamicEffects({ keepGraph = true } = {}) {
    this.#activeProfile = null;
    this.#setPreservesPitch(true);
    for (const { oscillator, depth } of this.#oscillators) {
      try { oscillator.stop(); } catch (_error) {}
      try { oscillator.disconnect(); } catch (_error) {}
      try { depth.disconnect(); } catch (_error) {}
    }
    this.#oscillators.length = 0;
    const now = this.#sourceNode?.context.currentTime ?? 0;
    const resetPairs = [
      [this.#dropoutGain?.gain, 1],
      [this.#delayNode?.delayTime, 0.020],
      [this.#humGain?.gain, 0],
      [this.#noiseGain?.gain, 0],
      [this.#lowpassNode?.frequency, this.#lowpassNode?.frequency?.value],
      [this.#highpassNode?.frequency, this.#highpassNode?.frequency?.value]
    ];
    for (const [param, value] of resetPairs) {
      param?.cancelScheduledValues?.(now);
      if (Number.isFinite(Number(value))) param?.setValueAtTime?.(value, now);
    }
    if (this.#toneTimer) window.clearInterval(this.#toneTimer);
    if (this.#dropoutTimer) window.clearInterval(this.#dropoutTimer);
    if (this.#syncNudgeTimer) window.clearTimeout(this.#syncNudgeTimer);
    this.#toneTimer = null;
    this.#dropoutTimer = null;
    this.#syncNudgeTimer = null;
    this.#syncRateMultiplier = 1;
    this.#applyPlaybackRate();

    if (this.#noiseSource) {
      try {
        this.#noiseSource.stop();
      } catch (_error) {
        // Already stopped.
      }
      this.#noiseSource.disconnect?.();
      this.#noiseSource = null;
    }

    if (!keepGraph) {
      for (const node of [this.#sourceNode, this.#dryGain, this.#wetGain, this.#highpassNode, this.#lowpassNode,
        this.#delayNode, this.#warmthNode, this.#humGain, this.#dropoutGain, this.#saturationNode, this.#compressorNode,
        this.#masterGain, this.#noiseHighpassNode, this.#noiseLowpassNode, this.#noiseGain]) {
        try {
          node?.disconnect?.();
        } catch (_error) {
          // Already disconnected.
        }
      }
      this.#dryGain = this.#wetGain = null;
      this.#delayNode = this.#warmthNode = this.#humGain = null;
      this.#sourceNode = null;
      this.#highpassNode = null;
      this.#lowpassNode = null;
      this.#dropoutGain = null;
      this.#saturationNode = null;
      this.#compressorNode = null;
      this.#masterGain = null;
      this.#noiseHighpassNode = null;
      this.#noiseLowpassNode = null;
      this.#noiseGain = null;
      this.#noiseBuffer = null;
      this.#graphReady = false;
    }
  }

  #applyPlaybackRate() {
    const base = Math.max(0.1, Number(this.#basePlaybackRate ?? 1) || 1);
    const sync = Number.isFinite(this.#syncRateMultiplier) ? this.#syncRateMultiplier : 1;
    this.audio.playbackRate = Math.max(0.25, Math.min(4, base * sync));
  }

  #fadeElementVolume(target, durationMs, { isCurrent }) {
    this.#cancelFade?.();
    const doc = globalThis.document;
    const ms = Number(durationMs);
    if (!Number.isFinite(ms) || ms <= 0 || doc?.visibilityState === "hidden") {
      this.#setOutputGain(target);
      return Promise.resolve();
    }
    const attached = Boolean(this.#sourceNode);
    const start = this.audio.volume;
    const at = performance.now();
    if (attached) this.#setOutputGain(target, { rampMs: ms });
    return new Promise(resolve => {
      let timer;
      let settled = false;
      const cancel = () => finish(false);
      const finish = (snap = true) => {
        if (settled) return;
        settled = true;
        (window.clearTimeout ?? clearTimeout)(timer);
        doc?.removeEventListener("visibilitychange", onVisibility);
        if (this.#cancelFade === cancel) this.#cancelFade = null;
        if (snap && isCurrent()) this.#setOutputGain(target);
        resolve();
      };
      const onVisibility = () => {
        if (doc.visibilityState === "hidden") finish();
      };
      const step = () => {
        const fraction = (performance.now() - at) / ms;
        if (!isCurrent() || fraction >= 1 || doc?.visibilityState === "hidden") return finish();
        this.#setOutputGain(start + (target - start) * easeInOut(fraction));
        timer = (window.setTimeout ?? setTimeout)(step, 20);
      };
      this.#cancelFade = cancel;
      doc?.addEventListener("visibilitychange", onVisibility);
      timer = (window.setTimeout ?? setTimeout)(attached ? () => finish(true) : step, attached ? ms : 20);
    });
  }
}

const saturationCurveCache = new Map();

function createSaturationCurve(amount = 0) {
  const drive = Math.max(0, Math.min(2, Number(amount) || 0));
  if (drive <= 0) return null;

  const cacheKey = Math.round(drive * 1000) / 1000;
  const cached = saturationCurveCache.get(cacheKey);
  if (cached) return cached;

  const samples = 2049;
  const curve = new Float32Array(samples);
  const k = 1 + drive * 38;

  for (let index = 0; index < samples; index += 1) {
    const x = (index * 2) / (samples - 1) - 1;
    curve[index] = ((1 + k) * x) / (1 + k * Math.abs(x));
  }

  if (saturationCurveCache.size >= 32) saturationCurveCache.delete(saturationCurveCache.keys().next().value);
  saturationCurveCache.set(cacheKey, curve);
  return curve;
}

function setAudioParam(param, value, now, timeConstant, immediate = false) {
  if (!param) return;
  if (immediate) {
    param.cancelScheduledValues?.(now);
    param.setValueAtTime?.(value, now);
  } else {
    param.setTargetAtTime?.(value, now, timeConstant);
  }
}

function configureCompressor(node, amount = 0, { immediate = false } = {}) {
  if (!node) return;
  const value = Math.max(0, Math.min(2, Number(amount) || 0));
  const now = node.context?.currentTime ?? 0;
  if (!value) {
    node.threshold?.cancelScheduledValues?.(now);
    node.threshold?.setValueAtTime?.(0, now);
    node.ratio?.cancelScheduledValues?.(now);
    node.ratio?.setValueAtTime?.(1, now);
    return;
  }
  setAudioParam(node.threshold, -18 - value * 16, now, 0.05, immediate);
  setAudioParam(node.knee, 18 - Math.min(value, 1.6) * 7, now, 0.05, immediate);
  setAudioParam(node.ratio, 2 + value * 7, now, 0.05, immediate);
  setAudioParam(node.attack, 0.004 + value * 0.014, now, 0.05, immediate);
  setAudioParam(node.release, 0.14 + value * 0.21, now, 0.05, immediate);
}

function configureNoiseTone(highpassNode, lowpassNode, { highpass = 100, lowpass = 5000 } = {}, now = 0, { immediate = false } = {}) {
  const hp = Math.max(80, Number(highpass || 100) * 1.2);
  const lp = Math.max(260, Math.min(7200, Number(lowpass || 5000) * 0.82));
  setAudioParam(highpassNode?.frequency, hp, now, 0.1, immediate);
  setAudioParam(lowpassNode?.frequency, lp, now, 0.1, immediate);
}

function createNoiseBuffer(context, random = Math.random) {
  try {
    const sampleRate = context.sampleRate || 44100;
    const length = Math.max(128, Math.round(sampleRate * 4));
    const buffer = context.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    let slow = 0, mid = 0, fast = 0, brown = 0, crackle = 0;
    const overlap = 64;
    for (let index = 0; index < length + overlap; index += 1) {
      const white = random() * 2 - 1;
      slow = 0.997 * slow + 0.08 * white;
      mid = 0.96 * mid + 0.28 * white;
      fast = 0.65 * fast + 0.76 * white;
      brown = 0.999 * brown + 0.045 * white;
      crackle = random() < 3 / sampleRate ? white * 0.42 : crackle * 0.72;
      const sample = (slow + mid + fast + white) * 0.027 + brown * 0.035 + crackle;
      const clamped = Math.max(-1, Math.min(1, sample));
      if (index < length) data[index] = clamped;
      else {
        const start = index - length;
        const mix = start / (overlap - 1);
        data[start] = Math.max(-1, Math.min(1, clamped * (1 - mix) + data[start] * mix));
      }
    }
    return buffer;
  } catch (error) {
    logger.log("Could not create noise buffer.", error);
    return null;
  }
}

function createSeededRandom(seedValue = "cassette-deck") {
  const text = String(seedValue);
  let state = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    state ^= text.charCodeAt(index);
    state = Math.imul(state, 16777619);
  }
  state >>>= 0;
  return () => {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function waitWithTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, Math.max(0, Number(ms) || 0));
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}
