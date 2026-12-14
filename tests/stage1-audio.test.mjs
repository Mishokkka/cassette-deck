import test from "node:test";
import assert from "node:assert/strict";
import { NativeAudioHandle } from "../scripts/services/audio/native-audio-handle.mjs";
import { getSharedAudioContext, closeSharedAudioContext } from "../scripts/services/audio/shared-audio-context.mjs";
import { EffectsService } from "../scripts/services/effects-service.mjs";
import { AudioEngine } from "../scripts/services/audio-engine.mjs";

const settings = { personalVolume: 1, effectsEnabled: true };
const listeners = new Map();
const notices = [];
globalThis.window = {
  addEventListener(type, handler) { listeners.set(type, handler); },
  removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); },
  clearInterval, clearTimeout, setTimeout
};
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.game = { settings: { get: (_, key) => settings[key] } };
globalThis.Hooks = { callAll() {} };
globalThis.ui = { notifications: { warn: text => notices.push(text) } };
globalThis.foundry = { utils: {
  deepClone: structuredClone, getRoute: value => value,
  mergeObject: (base, source) => ({ ...base, ...source })
} };
const elements = [];
let startPlayback = () => Promise.resolve();
globalThis.Audio = class extends EventTarget {
  paused = true;
  pauses = 0;
  volume = 1;
  duration = 100;
  currentTime = 0;
  constructor() { super(); elements.push(this); }
  play() { this.paused = false; return startPlayback(); }
  pause() { this.pauses++; this.paused = true; }
  removeAttribute() {}
  load() {}
};
class Param {
  value = 1;
  calls = [];
  cancelScheduledValues() { this.calls.push("cancel"); }
  setValueAtTime(value) { this.calls.push("set"); this.value = value; }
  linearRampToValueAtTime(value) { this.calls.push("ramp"); this.value = value; }
  setTargetAtTime(value) { this.value = value; }
}
class Context {
  state = "running";
  currentTime = 1;
  destination = {};
  gains = [];
  media = [];
  starts = 0;
  node() {
    const targets = [];
    return {
      context: this,
      targets,
      connect(target) {
        this.target = target;
        targets.push(target);
        return target;
      },
      disconnect() {}
    };
  }
  createGain() {
    const node = { ...this.node(), gain: new Param() };
    this.gains.push(node);
    return node;
  }
  createMediaElementSource(element) {
    assert.equal(this.gains[1].target.target, this.destination);
    assert.ok(!this.media.includes(element));
    this.media.push(element);
    this.source = this.node();
    return this.source;
  }
  createWaveShaper() {
    this.shaper = { ...this.node(), curve: null, oversample: "none" };
    return this.shaper;
  }
  createDelay(maxDelayTime) { return { ...this.node(), maxDelayTime, delayTime: new Param() }; }
  createBiquadFilter() { return { ...this.node(), frequency: new Param(), Q: new Param(), gain: new Param() }; }
  createDynamicsCompressor() {
    this.compressor = { ...this.node(), threshold: new Param(), ratio: new Param() };
    return this.compressor;
  }
  createBuffer(channels, length, sampleRate) {
    return { numberOfChannels: channels, length, sampleRate, getChannelData: () => new Float32Array(length) };
  }
  createOscillator() { return { ...this.node(), type: "sine", frequency: new Param(), start: () => this.starts++, stop() {} }; }
  createBufferSource() { return { ...this.node(), start: () => this.starts++, stop() {} }; }
  async decodeAudioData() { return {}; }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; }
}
globalThis.AudioContext = Context;
test.beforeEach(() => {
  settings.personalMute = false;
  settings.personalVolume = 1;
  notices.length = 0;
  startPlayback = () => Promise.resolve();
  EffectsService.invalidateSfxCache();
});
test.afterEach(async () => {
  await AudioEngine.unload();
  document.visibilityState = "visible";
});

const profile = { enabled: true, compression: 1, preset: "old-tape" };
const tick = () => new Promise(resolve => setImmediate(resolve));

test("attached DSP precedes play, dry bypass resumes and closed contexts replace elements", async () => {
  const context = getSharedAudioContext();
  const handle = new NativeAudioHandle("song.mp3");
  assert.equal(handle.outputState, "direct");
  startPlayback = () => assert.equal(handle.outputState, "attached-dsp");
  await handle.play({ volume: 0.4, nativeEffects: profile });
  startPlayback = () => Promise.resolve();
  const [masterNode, dryNode, wetNode] = context.gains;
  const [master, dry, wet] = [masterNode.gain, dryNode.gain, wetNode.gain];
  assert.deepEqual([handle.audio.volume, master.value, dry.value, wet.value], [1, 0.4, 0, 1]);
  await handle.refreshEffects({ nativeEffects: null });
  assert.equal(handle.outputState, "attached-dry");
  assert.deepEqual([dry.value, wet.value, context.compressor.threshold.value, context.compressor.ratio.value], [1, 0, 0, 1]);
  assert.ok(context.source.targets.includes(dryNode));
  assert.ok(dryNode.targets.includes(masterNode));
  assert.ok(masterNode.targets.includes(context.destination));
  context.state = "suspended";
  await handle.play({ volume: 0.3 });
  assert.equal(context.state, "running");
  assert.equal(context.media.length, 1);
  const fade = handle.pause({ fadeOutMs: 10000 });
  assert.deepEqual(master.calls.slice(-3), ["cancel", "set", "ramp"]);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await fade;
  assert.equal(master.value, 0);
  document.visibilityState = "visible";
  const previous = handle.audio;
  await closeSharedAudioContext();
  await handle.play({ nativeEffects: profile });
  assert.notEqual(handle.audio, previous);
  handle.destroy();
  await closeSharedAudioContext();
});

test("direct fades finish on hide or cancellation and duration listeners detach", async () => {
  const events = [];
  const handle = new NativeAudioHandle("a.mp3", { onDurationKnown: event => events.push(event) });
  const play = handle.play({ volume: 0.6, fadeInMs: 10000 });
  await tick();
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await play;
  assert.equal(handle.audio.volume, 0.6);
  await handle.pause({ fadeOutMs: 10000 });
  document.visibilityState = "visible";
  const again = handle.play({ fadeInMs: 10000 });
  await tick();
  handle.setVolume(0.35);
  await again;
  assert.equal(handle.audio.volume, 0.35);
  handle.audio.dispatchEvent(new Event("loadedmetadata"));
  handle.audio.duration = 40;
  handle.audio.dispatchEvent(new Event("durationchange"));
  handle.destroy();
  handle.audio.dispatchEvent(new Event("durationchange"));
  assert.deepEqual(events.map(event => event.duration), [100, 40]);
});

test("stale play continuation never pauses a newer play", async () => {
  const handle = new NativeAudioHandle("a.mp3");
  let release;
  startPlayback = () => new Promise(resolve => { release = resolve; });
  const first = handle.play();
  startPlayback = () => Promise.resolve();
  await handle.play();
  const pauses = handle.audio.pauses;
  release();
  assert.equal((await first).ignored, true);
  assert.equal(handle.audio.pauses, pauses);
  assert.equal(handle.playing, true);
  handle.destroy();
});

const click = () => EffectsService.playTransportClick("play", { settingsOverride: {
  actions: { play: "click.mp3" }, volume: 0.8, fallbackSynth: false
} });
test("SFX deduplicates loads, evicts failures and updates active fallback and bus gains", async () => {
  settings.personalVolume = 0.5;
  let requests = 0;
  globalThis.fetch = async () => ({ ok: ++requests > 1, arrayBuffer: async () => new ArrayBuffer(4) });
  const context = getSharedAudioContext();
  await click();
  const fallback = elements.at(-1);
  assert.equal(fallback.volume, 0.4);
  await Promise.all([click(), click()]);
  assert.equal(requests, 2);
  assert.equal(context.starts, 2);
  const bus = context.gains.find(node => node.target === context.destination);
  assert.equal(bus.gain.value, 0.5);
  settings.personalMute = true;
  EffectsService.refreshPersonalVolume();
  assert.equal(fallback.volume, 0);
  assert.equal(bus.gain.value, 0);
  assert.equal(await click(), false);
  fallback.dispatchEvent(new Event("ended"));
  settings.personalMute = false;
  settings.personalVolume = 1;
  await closeSharedAudioContext();
});

test("obsolete or muted in-flight SFX never start", async () => {
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) });
  const context = getSharedAudioContext();
  for (const invalidate of [true, false]) {
    EffectsService.invalidateSfxCache();
    let release;
    context.decodeAudioData = () => new Promise(resolve => { release = resolve; });
    const pending = click();
    await tick();
    if (invalidate) EffectsService.invalidateSfxCache();
    else settings.personalMute = true;
    release({});
    assert.equal(await pending, false);
    assert.equal(context.starts, 0);
    settings.personalMute = false;
  }
  await closeSharedAudioContext();
});

test("world bypass resets rate and gain unless forced", () => {
  settings.effectsEnabled = false;
  const effects = { preset: "old-tape", playbackRate: 0.7, volumeMultiplier: 0.6 };
  const options = EffectsService.getPlaybackOptions(effects);
  assert.deepEqual([options.playbackRate, options.volumeMultiplier, options.nativeEffects.enabled], [1, 1, false]);
  const forced = EffectsService.getPlaybackOptions(effects, { forceEffectsEnabled: true });
  assert.deepEqual([forced.playbackRate, forced.volumeMultiplier, forced.nativeEffects.enabled], [0.7, 0.6, true]);
  settings.effectsEnabled = true;
});

const command = { action: "play", status: "playing", path: "test.mp3", seq: 1, playbackSeq: 1,
  volume: 0.8, volumeMultiplier: 0.5, clickSfx: false };
const blocked = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
test("late autoplay denial recovers synchronously at live offset; soft drift refreshes output", async () => {
  settings.deckState = { ...command, trackPath: command.path, startedAt: Date.now() - 30000 };
  startPlayback = () => new Promise((_, reject) => setTimeout(() => reject(blocked), 85));
  await AudioEngine.applyTransportCommand(Object.freeze(command));
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, true);
  assert.equal(notices.length, 1);
  listeners.get("keydown")({ key: "Shift" });
  assert.equal(listeners.size, 3);
  let calls = 0;
  startPlayback = () => { calls++; };
  listeners.get("pointerdown")({ isTrusted: true });
  assert.equal(calls, 1);
  assert.ok(elements.at(-1).currentTime >= 30);
  await tick();
  assert.equal(listeners.size, 0);
  assert.equal(AudioEngine.previewVolume(0.6).volume, 0.3);
  const result = await AudioEngine.sync({ ...command, offset: elements.at(-1).currentTime - 1,
    forceRefreshEffects: true, nativeEffects: profile });
  assert.equal(result.mode, "soft");
  assert.equal(AudioEngine.getRuntimeState().effects.enabled, true);
  assert.equal(AudioEngine.getRuntimeState().volume, 0.4);
  await AudioEngine.unload();
});

test("stop clears blocked intent before any later gesture", async () => {
  settings.deckState = { ...command, trackPath: command.path };
  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand({ ...command, seq: 2 });
  const gesture = listeners.get("touchstart");
  assert.equal(typeof gesture, "function");
  await AudioEngine.applyTransportCommand({ ...command, seq: 3, action: "stop", status: "stopped" });
  assert.equal(listeners.size, 0);
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, false);
  let revived = false;
  startPlayback = () => { revived = true; };
  gesture({ isTrusted: true });
  assert.equal(revived, false);
  await AudioEngine.unload();
});

test("old-tape saturation and noise build Web Audio graph without crashing and bypass cleans compressor", async () => {
  const context = getSharedAudioContext();
  const options = EffectsService.getPlaybackOptions({ preset: "old-tape", intensity: 1 });
  const handle = new NativeAudioHandle("degraded.mp3");
  await handle.play({ volume: 0.7, playbackRate: options.playbackRate, nativeEffects: options.nativeEffects });
  assert.equal(handle.outputState, "attached-dsp");
  assert.ok(context.shaper.curve instanceof Float32Array);
  await handle.refreshEffects({ nativeEffects: null, playbackRate: 1 });
  assert.equal(handle.outputState, "attached-dry");
  assert.equal(context.shaper.curve, null);
  assert.deepEqual([context.compressor.threshold.value, context.compressor.ratio.value], [0, 1]);
  handle.destroy();
  await closeSharedAudioContext();
});

test("playSynthClick does not hang when AudioContext remains suspended", async () => {
  const context = getSharedAudioContext();
  context.state = "suspended";
  context.resume = () => new Promise(() => {});
  const played = await EffectsService.playTransportClick("play", {
    settingsOverride: { actions: { play: "" }, volume: 0.8, fallbackSynth: true }
  });
  assert.equal(played, false);
  assert.equal(context.starts, 0);
  await closeSharedAudioContext();
});

test("personalVolume boost up to 1.5 scales Web Audio SFX bus and clamps HTMLAudio fallback", async () => {
  settings.personalVolume = 1.5;
  let requests = 0;
  globalThis.fetch = async () => ({ ok: ++requests > 1, arrayBuffer: async () => new ArrayBuffer(4) });
  const context = getSharedAudioContext();
  assert.equal(await click(), true);
  const fallback = elements.at(-1);
  assert.equal(fallback.volume, 1);
  assert.equal(await click(), true);
  const bus = context.gains.find(node => node.target === context.destination);
  assert.equal(bus.gain.value, 1.5);
  EffectsService.refreshPersonalVolume();
  assert.equal(fallback.volume, 1);
  fallback.dispatchEvent(new Event("ended"));
  await closeSharedAudioContext();
});

test("attached handle with stuck suspended AudioContext pauses and rejects with NotAllowedError", async () => {
  const context = getSharedAudioContext();
  const handle = new NativeAudioHandle("attached.mp3");
  await handle.play({ nativeEffects: profile });
  assert.equal(handle.outputState, "attached-dsp");
  await handle.pause();
  context.state = "suspended";
  context.resume = () => new Promise(() => {});
  await assert.rejects(
    handle.play({ nativeEffects: profile }),
    error => error?.name === "NotAllowedError"
  );
  assert.equal(handle.audio.paused, true);
  handle.destroy();
  await closeSharedAudioContext();
});

test("back-to-back gesture events only trigger one autoplay recovery attempt", async () => {
  settings.deckState = { ...command, seq: 20, playbackSeq: 20, trackPath: command.path };
  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand({ ...command, seq: 20, playbackSeq: 20 });
  let calls = 0;
  let release;
  startPlayback = () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  };
  listeners.get("touchstart")({ isTrusted: true });
  listeners.get("pointerdown")({ isTrusted: true });
  assert.equal(calls, 1);
  release();
  await tick();
  assert.equal(listeners.size, 0);
  await AudioEngine.unload();
});

test("refreshPersonalVolume preserves active cassette volumeMultiplier across closeLid commands", async () => {
  await AudioEngine.applyTransportCommand({ ...command, seq: 30, playbackSeq: 30, volume: 0.8, volumeMultiplier: 0.5 });
  await AudioEngine.applyTransportCommand({ action: "closeLid", seq: 31, playbackSeq: 30, volume: 0.8, clickSfx: false });
  settings.personalVolume = 0.5;
  const result = AudioEngine.refreshPersonalVolume();
  assert.equal(result.volume, 0.2);
  await AudioEngine.unload();
});

test("stale autoplay recovery settlement never clears newer attempt flag", async () => {
  settings.deckState = { ...command, seq: 40, playbackSeq: 40, trackPath: command.path };
  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand({ ...command, seq: 40, playbackSeq: 40 });
  let releaseA;
  startPlayback = () => new Promise(resolve => { releaseA = resolve; });
  listeners.get("touchstart")({ isTrusted: true });
  assert.equal(typeof releaseA, "function");

  await AudioEngine.applyTransportCommand({ ...command, seq: 41, playbackSeq: 40, action: "stop", status: "stopped" });
  settings.deckState = { ...command, seq: 42, playbackSeq: 42, trackPath: command.path };
  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand({ ...command, seq: 42, playbackSeq: 42 });

  let callsB = 0;
  let releaseB;
  startPlayback = () => {
    callsB++;
    return new Promise(resolve => { releaseB = resolve; });
  };
  listeners.get("pointerdown")({ isTrusted: true });
  assert.equal(callsB, 1);

  releaseA();
  await tick();
  listeners.get("touchstart")({ isTrusted: true });
  assert.equal(callsB, 1);

  releaseB();
  await tick();
  assert.equal(listeners.size, 0);
  await AudioEngine.unload();
});

test("sync refresh preserves volume changes received while awaiting", async () => {
  await AudioEngine.applyTransportCommand({
    ...command, seq: 50, playbackSeq: 50, volume: 0.8, volumeMultiplier: 1, nativeEffects: null
  });
  const context = getSharedAudioContext();
  context.state = "suspended";
  let releaseResume;
  context.resume = () => new Promise(resolve => {
    releaseResume = () => { context.state = "running"; resolve(); };
  });

  const syncPromise = AudioEngine.applyTransportCommand({
    ...command, action: "sync", seq: 51, playbackSeq: 50, volume: 0.8, volumeMultiplier: 1,
    forceRefreshEffects: true, nativeEffects: profile, offset: 0, issuedAt: Date.now()
  });
  await tick();
  await AudioEngine.applyTransportCommand({
    action: "volume", seq: 52, playbackSeq: 50, volume: 0.2, volumeMultiplier: 1, clickSfx: false
  });
  assert.equal(AudioEngine.getRuntimeState().volume, 0.2);

  releaseResume();
  await syncPromise;
  assert.equal(AudioEngine.getRuntimeState().volume, 0.2);
  await AudioEngine.unload();
});

test("stale refreshEffects waiting on resume never re-enables disabled DSP", async () => {
  const handle = new NativeAudioHandle("dsp-race.mp3");
  await handle.play({ playbackRate: 1, nativeEffects: null });
  const context = getSharedAudioContext();
  context.state = "suspended";
  let releaseResume;
  context.resume = () => new Promise(resolve => {
    releaseResume = () => { context.state = "running"; resolve(); };
  });

  const staleRefresh = handle.refreshEffects({ playbackRate: 0.8, nativeEffects: profile });
  await handle.refreshEffects({ playbackRate: 1, nativeEffects: null });
  releaseResume();
  await staleRefresh;

  assert.equal(handle.effectsState.enabled, false);
  assert.equal(handle.audio.playbackRate, 1);
  assert.notEqual(handle.outputState, "attached-dsp");
  handle.destroy();
  await closeSharedAudioContext();
});

test("late context resume after refreshEffects timeout attaches live DSP", async () => {
  const handle = new NativeAudioHandle("late-dsp.mp3");
  await handle.play({ playbackRate: 1, nativeEffects: null });
  assert.equal(handle.outputState, "direct");

  const context = getSharedAudioContext();
  context.state = "suspended";
  let releaseResume;
  context.resume = () => new Promise(resolve => {
    releaseResume = () => { context.state = "running"; resolve(); };
  });

  await handle.refreshEffects({ playbackRate: 0.8, nativeEffects: profile });
  assert.equal(handle.outputState, "direct");
  assert.equal(handle.effectsState.enabled, false);

  releaseResume();
  await tick();
  assert.equal(handle.outputState, "attached-dsp");
  assert.equal(handle.effectsState.enabled, true);
  assert.equal(handle.audio.playbackRate, 0.8);

  handle.destroy();
  await closeSharedAudioContext();
});

test("deferred seek listeners clean up on error or superseding stop", async () => {
  const handle = new NativeAudioHandle("seek-cleanup.mp3");
  const active = new Map([["loadedmetadata", new Set()], ["canplay", new Set()], ["error", new Set()]]);
  const origAdd = handle.audio.addEventListener.bind(handle.audio);
  const origRemove = handle.audio.removeEventListener.bind(handle.audio);
  handle.audio.addEventListener = (type, fn, opts) => {
    active.get(type)?.add(fn);
    return origAdd(type, fn, opts);
  };
  handle.audio.removeEventListener = (type, fn, opts) => {
    active.get(type)?.delete(fn);
    return origRemove(type, fn, opts);
  };
  let storedTime = 0;
  Object.defineProperty(handle.audio, "currentTime", {
    configurable: true,
    get: () => storedTime,
    set: value => {
      if (value > 0) throw new Error("seek not ready");
      storedTime = value;
    }
  });

  await handle.play({ offset: 12 });
  assert.deepEqual([...active.values()].map(set => set.size), [1, 1, 1]);
  handle.audio.dispatchEvent(new Event("error"));
  assert.deepEqual([...active.values()].map(set => set.size), [0, 0, 0]);

  await handle.play({ offset: 25 });
  assert.deepEqual([...active.values()].map(set => set.size), [1, 1, 1]);
  await handle.stop();
  assert.deepEqual([...active.values()].map(set => set.size), [0, 0, 0]);

  handle.destroy();
});
