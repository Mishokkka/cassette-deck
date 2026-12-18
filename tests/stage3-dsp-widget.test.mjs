import fs from "node:fs";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

const timers = new Set();
const intervals = new Set();
let nextTimerId = 1;
const windowListeners = new Map();
const documentListeners = new Map();
const hookHandlers = new Map();
let fontsReadyResolve = null;
const fontListeners = new Map();
const createdImages = [];

function createEventRegistry(map) {
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    async dispatch(type, event = {}) {
      const ev = { type, preventDefault() {}, stopPropagation() {}, ...event };
      await Promise.all([...(map.get(type) ?? [])].map(fn => fn(ev)));
      return ev;
    }
  };
}

const winReg = createEventRegistry(windowListeners);
const docReg = createEventRegistry(documentListeners);

function createClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach(n => n && set.add(n)),
    remove: (...names) => names.forEach(n => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains: name => set.has(name)
  };
}

function createStyle() {
  const props = new Map();
  return {
    left: "",
    top: "",
    right: "",
    bottom: "",
    width: "",
    maxWidth: "",
    fontSize: "",
    cssText: "",
    setProperty(k, v) { props.set(k, String(v)); },
    getPropertyValue(k) { return props.get(k) ?? ""; },
    removeProperty(k) { props.delete(k); }
  };
}

function matchesSimple(el, selector) {
  if (!el || !selector) return false;
  for (const part of selector.split(",").map(s => s.trim()).filter(Boolean)) {
    if (matchesCompound(el, part)) return true;
  }
  return false;
}

function matchesCompound(el, compound) {
  const parts = compound.trim().split(/\s+/);
  if (parts.length > 1) {
    if (!matchesAtom(el, parts.at(-1))) return false;
    let cur = el.parentElement;
    let idx = parts.length - 2;
    while (cur && idx >= 0) {
      if (matchesAtom(cur, parts[idx])) idx -= 1;
      cur = cur.parentElement;
    }
    return idx < 0;
  }
  return matchesAtom(el, parts[0]);
}

function matchesAtom(el, atom) {
  if (!el || !atom) return false;
  if (atom === "button" || atom === "a" || atom === "input" || atom === "select" || atom === "textarea") {
    return el.tagName === atom.toUpperCase();
  }
  const attrMatches = [...atom.matchAll(/\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g)];
  const remainder = atom.replace(/\[[^\]]+\]/g, "");
  const classes = [...remainder.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
  const tag = remainder.replace(/\.[a-zA-Z0-9_-]+/g, "");
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  for (const cls of classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const [, key, val] of attrMatches) {
    const actual = el.getAttribute(key);
    if (val === undefined) {
      if (actual === null && el.dataset[camelKey(key)] === undefined) return false;
    } else if (actual !== val && el.dataset[camelKey(key)] !== val) {
      return false;
    }
  }
  return true;
}

function camelKey(attr) {
  return attr.startsWith("data-") ? attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : "";
}

function createEl(tag = "DIV", { classes = [], attrs = {}, text = "", rect = { left: 10, top: 20, width: 430, height: 266 } } = {}) {
  const children = [];
  const listeners = new Map();
  const attributes = new Map(Object.entries(attrs));
  const dataset = {};
  for (const [k, v] of Object.entries(attrs)) {
    const ck = camelKey(k);
    if (ck) dataset[ck] = String(v);
  }
  const el = {
    tagName: tag.toUpperCase(),
    children,
    parentElement: null,
    classList: createClassList(),
    style: createStyle(),
    dataset,
    hidden: false,
    inert: false,
    alt: "",
    title: "",
    textContent: text,
    isConnected: true,
    _rect: rect,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    getListenerCount(type) { return listeners.get(type)?.size ?? 0; },
    async dispatch(type, event = {}) {
      const ev = { type, currentTarget: el, target: el, preventDefault() {}, stopPropagation() {}, ...event };
      await Promise.all([...(listeners.get(type) ?? [])].map(fn => fn(ev)));
      return ev;
    },
    setPointerCapture() {},
    releasePointerCapture() {},
    setAttribute(k, v) {
      attributes.set(k, String(v));
      const ck = camelKey(k);
      if (ck) dataset[ck] = String(v);
    },
    getAttribute(k) { return attributes.get(k) ?? null; },
    getBoundingClientRect() { return { ...el._rect }; },
    append(child) {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (matchesSimple(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    matches(selector) { return matchesSimple(el, selector); },
    querySelectorAll(selector) {
      const result = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSimple(child, selector)) result.push(child);
          walk(child);
        }
      };
      walk(el);
      return result;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] ?? null;
    }
  };
  el.classList.add(...classes);
  return el;
}

class Param {
  value = 1;
  calls = [];
  cancelScheduledValues(t) { this.calls.push({ op: "cancel", t }); }
  setValueAtTime(v, t) { this.calls.push({ op: "set", v, t }); this.value = v; }
  linearRampToValueAtTime(v, t) { this.calls.push({ op: "ramp", v, t }); this.value = v; }
  setTargetAtTime(v, t, tc) { this.calls.push({ op: "target", v, t, tc }); this.value = v; }
}

class FakeAudioContext {
  state = "running";
  currentTime = 1;
  sampleRate = 8000;
  destination = { kind: "destination" };
  gains = [];
  delays = [];
  filters = [];
  oscillators = [];
  bufferSources = [];
  media = [];
  createNode(extra = {}) {
    const targets = [];
    const node = {
      context: this,
      targets,
      disconnected: false,
      connect(target) {
        targets.push(target);
        return target;
      },
      disconnect() { node.disconnected = true; },
      ...extra
    };
    return node;
  }
  createGain() {
    const g = this.createNode({ kind: "gain", gain: new Param() });
    this.gains.push(g);
    return g;
  }
  createDelay(maxDelayTime = 1) {
    const d = this.createNode({ kind: "delay", maxDelayTime, delayTime: new Param() });
    this.delays.push(d);
    return d;
  }
  createBiquadFilter() {
    const f = this.createNode({ kind: "biquad", type: "lowpass", frequency: new Param(), Q: new Param(), gain: new Param() });
    this.filters.push(f);
    return f;
  }
  createWaveShaper() {
    return this.createNode({ kind: "shaper", curve: null, oversample: "none" });
  }
  createDynamicsCompressor() {
    return this.createNode({ kind: "compressor", threshold: new Param(), knee: new Param(), ratio: new Param(), attack: new Param(), release: new Param() });
  }
  createMediaElementSource(el) {
    this.media.push(el);
    return this.createNode({ kind: "source" });
  }
  createOscillator() {
    const osc = this.createNode({
      kind: "oscillator",
      type: "sine",
      frequency: new Param(),
      started: false,
      stopped: false,
      throwOnStop: false,
      start() { osc.started = true; },
      stop() {
        if (osc.throwOnStop) throw new DOMException("already stopped", "InvalidStateError");
        osc.stopped = true;
      }
    });
    this.oscillators.push(osc);
    return osc;
  }
  createBuffer(channels, length, sampleRate) {
    const ch0 = new Float32Array(length);
    return { numberOfChannels: channels, length, sampleRate, getChannelData: () => ch0 };
  }
  createBufferSource() {
    const src = this.createNode({
      kind: "bufferSource",
      buffer: null,
      loop: false,
      started: false,
      stopped: false,
      start() { src.started = true; },
      stop() { src.stopped = true; }
    });
    this.bufferSources.push(src);
    return src;
  }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; }
}

const settingsStore = {
  effectsEnabled: true,
  fadeMs: 0,
  personalVolume: 1,
  personalMute: false,
  preloadStrategy: "none",
  syncPulseInterval: 0,
  transportSfx: {},
  playerLayoutOverride: {},
  permissions: {},
  widgetState: { browserOpen: false, debugOverlay: false, calibrationMode: false, drawerSide: "left" },
  deckState: { authorityUserId: "gm", seq: 1, playbackSeq: 1, revision: 1, status: "idle", lidOpen: false, cassetteId: "tape-1", trackId: "tr-1", volume: 0.8 },
  library: {
    revision: 1,
    cassettes: [{
      id: "tape-1",
      title: "Delta Force Tape",
      access: "players",
      label: { font: "Courier New" },
      effects: { preset: "old-tape", intensity: 1 },
      tracks: [
        { id: "tr-1", title: "Signal One", path: "audio/signal1.mp3", duration: 120, transcript: "Secret text" },
        { id: "tr-2", title: "Signal Two", path: "audio/signal2.mp3", duration: 90 }
      ]
    }]
  }
};

let renderBehavior = "sync";
let renderCounter = 0;
let nextAudioPlay = null;

class FakeApplicationV2 {
  static DEFAULT_OPTIONS = {};
  static PARTS = {};
  rendered = false;
  element = null;
  async render() {
    renderCounter += 1;
    if (renderBehavior === "throw") throw new Error("render boom");
    if (typeof renderBehavior === "function") return renderBehavior(this);
    this.rendered = true;
    await this._onRender?.({}, {});
    return this;
  }
  async _onRender() {}
  async close() {
    await this._preClose?.({});
    this.rendered = false;
  }
  async _preClose() {}
  async _prepareContext() { return {}; }
  _updatePosition() {}
  setPosition() {}
  bringToFront() {}
}

function setupGlobals() {
  timers.clear();
  intervals.clear();
  windowListeners.clear();
  documentListeners.clear();
  fontListeners.clear();
  hookHandlers.clear();
  createdImages.length = 0;
  renderBehavior = "sync";
  renderCounter = 0;
  nextAudioPlay = null;

  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    setTimeout(cb, delay) {
      const entry = { id: nextTimerId++, kind: "timeout", cb, delay };
      timers.add(entry);
      return entry;
    },
    clearTimeout(entry) { timers.delete(entry); },
    setInterval(cb, delay) {
      const entry = { id: nextTimerId++, kind: "interval", cb, delay };
      intervals.add(entry);
      return entry;
    },
    clearInterval(entry) { intervals.delete(entry); },
    addEventListener: winReg.addEventListener,
    removeEventListener: winReg.removeEventListener,
    requestAnimationFrame: cb => { cb(); return 1; },
    cancelAnimationFrame() {}
  };

  globalThis.document = {
    visibilityState: "visible",
    addEventListener: docReg.addEventListener,
    removeEventListener: docReg.removeEventListener,
    fonts: {
      ready: new Promise(resolve => { fontsReadyResolve = resolve; }),
      addEventListener(type, fn) {
        if (!fontListeners.has(type)) fontListeners.set(type, new Set());
        fontListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { fontListeners.get(type)?.delete(fn); }
    },
    createElement(tag) {
      if (tag === "canvas") {
        return { getContext: () => ({ font: "", measureText: txt => ({ width: String(txt).length * 40 }) }) };
      }
      return createEl(tag);
    }
  };

  globalThis.getComputedStyle = () => ({ fontFamily: "Courier New", fontWeight: "700" });
  globalThis.CSS = { escape: v => String(v) };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.Image = class {
    set src(value) { this._src = value; createdImages.push(value); }
    get src() { return this._src; }
  };
  globalThis.AudioContext = FakeAudioContext;
  globalThis.Audio = class extends EventTarget {
    paused = true;
    ended = false;
    volume = 0.8;
    currentTime = 0;
    duration = 120;
    readyState = 4;
    playbackRate = 1;
    preservesPitch = true;
    mozPreservesPitch = true;
    webkitPreservesPitch = true;
    loop = false;
    constructor(src) { super(); this.src = src; }
    play() {
      if (nextAudioPlay) {
        return Promise.resolve(nextAudioPlay(this)).then((value) => {
          this.paused = false;
          return value;
        });
      }
      this.paused = false;
      return Promise.resolve();
    }
    pause() { this.paused = true; }
    load() {}
    removeAttribute() {}
  };

  const gm = { id: "gm", active: true, isGM: true, role: 4 };
  globalThis.game = {
    user: gm,
    time: { serverTime: 100000 },
    users: { activeGM: gm, contents: [gm], get: id => (id === "gm" ? gm : null) },
    modules: { get: () => ({ active: true }) },
    settings: {
      get: (_, key) => settingsStore[key],
      set: async (_, key, val) => { settingsStore[key] = val; return val; }
    }
  };
  globalThis.foundry = {
    applications: { api: { ApplicationV2: FakeApplicationV2, HandlebarsApplicationMixin: Base => Base } },
    utils: {
      deepClone: structuredClone,
      getRoute: p => p,
      randomID: () => "cmdid",
      mergeObject: (a, b) => ({ ...structuredClone(a), ...structuredClone(b) })
    }
  };
  globalThis.Hooks = {
    on: (name, fn) => hookHandlers.set(name, fn),
    callAll() {}
  };
  globalThis.ui = { notifications: { warn() {}, info() {}, error() {} } };
  globalThis.socketlib = {
    registerModule: () => ({
      register() {},
      executeForOthers() {},
      executeAsUser: async () => ({ ok: true })
    })
  };
}

setupGlobals();

const { NativeAudioHandle } = await import("../scripts/services/audio/native-audio-handle.mjs");
const { getSharedAudioContext, closeSharedAudioContext } = await import("../scripts/services/audio/shared-audio-context.mjs");
const { EffectsService } = await import("../scripts/services/effects-service.mjs");
const { buildCommandFromDeckState } = await import("../scripts/services/deck-service.mjs");
const { getEffectPreset } = await import("../scripts/models/effect-preset.mjs");
const { AudioEngine } = await import("../scripts/services/audio-engine.mjs");
const { BUTTON_ASSETS } = await import("../scripts/apps/widget/widget-layout.mjs");
const { WidgetDragController } = await import("../scripts/apps/widget/widget-drag-controller.mjs");
const { WidgetResizeController } = await import("../scripts/apps/widget/widget-resize-controller.mjs");
const { WidgetCalibrationController } = await import("../scripts/apps/widget/widget-calibration-controller.mjs");
const { WidgetVolumeController } = await import("../scripts/apps/widget/widget-volume-controller.mjs");
const { WidgetActionController } = await import("../scripts/apps/widget/widget-action-controller.mjs");
const { volumeGainToPercent, volumePercentToGain } = await import("../scripts/apps/widget/widget-volume.mjs");
const { resolveReelSpin } = await import("../scripts/apps/widget/widget-context.mjs");
const {
  CassetteWidget,
  openWidget,
  closeWidget,
  toggleWidget,
  getWidget
} = await import("../scripts/apps/cassette-widget.mjs");

function buildWidgetDomTree() {
  const appRoot = createEl("ASIDE", { classes: ["cd-widget-app"], rect: { left: 40, top: 60, width: 430, height: 266 } });
  const widgetRoot = appRoot.append(createEl("DIV", { classes: ["cd-widget", "cd-widget--v2"], attrs: { "data-cd-widget": "" } }));
  const shell = widgetRoot.append(createEl("SECTION", { classes: ["cd-player-shell"], attrs: { "data-cd-drag-handle": "" } }));
  const cassetteLayer = shell.append(createEl("DIV", { classes: ["cd-player-shell__cassette-layer"] }));
  const wheelL = cassetteLayer.append(createEl("IMG", { classes: ["cd-cassette-wheel"] }));
  const wheelR = cassetteLayer.append(createEl("IMG", { classes: ["cd-cassette-wheel"] }));
  const cassetteBase = cassetteLayer.append(createEl("IMG", { classes: ["cd-player-shell__cassette-base"] }));
  const titleBox = shell.append(createEl("DIV", { classes: ["cd-player-shell__cassette-title"], attrs: { "data-cd-cassette-title": "" }, rect: { left: 0, top: 0, width: 160, height: 24 } }));
  const titleText = titleBox.append(createEl("SPAN", { classes: ["cd-cassette-label-text"], attrs: { "data-cd-cassette-title-text": "" }, rect: { left: 0, top: 0, width: 120, height: 18 } }));
  const lidOpen = shell.append(createEl("IMG", { classes: ["cd-player-shell__lid", "cd-player-shell__lid--open"] }));
  const lidClosed = shell.append(createEl("IMG", { classes: ["cd-player-shell__lid", "cd-player-shell__lid--closed"] }));
  const drawer = shell.append(createEl("ASIDE", { classes: ["cd-library-drawer"] }));
  const row1 = drawer.append(createEl("BUTTON", { classes: ["cd-widget-cassette"], attrs: { "data-action": "select-cassette", "data-cassette-id": "tape-1" } }));
  row1.append(createEl("SPAN", { classes: ["cd-widget-cassette__title"], text: "Delta Force Tape" }));
  drawer.append(createEl("BUTTON", { classes: ["cd-mini-button"], attrs: { "data-action": "close-lid" } }));
  drawer.append(createEl("BUTTON", { classes: ["cd-mini-button"], attrs: { "data-action": "open-lid" } }));
  shell.append(createEl("BUTTON", { classes: ["cd-mini-button"], attrs: { "data-action": "transport-eject" } }));
  shell.append(createEl("BUTTON", { classes: ["cd-overlay-button"], attrs: { "data-action": "toggle-widget-library" } }));
  shell.append(createEl("BUTTON", { classes: ["cd-overlay-button"], attrs: { "data-action": "toggle-debug-overlay" } }));

  for (const [id, assets] of Object.entries(BUTTON_ASSETS)) {
    const btn = shell.append(createEl("BUTTON", {
      classes: ["cd-shell-button"],
      attrs: { "data-button-id": id, "data-normal-src": assets.normal, "data-pressed-src": assets.pressed }
    }));
    btn.append(createEl("IMG", { classes: ["cd-shell-button__image"], attrs: { src: assets.normal } }));
  }

  const volTrack = shell.append(createEl("DIV", { classes: ["cd-player-shell__volume"], attrs: { "data-cd-volume-track": "" }, rect: { left: 100, top: 50, width: 20, height: 100 } }));
  volTrack.append(createEl("SPAN", { classes: ["cd-player-shell__volume-thumb"], attrs: { "data-cd-volume-thumb": "" } }));
  const resizeHandle = shell.append(createEl("BUTTON", { classes: ["cd-widget-resize-handle"], attrs: { "data-cd-resize-handle": "" } }));
  const ticker = widgetRoot.append(createEl("DIV", { attrs: { "data-cd-drag-handle": "", "data-cd-ticker": "" } }));
  const transcript = widgetRoot.append(createEl("DIV", { attrs: { "data-cd-transcript": "" } }));

  const makeSlots = (kind) => {
    const wrap = shell.append(createEl("SPAN", { attrs: { "data-cd-time-slots": kind } }));
    for (let i = 0; i < 5; i += 1) wrap.append(createEl("SPAN", { attrs: { "data-cd-time-char": String(i) } }));
  };
  makeSlots("current");
  makeSlots("duration");

  return { appRoot, widgetRoot, shell, cassetteLayer, wheelL, wheelR, cassetteBase, titleBox, titleText, lidOpen, lidClosed, drawer, row1, volTrack, resizeHandle, ticker, transcript };
}

beforeEach(() => {
  setupGlobals();
  settingsStore.widgetState = { browserOpen: false, debugOverlay: false, calibrationMode: false, drawerSide: "left" };
  settingsStore.deckState = { authorityUserId: "gm", seq: 1, playbackSeq: 1, revision: 1, status: "idle", lidOpen: false, cassetteId: "tape-1", trackId: "tr-1", volume: 0.8 };
  settingsStore.library = {
    revision: 1,
    cassettes: [{
      id: "tape-1",
      title: "Delta Force Tape",
      access: "players",
      label: { font: "Courier New" },
      effects: { preset: "old-tape", intensity: 1 },
      tracks: [
        { id: "tr-1", title: "Signal One", path: "audio/signal1.mp3", duration: 120, transcript: "Secret text" },
        { id: "tr-2", title: "Signal Two", path: "audio/signal2.mp3", duration: 90 }
      ]
    }]
  };
});

afterEach(async () => {
  await closeWidget();
  await AudioEngine.unload();
  await closeSharedAudioContext();
});

// ---------------- §3.1 ANALOG TAPE DSP ----------------

test("§3.1: DelayNode dual-LFO Wow & Flutter respects physical budget <= 0.015s and preservesPitch lifecycle", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/test.mp3");
  const ruined = EffectsService.getPlaybackOptions({ preset: "ruined", intensity: 1, wowFlutter: 1 });
  await handle.play({ volume: 0.8, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });

  assert.equal(handle.audio.preservesPitch, false);
  assert.equal(handle.audio.mozPreservesPitch, false);
  assert.equal(handle.audio.webkitPreservesPitch, false);

  assert.equal(ctx.delays.length, 1);
  assert.equal(ctx.delays[0].maxDelayTime, 0.05);
  assert.equal(ctx.delays[0].delayTime.value, 0.02);

  // Wow (~0.55 Hz) & Flutter (~6.8 Hz) oscillators routed through depth GainNodes into delayTime
  const wowOsc = ctx.oscillators.find(o => Math.abs(o.frequency.value - 0.55) < 0.01);
  const flutterOsc = ctx.oscillators.find(o => Math.abs(o.frequency.value - 6.8) < 0.01);
  assert.ok(wowOsc && flutterOsc);
  const wowGain = wowOsc.targets[0];
  const flutterGain = flutterOsc.targets[0];
  assert.ok(wowGain.targets.includes(ctx.delays[0].delayTime));
  assert.ok(flutterGain.targets.includes(ctx.delays[0].delayTime));

  const expectedWow = Math.min(0.015, (0.003 + 1 * 0.022) / (2 * Math.PI * 0.55));
  const expectedFlutter = Math.min(0.015 - expectedWow, (0.0012 + 1 * 0.0048) / (2 * Math.PI * 6.8));
  assert.ok(Math.abs(wowGain.gain.value - expectedWow) < 1e-6);
  assert.ok(Math.abs(flutterGain.gain.value - expectedFlutter) < 1e-6);
  assert.ok(wowGain.gain.value + flutterGain.gain.value <= 0.015 + 1e-9);

  // Clean preset restores preservesPitch = true
  await handle.refreshEffects({ playbackRate: 1, nativeEffects: { enabled: false, preset: "clean" } });
  assert.equal(handle.audio.preservesPitch, true);
  assert.equal(handle.audio.mozPreservesPitch, true);
  assert.equal(handle.audio.webkitPreservesPitch, true);

  handle.destroy();
});

test("§3.1: #stopDynamicEffects tolerates throwing oscillator.stop() and clears automation without LF chirp on live switch", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/live.mp3");
  const oldTape = EffectsService.getPlaybackOptions({ preset: "old-tape", intensity: 1 });
  await handle.play({ playbackRate: oldTape.playbackRate, nativeEffects: oldTape.nativeEffects });

  // Simulate already-stopped oscillator throwing InvalidStateError on stop()
  ctx.oscillators[0].throwOnStop = true;

  const damaged = EffectsService.getPlaybackOptions({ preset: "damaged", intensity: 1 });
  await handle.refreshEffects({ playbackRate: damaged.playbackRate, nativeEffects: damaged.nativeEffects });

  // Old LFOs disconnected even though stop() threw
  assert.equal(ctx.oscillators[0].disconnected, true);
  // Active -> active transition must NOT slam lowpass to 22050 before targeting damaged cutoff
  const lowpass = ctx.filters.find(f => f.type === "lowpass" && f.frequency.calls.some(c => c.v === damaged.nativeEffects.lowpass));
  assert.ok(lowpass);
  const opsBeforeTarget = lowpass.frequency.calls.filter(c => c.op === "set").map(c => c.v);
  assert.equal(opsBeforeTarget.includes(22050), false);

  await handle.pause();
  assert.equal(handle.audio.preservesPitch, true);
  assert.equal(ctx.delays[0].delayTime.value, 0.02);
  handle.destroy();
});

test("§3.1: 4s pink-brown noise buffer has 64-sample loop crossfade, warmth peaking EQ, separate 50/100Hz hum bus, dropout dip, and stable seed", async () => {
  // Stable timbre seed omits authorityEpoch and playbackSeq
  const cmdA = buildCommandFromDeckState({ authorityEpoch: 1, playbackSeq: 4, seq: 4, cassetteId: "tape-1", trackId: "tr-1", status: "playing", offset: 0 });
  const cmdB = buildCommandFromDeckState({ authorityEpoch: 9, playbackSeq: 42, seq: 50, cassetteId: "tape-1", trackId: "tr-1", status: "playing", offset: 15 });
  const cmdOther = buildCommandFromDeckState({ authorityEpoch: 1, playbackSeq: 4, seq: 4, cassetteId: "tape-1", trackId: "tr-2", status: "playing", offset: 0 });
  assert.equal(cmdA.nativeEffects.seed, cmdB.nativeEffects.seed);
  assert.notEqual(cmdA.nativeEffects.seed, cmdOther.nativeEffects.seed);

  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/signal1.mp3");
  await handle.play({ playbackRate: cmdA.playbackRate, nativeEffects: cmdA.nativeEffects });
  const initialBuffer = ctx.bufferSources[0].buffer;
  assert.equal(initialBuffer.length, ctx.sampleRate * 4);
  const samples = initialBuffer.getChannelData(0);
  assert.ok(samples.every(s => s >= -1 && s <= 1));

  // Unchanged profile + same seed in refreshEffects does NOT regenerate noise or restart LFOs
  const oscCountBefore = ctx.oscillators.length;
  const srcCountBefore = ctx.bufferSources.length;
  await handle.refreshEffects({ playbackRate: cmdB.playbackRate, nativeEffects: cmdB.nativeEffects });
  assert.equal(ctx.oscillators.length, oscCountBefore);
  assert.equal(ctx.bufferSources.length, srcCountBefore);

  // Switch to ruined -> builds separate 50/100Hz hum bus into masterGain (bypassing dropoutGain & noiseHighpass)
  const ruined = EffectsService.getPlaybackOptions({ preset: "ruined", intensity: 1 });
  assert.ok(ruined.nativeEffects.hum > 0);
  assert.equal(getEffectPreset("old-tape").hum ?? 0, 0);
  await handle.refreshEffects({ playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });

  const humOsc50 = ctx.oscillators.find(o => o.frequency.value === 50);
  const humOsc100 = ctx.oscillators.find(o => o.frequency.value === 100);
  assert.ok(humOsc50 && humOsc100);
  const humDestGain = humOsc50.targets[0].targets[0];
  assert.equal(humDestGain.targets.length, 1);
  assert.equal(humDestGain.targets[0], ctx.gains[0]); // masterGain is created first in #createAudioGraph

  // Warmth peaking EQ present
  const warmth = ctx.filters.find(f => f.type === "peaking");
  assert.ok(warmth);
  assert.equal(warmth.frequency.value, 160);
  assert.equal(warmth.Q.value, 0.75);
  assert.equal(warmth.gain.value, 1.4);

  // Simulate dropout interval with guaranteed dropout trigger & verify lowpass dip >= 140 Hz
  const dropoutRuined = { ...ruined.nativeEffects, dropout: 0.98 };
  await handle.refreshEffects({ playbackRate: ruined.playbackRate, nativeEffects: dropoutRuined });
  const lowpass = ctx.filters.find(f => f.type === "lowpass" && f.frequency.calls.some(c => c.v === ruined.nativeEffects.lowpass));
  lowpass.frequency.calls.length = 0;
  for (let i = 0; i < 10; i += 1) {
    for (const timer of [...intervals]) timer.cb();
  }
  const ramps = lowpass.frequency.calls.filter(c => c.op === "ramp");
  assert.ok(ramps.length >= 2, "dropout timer must dip and recover lowpass frequency");
  assert.ok(ramps.every(c => c.v >= 140), "lowpass dropout dip must remain >= 140 Hz");
  assert.ok(ramps[0].v < ramps[1].v, "lowpass must dip first then recover upward");

  handle.destroy();
});

// ---------------- §3.2 GPU & ASSET INVARIANTS ----------------

test("§3.2: widget.css shadow moves off cassette-layer to base, hidden rule exists, and WebP assets preserve alpha/bounds", () => {
  const cssText = fs.readFileSync(path.resolve("styles/widget.css"), "utf8");
  assert.match(cssText, /\.cd-widget\s+\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(cssText, /\.cd-player-shell__cassette-base\s*\{[^}]*filter:\s*drop-shadow/s);
  const layerBlock = cssText.match(/\.cd-player-shell__cassette-layer\s*\{[^}]*\}/s)?.[0] ?? "";
  assert.doesNotMatch(layerBlock, /drop-shadow/);
  assert.match(cssText, /\.cd-widget:not\(\.is-debug\):not\(\.is-calibrating\)\s*\.cd-debug-label/);

  const readWebp = (filePath) => {
    const buf = fs.readFileSync(filePath);
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return {
        alpha: Boolean(buf[20] & 0x10),
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
      };
    }
    return { alpha: false, width: 0, height: 0 };
  };

  const lidInfo = readWebp(path.resolve("assets/ui/player-v2/player-lid.webp"));
  assert.deepEqual(lidInfo, { alpha: true, width: 778, height: 465 });

  const btnDir = path.resolve("assets/ui/player-v2/buttons");
  const files = fs.readdirSync(btnDir).filter(f => f.endsWith(".webp"));
  assert.equal(files.length, 16);
  for (const file of files) {
    const info = readWebp(path.join(btnDir, file));
    assert.equal(info.alpha, true, `${file} must keep alpha`);
    assert.equal(info.width, 240, `${file} width must be 240`);
    assert.ok(info.height > 100 && info.height < 200, `${file} proportional height`);
  }
});

// ---------------- §3.3 CONTROLLERS & PATCH BOUNDARY ----------------

test("§3.3: hardened pointer controllers support re-attach, cancel/blur/lostcapture, defer active until persistence resolves, and avoid recursion", async () => {
  let savedPos = null;
  let endNotifications = 0;
  let resolveSave;
  const element = createEl("DIV");
  const handleA = element.append(createEl("DIV", { attrs: { "data-cd-drag-handle": "" } }));
  const btn = handleA.append(createEl("BUTTON"));
  const transcript = handleA.append(createEl("DIV", { attrs: { "data-cd-transcript": "" } }));
  const handleB = element.append(createEl("DIV", { attrs: { "data-cd-drag-handle": "", "data-cd-ticker": "" } }));

  const drag = new WidgetDragController({
    getElement: () => element,
    isRendered: () => true,
    savePosition: async pos => new Promise(resolve => { resolveSave = () => { savedPos = pos; resolve(); }; }),
    onInteractionEnd: () => { endNotifications += 1; drag.detach(); }
  });

  drag.attach();
  assert.equal(handleA.getListenerCount("pointerdown"), 1);
  assert.equal(handleB.getListenerCount("pointerdown"), 1);

  // Re-attaching must clean up old listeners on handleA and not trigger recursion
  drag.attach();
  assert.equal(handleA.getListenerCount("pointerdown"), 1);
  assert.equal(endNotifications, 0);

  // Ignores clicks originating inside buttons or transcript
  handleA.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 50, target: btn });
  assert.equal(drag.active, false);
  handleA.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 50, target: transcript });
  assert.equal(drag.active, false);

  // Multi-handle drag starts on second handle (ticker)
  handleB.dispatch("pointerdown", { button: 0, pointerId: 7, clientX: 50, clientY: 50, target: handleB });
  assert.equal(drag.active, true);
  docReg.dispatch("pointermove", { pointerId: 7, clientX: 90, clientY: 80 });
  const endPromise = Promise.resolve([...documentListeners.get("pointerup")][0]({ type: "pointerup", pointerId: 7 }));
  // Active remains true while async save is in flight
  assert.equal(drag.active, true);
  assert.equal(endNotifications, 0);
  resolveSave();
  await endPromise;
  assert.equal(drag.active, false);
  assert.equal(endNotifications, 1);
  assert.ok(savedPos !== null);

  // Blur / lostpointercapture end active resize & calibration cleanly without leftover document listeners
  let resizeEndCount = 0;
  const resizeHandle = element.append(createEl("BUTTON", { attrs: { "data-cd-resize-handle": "" } }));
  const resize = new WidgetResizeController({
    getElement: () => element,
    isRendered: () => true,
    saveSize: async () => {},
    savePosition: async () => {},
    onInteractionEnd: () => { resizeEndCount += 1; }
  });
  resize.attach();
  resizeHandle.dispatch("pointerdown", { button: 0, pointerId: 3, clientX: 100 });
  assert.equal(resize.active, true);
  await winReg.dispatch("blur", {});
  assert.equal(resize.active, false);
  assert.equal(resizeEndCount, 1);
  assert.equal(documentListeners.get("pointermove")?.size ?? 0, 0);

  // Volume pointercancel rolls back preview instead of committing new value
  const volTrack = element.append(createEl("DIV", { attrs: { "data-cd-volume-track": "" }, rect: { left: 0, top: 0, width: 20, height: 100 } }));
  volTrack.append(createEl("SPAN", { attrs: { "data-cd-volume-thumb": "" } }));
  const previews = [];
  let volumeCommits = 0;
  const volume = new WidgetVolumeController({
    getElement: () => element,
    getDeckState: () => ({ volume: 0.8 }),
    previewVolume: g => previews.push(g),
    transportVolume: async () => { volumeCommits += 1; return { ok: true }; },
    onInteractionEnd: () => {}
  });
  volume.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 9, clientY: 50 });
  assert.equal(volume.active, true);
  await docReg.dispatch("pointercancel", { pointerId: 9 });
  assert.equal(volume.active, false);
  assert.equal(volumeCommits, 0);
  assert.equal(previews.at(-1), volumePercentToGain(volumeGainToPercent(0.8)));

  // Calibration lostpointercapture ends cleanly
  let calEnds = 0;
  const calShell = element.append(createEl("DIV", { classes: ["cd-player-shell"], rect: { left: 0, top: 0, width: 1000, height: 500 } }));
  const zone = calShell.append(createEl("DIV", { attrs: { "data-cd-cal-zone": "buttonPlay" }, rect: { left: 100, top: 100, width: 100, height: 50 } }));
  const cal = new WidgetCalibrationController({
    getElement: () => element,
    canEdit: () => true,
    getCanvas: () => ({ width: 1434, height: 887 }),
    saveArea: async () => {},
    onInteractionEnd: () => { calEnds += 1; }
  });
  cal.attach();
  zone.dispatch("pointerdown", { button: 0, pointerId: 11, clientX: 110, clientY: 110 });
  assert.equal(cal.active, true);
  await zone.dispatch("lostpointercapture", { pointerId: 11 });
  assert.equal(cal.active, false);
  assert.equal(calEnds, 1);
});

test("§3.3: WidgetActionController pulses REW/FWD immediately (0ms) and debounces 10s vs 30s transport RPC", () => {
  const root = createEl("DIV");
  const fwd = root.append(createEl("BUTTON", { attrs: { "data-action": "transport-seek-forward" } }));
  const pulses = [];
  const transports = [];
  const controller = new WidgetActionController({
    getElement: () => root,
    callbacks: {
      pulseMomentary: (id, duration) => pulses.push({ id, duration }),
      transport: (action, opts) => transports.push({ action, seconds: opts.seconds })
    }
  });
  controller.attach();

  // Single click: immediate momentary pulse, transport waits 190ms for 10s
  root.dispatch("click", { target: fwd });
  assert.deepEqual(pulses, [{ id: "forward", duration: 520 }]);
  assert.equal(transports.length, 0);
  const [singleTimer] = timers;
  assert.equal(singleTimer.delay, 190);
  timers.delete(singleTimer);
  singleTimer.cb();
  assert.deepEqual(transports, [{ action: "seekForward", seconds: 10 }]);

  // Double click: immediate pulse on both clicks, single 30s transport RPC
  pulses.length = 0;
  transports.length = 0;
  root.dispatch("click", { target: fwd });
  assert.equal(timers.size, 1);
  root.dispatch("click", { target: fwd });
  assert.equal(pulses.length, 2);
  assert.equal(timers.size, 0);
  assert.deepEqual(transports, [{ action: "seekForward", seconds: 30 }]);

  controller.detach();
});

test("§3.3: CassetteWidget patches state without ApplicationV2 re-render, preserves reels, defers structural render while interacting, and guards close races", async () => {
  let dom = buildWidgetDomTree();
  renderBehavior = async (app) => {
    app.element = dom.appRoot;
    app.rendered = true;
    await app._onRender({}, {});
    return app;
  };

  const widget = await openWidget({ force: true, silent: true });
  assert.equal(renderCounter, 1);
  assert.equal(createdImages.length, Object.keys(BUTTON_ASSETS).length); // Pressed button images preloaded once
  const leftWheelRef = dom.wheelL;

  // Patch operations must NOT invoke super.render()
  settingsStore.deckState = { ...settingsStore.deckState, seq: 2, playbackSeq: 2, status: "playing", startedAt: 100000, lidOpen: false, volume: 0.6 };
  widget.cacheDeckState(settingsStore.deckState);
  assert.equal(renderCounter, 1);
  assert.equal(dom.appRoot.querySelectorAll(".cd-cassette-wheel")[0], leftWheelRef);
  assert.equal(dom.wheelL.classList.contains("is-spinning"), true);
  assert.equal(dom.lidClosed.hidden, false);
  assert.equal(dom.lidOpen.hidden, true);
  assert.equal(dom.drawer.inert, true);
  // Progress timer started when patching to playing
  assert.ok([...timers].some(t => t.delay === 200));

  // Lid open & drawer toggle use hidden / .is-open + inert with zero render()
  settingsStore.deckState = { ...settingsStore.deckState, seq: 3, status: "stopped", lidOpen: true };
  settingsStore.widgetState = { ...settingsStore.widgetState, browserOpen: true, debugOverlay: true };
  widget.cacheDeckState(settingsStore.deckState);
  assert.equal(renderCounter, 1);
  assert.equal(dom.lidOpen.hidden, false);
  assert.equal(dom.lidClosed.hidden, true);
  assert.equal(dom.drawer.classList.contains("is-open"), true);
  assert.equal(dom.drawer.inert, false);
  assert.equal(dom.widgetRoot.classList.contains("is-debug"), true);

  // Title-only library change patches without render(); adding cassette ID schedules structural render
  settingsStore.library = {
    revision: 2,
    cassettes: [{ ...settingsStore.library.cassettes[0], title: "Renamed Tape" }]
  };
  widget.refreshLibrary();
  assert.equal(renderCounter, 1);
  assert.equal(dom.row1.querySelector(".cd-widget-cassette__title").textContent, "Renamed Tape");

  // While dragging, structural requestRender() defers until drag ends
  dom.shell.dispatch("pointerdown", { button: 0, pointerId: 21, clientX: 50, clientY: 50, target: dom.shell });
  settingsStore.library = {
    revision: 3,
    cassettes: [
      ...settingsStore.library.cassettes,
      { id: "tape-2", title: "Second", access: "players", label: {}, effects: {}, tracks: [] }
    ]
  };
  widget.refreshLibrary();
  assert.equal(renderCounter, 1);
  await docReg.dispatch("pointerup", { pointerId: 21 });
  // Deferred render scheduled with delay: 0
  const flushTimer = [...timers].find(t => t.delay === 0);
  assert.ok(flushTimer);
  timers.delete(flushTimer);
  await flushTimer.cb();
  assert.equal(renderCounter, 2);

  // document.fonts.ready + loadingdone refit title cleanly; debounced resize clamps viewport
  fontsReadyResolve?.();
  await new Promise(resolve => setImmediate(resolve));
  winReg.dispatch("resize");
  const resizeTimer = [...timers].find(t => t.delay === 120);
  assert.ok(resizeTimer);
  timers.delete(resizeTimer);
  resizeTimer.cb();

  await closeWidget();
  assert.equal(getWidget(), null);

  // Open/close race: closeWidget during pending async render prevents late _onRender from attaching listeners
  let releaseOpen;
  let listenersAfterLateOnRender = null;
  let lateOnRenderCompleted = false;
  renderBehavior = async (app) => {
    await new Promise(resolve => { releaseOpen = resolve; });
    dom = buildWidgetDomTree();
    app.element = dom.appRoot;
    app.rendered = true;
    await app._onRender({}, {});
    lateOnRenderCompleted = true;
    listenersAfterLateOnRender = {
      resize: windowListeners.get("resize")?.size ?? 0,
      drag: dom.shell.getListenerCount("pointerdown"),
      vol: dom.volTrack.getListenerCount("pointerdown")
    };
    return app;
  };
  const openPromise = openWidget({ force: true, silent: true });
  const closePromise = closeWidget();
  releaseOpen();
  await openPromise;
  await closePromise;
  assert.equal(lateOnRenderCompleted, true);
  assert.deepEqual(listenersAfterLateOnRender, { resize: 0, drag: 0, vol: 0 });
  assert.equal(getWidget(), null);

  // Failed render resets widgetInstance cleanly
  renderBehavior = "throw";
  await assert.rejects(() => openWidget({ force: true, silent: true }), /render boom/);
  assert.equal(getWidget(), null);

  // toggleWidget opens cleanly again
  renderBehavior = async (app) => {
    dom = buildWidgetDomTree();
    app.element = dom.appRoot;
    app.rendered = true;
    await app._onRender({}, {});
    return app;
  };
  const opened = await toggleWidget();
  assert.ok(opened !== null);
  await toggleWidget();
  assert.equal(getWidget(), null);
});

test("§3.3 PR#6 regression: WidgetVolumeController applies pending newer deck volume after RPC settles and drops stale updates", async () => {
  const root = createEl("DIV");
  const volTrack = root.append(createEl("DIV", { attrs: { "data-cd-volume-track": "" }, rect: { left: 0, top: 0, width: 20, height: 100 } }));
  volTrack.append(createEl("SPAN", { attrs: { "data-cd-volume-thumb": "" } }));

  let deckState = { seq: 4, volume: 0.8 };
  let resolveRpc;
  const sentGains = [];
  let controller;
  let endCalls = 0;

  controller = new WidgetVolumeController({
    getElement: () => root,
    getDeckState: () => deckState,
    previewVolume: () => {},
    transportVolume: (gain) => {
      sentGains.push(gain);
      return new Promise((resolve) => { resolveRpc = resolve; });
    },
    onInteractionEnd: () => { endCalls += 1; }
  });
  controller.attach();

  // Drag to 60% (clientY = 40 -> 60%)
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 1, clientY: 50 });
  docReg.dispatch("pointermove", { pointerId: 1, clientY: 40 });
  const pointerUpPromise = docReg.dispatch("pointerup", { pointerId: 1 });
  assert.equal(controller.active, true);

  // Newer volume (seq: 6) arrives while seq: 5 commit is in flight; stale seq: 4 must be ignored after seq: 6
  const expectedNewerPercent = volumeGainToPercent(0.3);
  controller.syncFromDeckState({ seq: 6, volume: 0.3 });
  controller.syncFromDeckState({ seq: 4, volume: 0.9 });
  assert.equal(volTrack.dataset.volumeValue, "60");

  deckState = { seq: 6, volume: 0.3 };
  resolveRpc({ ok: true, command: { seq: 5, volume: sentGains[0] } });
  await pointerUpPromise;

  assert.equal(controller.active, false);
  assert.equal(endCalls, 1);
  assert.equal(controller.getUiPercent(), expectedNewerPercent);
  assert.equal(Number(volTrack.dataset.volumeValue), expectedNewerPercent);

  // Next keyboard step operates from the reconciled percent, not the stale 60%
  const keyPromise = volTrack.dispatch("keydown", { key: "ArrowUp" });
  resolveRpc({ ok: true, command: { seq: 7, volume: sentGains[1] } });
  await keyPromise;
  assert.equal(controller.getUiPercent(), Math.min(100, expectedNewerPercent + 5));

  // Stale seq: 4 must NOT override committed seq: 5
  deckState = { seq: 5, volume: 0.6 };
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 2, clientY: 40 });
  const up2 = docReg.dispatch("pointerup", { pointerId: 2 });
  controller.syncFromDeckState({ seq: 4, volume: 0.1 });
  resolveRpc({ ok: true, command: { seq: 5, volume: 0.6 } });
  await up2;
  assert.equal(controller.getUiPercent(), 60);
  controller.detach();

  // Cancelled drag with newer pending volume converges to newer pending volume + preview
  const previews = [];
  const cancelCtrl = new WidgetVolumeController({
    getElement: () => root,
    getDeckState: () => ({ seq: 10, volume: 0.8 }),
    previewVolume: (g) => previews.push(g),
    transportVolume: async () => ({ ok: true })
  });
  cancelCtrl.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 3, clientY: 50 });
  cancelCtrl.syncFromDeckState({ seq: 11, volume: 0.25 });
  await docReg.dispatch("pointercancel", { pointerId: 3 });
  const expectedCancelPercent = volumeGainToPercent(0.25);
  assert.equal(cancelCtrl.getUiPercent(), expectedCancelPercent);
  assert.equal(previews.at(-1), volumePercentToGain(expectedCancelPercent));
});

test("§3.1 PR#6 regression: play mutes during buffering/rejection, shuttle preserves LFO phase, and cue cleans up", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/shuttle.mp3");
  const ruined = EffectsService.getPlaybackOptions({ preset: "ruined", intensity: 1 });
  await handle.play({ volume: 0.8, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });

  const masterGain = ctx.gains[0];
  assert.equal(masterGain.gain.value, 0.8);
  const initialOscillators = [...ctx.oscillators];
  assert.ok(initialOscillators.length >= 4);

  // Shuttle preview mutes main output without stopping or disconnecting LFOs
  let midScanGain = null;
  nextAudioPlay = (el) => {
    if (el !== handle.audio) midScanGain = masterGain.gain.value;
    return Promise.resolve();
  };
  const shuttleRes = await handle.shuttlePreview({ fromOffset: 10, toOffset: 25, durationMs: 80, volume: 0.8, playbackRate: ruined.playbackRate });
  assert.equal(shuttleRes.previewed, true);
  assert.equal(midScanGain, 0);
  assert.equal(masterGain.gain.value, 0);
  assert.ok(initialOscillators.every(o => !o.stopped && !o.disconnected));

  // Re-play with identical profile keeps output muted during buffering & preserves exact same LFO instances
  let releasePlay;
  nextAudioPlay = () => new Promise((resolve) => { releasePlay = resolve; });
  const replay = handle.play({ offset: 25, volume: 0.7, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(masterGain.gain.value, 0);
  handle.setVolume(0.55);
  assert.equal(masterGain.gain.value, 0);
  releasePlay();
  await replay;
  assert.equal(masterGain.gain.value, 0.55);
  assert.equal(ctx.oscillators.length, initialOscillators.length);
  assert.ok(initialOscillators.every(o => !o.stopped && !o.disconnected));

  // Rejected play keeps output muted and stops dynamics
  nextAudioPlay = () => Promise.reject(new Error("decode failed"));
  await assert.rejects(() => handle.play({ offset: 30, volume: 0.7, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects }));
  assert.equal(masterGain.gain.value, 0);

  // Fresh play then cue() stops LFOs cleanly and mutes output
  nextAudioPlay = null;
  await handle.play({ offset: 30, volume: 0.7, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });
  await handle.cue({ offset: 5, volume: 0.7 });
  assert.equal(masterGain.gain.value, 0);
  assert.ok(ctx.oscillators.every(o => o.stopped && o.disconnected));

  handle.destroy();
});

test("§3.1 PR#6 regression: dropout skips cutoff boost below 140Hz and restores to profile target cutoff instead of mid-ramp value", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/dropout.mp3");

  // Manual lowpass 100 Hz (<= 140 Hz) must never be boosted to 140 Hz by dropout
  await handle.play({
    playbackRate: 1,
    nativeEffects: {
      enabled: true,
      preset: "old-tape",
      lowpass: 100,
      highpass: 20,
      noise: 0,
      saturation: 0,
      compression: 0,
      wowFlutter: 0,
      toneWobble: 0,
      dropout: 0.99,
      dropoutDepth: 0.5,
      dropoutHoldMs: 120
    }
  });
  const lowpassNode = ctx.filters.find(f => f.type === "lowpass" && f.frequency.calls.some(c => c.v === 100));
  lowpassNode.frequency.value = 100;
  lowpassNode.frequency.calls.length = 0;
  for (let i = 0; i < 10; i += 1) {
    for (const timer of [...intervals]) timer.cb();
  }
  assert.equal(lowpassNode.frequency.calls.length, 0);
  assert.equal(lowpassNode.frequency.value, 100);

  // Dropout occurring while lowpass cutoff.value is still ramping (3174 Hz toward 950 Hz) must recover to 950 Hz
  await handle.refreshEffects({
    playbackRate: 1,
    nativeEffects: {
      enabled: true,
      preset: "ruined",
      lowpass: 950,
      highpass: 200,
      noise: 0,
      saturation: 0,
      compression: 0,
      wowFlutter: 0,
      toneWobble: 0,
      dropout: 0.99,
      dropoutDepth: 0.5,
      dropoutHoldMs: 120
    }
  });
  lowpassNode.frequency.value = 3174;
  lowpassNode.frequency.calls.length = 0;
  for (let i = 0; i < 10; i += 1) {
    for (const timer of [...intervals]) timer.cb();
  }
  const ramps = lowpassNode.frequency.calls.filter(c => c.op === "ramp");
  assert.ok(ramps.length >= 2);
  assert.ok(ramps[0].v < 950 && ramps[0].v >= 140);
  assert.equal(ramps.at(-1).v, 950);

  handle.destroy();
});

// ---------------- PR #6 SECOND CODERABBIT REVIEW REGRESSIONS ----------------

test("PR#6 r2 regression: reel spin keeps 1650ms default and preserves duration/direction across pause", async () => {
  assert.equal(resolveReelSpin(null, { status: "paused" }).durationMs, 1650);
  assert.equal(resolveReelSpin(null, { status: "stopped" }).durationMs, 1650);

  const dom = buildWidgetDomTree();
  renderBehavior = async (app) => {
    app.element = dom.appRoot;
    app.rendered = true;
    await app._onRender({}, {});
    return app;
  };
  const widget = await openWidget({ force: true, silent: true });

  const origGetRuntime = AudioEngine.getRuntimeState.bind(AudioEngine);
  let fakeRuntime = { command: null, playing: false };
  AudioEngine.getRuntimeState = () => fakeRuntime;
  try {
    // Playing -> paused keeps 1650ms
    settingsStore.deckState = { ...settingsStore.deckState, seq: 10, status: "playing", lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.wheelL.classList.contains("is-spinning"), true);
    assert.equal(dom.wheelL.style.getPropertyValue("--cd-wheel-duration"), "1650ms");
    assert.equal(dom.wheelL.classList.contains("is-forward"), true);

    settingsStore.deckState = { ...settingsStore.deckState, seq: 11, status: "paused", lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.wheelL.classList.contains("is-spinning"), false);
    assert.equal(dom.wheelL.style.getPropertyValue("--cd-wheel-duration"), "1650ms");

    // seekBackward shuttle -> paused preserves is-fast, is-backward, 260ms
    const nowPerf = performance.now();
    fakeRuntime = {
      playing: false,
      command: {
        action: "seek",
        clickAction: "seekBackward",
        status: "paused",
        receivedAtPerf: nowPerf,
        transportDelayMs: 500,
        anchorAt: Date.now() + 500
      }
    };
    settingsStore.deckState = { ...settingsStore.deckState, seq: 12, status: "paused", lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.wheelL.classList.contains("is-spinning"), true);
    assert.equal(dom.wheelL.classList.contains("is-fast"), true);
    assert.equal(dom.wheelL.classList.contains("is-backward"), true);
    assert.equal(dom.wheelL.style.getPropertyValue("--cd-wheel-duration"), "260ms");

    fakeRuntime = { command: null, playing: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.wheelL.classList.contains("is-spinning"), false);
    assert.equal(dom.wheelL.classList.contains("is-fast"), true);
    assert.equal(dom.wheelL.classList.contains("is-backward"), true);
    assert.equal(dom.wheelL.style.getPropertyValue("--cd-wheel-duration"), "260ms");

    // Resuming playback restores 1650ms and forward normal speed
    settingsStore.deckState = { ...settingsStore.deckState, seq: 13, status: "playing", lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.wheelL.classList.contains("is-spinning"), true);
    assert.equal(dom.wheelL.classList.contains("is-fast"), false);
    assert.equal(dom.wheelL.classList.contains("is-backward"), false);
    assert.equal(dom.wheelL.classList.contains("is-forward"), true);
    assert.equal(dom.wheelL.style.getPropertyValue("--cd-wheel-duration"), "1650ms");
  } finally {
    AudioEngine.getRuntimeState = origGetRuntime;
  }
});

test("PR#6 r2 regression: setVolume during shuttle/pause/cue keeps masterGain muted on ruined tape until play", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/ruined-mute.mp3");
  const ruined = EffectsService.getPlaybackOptions({ preset: "ruined", intensity: 1 });
  await handle.play({ volume: 0.8, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });

  const masterGain = ctx.gains[0];
  assert.equal(masterGain.gain.value, 0.8);

  let midScanVolumeChangedGain = null;
  nextAudioPlay = (el) => {
    if (el !== handle.audio) {
      handle.setVolume(0.45);
      midScanVolumeChangedGain = masterGain.gain.value;
    }
    return Promise.resolve();
  };
  const shuttleRes = await handle.shuttlePreview({
    fromOffset: 5,
    toOffset: 20,
    durationMs: 80,
    volume: 0.8,
    playbackRate: ruined.playbackRate
  });
  assert.equal(shuttleRes.previewed, true);
  assert.equal(handle.volume, 0.45);
  assert.equal(midScanVolumeChangedGain, 0);
  assert.equal(masterGain.gain.value, 0);

  // Immediately post-scan setVolume keeps output muted
  handle.setVolume(0.6);
  assert.equal(handle.volume, 0.6);
  assert.equal(masterGain.gain.value, 0);

  // Subsequent play unmutes to target volume
  nextAudioPlay = null;
  await handle.play({ offset: 20, volume: 0.6, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });
  assert.equal(masterGain.gain.value, 0.6);

  // Pause & cue keep output muted on setVolume
  await handle.pause();
  handle.setVolume(0.35);
  assert.equal(handle.volume, 0.35);
  assert.equal(masterGain.gain.value, 0);

  await handle.play({ offset: 20, volume: 0.35, playbackRate: ruined.playbackRate, nativeEffects: ruined.nativeEffects });
  assert.equal(masterGain.gain.value, 0.35);
  await handle.cue({ offset: 12, volume: 0.35 });
  handle.setVolume(0.75);
  assert.equal(handle.volume, 0.75);
  assert.equal(masterGain.gain.value, 0);

  handle.destroy();
});

test("PR#6 r2 regression: wet-graph preserves filter frequencies on pause and snaps targets while muted", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/unreadable-snap.mp3");
  const unreadable = EffectsService.getPlaybackOptions({ preset: "unreadable", intensity: 1 });
  const targetLp = unreadable.nativeEffects.lowpass;
  const targetHp = unreadable.nativeEffects.highpass;
  await handle.play({ volume: 0.8, playbackRate: unreadable.playbackRate, fadeInMs: 0, nativeEffects: unreadable.nativeEffects });

  const lowpassNode = ctx.filters.find(f => f.type === "lowpass" && f.frequency.calls.some(c => c.v === targetLp));
  const highpassNode = ctx.filters.find(f => f.type === "highpass" && f.frequency.calls.some(c => c.v === targetHp));
  assert.ok(lowpassNode && highpassNode);
  // First play snaps immediately while muted
  assert.ok(lowpassNode.frequency.calls.some(c => c.op === "set" && c.v === targetLp));
  assert.ok(highpassNode.frequency.calls.some(c => c.op === "set" && c.v === targetHp));

  // Simulate pause mid-dropout: must preserve current frequencies, NOT slam to 22050/10
  lowpassNode.frequency.value = 300;
  highpassNode.frequency.value = 260;
  lowpassNode.frequency.calls.length = 0;
  highpassNode.frequency.calls.length = 0;
  await handle.pause();
  assert.equal(lowpassNode.frequency.value, 300);
  assert.equal(highpassNode.frequency.value, 260);
  assert.equal(lowpassNode.frequency.calls.some(c => c.v === 22050), false);
  assert.equal(highpassNode.frequency.calls.some(c => c.v === 10), false);

  // Resume with fadeInMs: 0 snaps immediately to profile target while muted (no setTargetAtTime)
  lowpassNode.frequency.calls.length = 0;
  highpassNode.frequency.calls.length = 0;
  await handle.play({ volume: 0.8, playbackRate: unreadable.playbackRate, fadeInMs: 0, nativeEffects: unreadable.nativeEffects });
  assert.ok(lowpassNode.frequency.calls.some(c => c.op === "set" && c.v === targetLp));
  assert.equal(lowpassNode.frequency.calls.some(c => c.op === "target"), false);
  assert.ok(highpassNode.frequency.calls.some(c => c.op === "set" && c.v === targetHp));
  assert.equal(highpassNode.frequency.calls.some(c => c.op === "target"), false);

  // Live refreshEffects while playing (unmuted) still ramps via setTargetAtTime
  const oldTape = EffectsService.getPlaybackOptions({ preset: "old-tape", intensity: 1 });
  lowpassNode.frequency.calls.length = 0;
  await handle.refreshEffects({ playbackRate: oldTape.playbackRate, nativeEffects: oldTape.nativeEffects });
  assert.ok(lowpassNode.frequency.calls.some(c => c.op === "target" && c.v === oldTape.nativeEffects.lowpass));

  // Dry bypass explicitly resets filters to neutral 22050/10
  await handle.refreshEffects({ playbackRate: 1, nativeEffects: null });
  assert.equal(lowpassNode.frequency.value, 22050);
  assert.equal(highpassNode.frequency.value, 10);

  // Resuming wet from dry bypass snaps immediately back to unreadable target while muted
  await handle.pause();
  lowpassNode.frequency.calls.length = 0;
  highpassNode.frequency.calls.length = 0;
  await handle.play({ volume: 0.8, playbackRate: unreadable.playbackRate, fadeInMs: 0, nativeEffects: unreadable.nativeEffects });
  assert.equal(lowpassNode.frequency.value, targetLp);
  assert.ok(lowpassNode.frequency.calls.some(c => c.op === "set" && c.v === targetLp));
  assert.equal(lowpassNode.frequency.calls.some(c => c.op === "target"), false);
  assert.ok(highpassNode.frequency.calls.some(c => c.op === "set" && c.v === targetHp));

  handle.destroy();
});

test("PR#6 r2 regression: dropout skips filter automation when dip >= startFreq and retries failed noise source", async () => {
  const ctx = getSharedAudioContext();
  const handle = new NativeAudioHandle("audio/dropout-wobble.mp3");
  const profile = {
    enabled: true,
    preset: "old-tape",
    lowpass: 1000,
    highpass: 80,
    noise: 0.1,
    saturation: 0,
    compression: 0,
    wowFlutter: 0.5,
    toneWobble: 1,
    dropout: 1,
    dropoutDepth: 0.01,
    dropoutHoldMs: 0
  };

  // Fail createBufferSource once on first play
  const origCreateBufferSource = ctx.createBufferSource.bind(ctx);
  let failOnce = true;
  ctx.createBufferSource = () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("transient buffer source failure");
    }
    return origCreateBufferSource();
  };

  try {
    await handle.play({ playbackRate: 1, nativeEffects: profile });
    assert.equal(ctx.bufferSources.length, 0);
    const oscCountAfterFirstPlay = ctx.oscillators.length;
    assert.ok(oscCountAfterFirstPlay >= 2);

    // Dropout when wobble lowered cutoff to 947 Hz (dip ~994 Hz >= 947 Hz) must NOT open filter upward
    const lowpassNode = ctx.filters.find(f => f.type === "lowpass" && f.frequency.calls.some(c => c.v === 1000));
    const dropoutGain = ctx.gains.find(g => g.gain.calls.some(c => c.v === 1) && g !== ctx.gains[0] && g !== ctx.gains[1] && g !== ctx.gains[2]);
    assert.ok(lowpassNode && dropoutGain);
    lowpassNode.frequency.value = 947;
    lowpassNode.frequency.calls.length = 0;
    dropoutGain.gain.calls.length = 0;
    for (const timer of [...intervals]) {
      if (timer.delay === 180) timer.cb();
    }
    assert.equal(lowpassNode.frequency.calls.length, 0);
    assert.equal(lowpassNode.frequency.value, 947);
    assert.ok(dropoutGain.gain.calls.some(c => c.op === "ramp" && c.v < 1));

    // Retry noise creation on matching-profile refreshEffects without recreating running LFO oscillators
    await handle.refreshEffects({ playbackRate: 1, nativeEffects: profile });
    assert.equal(ctx.bufferSources.length, 1);
    assert.equal(ctx.oscillators.length, oscCountAfterFirstPlay);
  } finally {
    ctx.createBufferSource = origCreateBufferSource;
  }

  handle.destroy();
});

test("PR#6 r2 regression: volume detach/blur/lostcapture/reject handling and calibration cancel rollback", async () => {
  const root = createEl("DIV");
  const volTrack = root.append(createEl("DIV", { attrs: { "data-cd-volume-track": "" }, rect: { left: 0, top: 0, width: 20, height: 100 } }));
  volTrack.append(createEl("SPAN", { attrs: { "data-cd-volume-thumb": "" } }));

  // 1. detach() during drag with newer pending remote state restores & previews newer volume
  const previews = [];
  const detachCtrl = new WidgetVolumeController({
    getElement: () => root,
    getDeckState: () => ({ seq: 1, volume: 0.8 }),
    previewVolume: g => previews.push(g),
    transportVolume: async () => ({ ok: true })
  });
  detachCtrl.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 1, clientY: 80 });
  detachCtrl.syncFromDeckState({ seq: 2, volume: 0.25 });
  detachCtrl.detach();
  const expectedNewPct = volumeGainToPercent(0.25);
  assert.equal(detachCtrl.getUiPercent(), expectedNewPct);
  assert.equal(previews.at(-1), volumePercentToGain(expectedNewPct));

  // detach() without newer state falls back to startValue
  previews.length = 0;
  detachCtrl.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 2, clientY: 80 });
  detachCtrl.detach();
  assert.equal(detachCtrl.getUiPercent(), expectedNewPct);
  assert.equal(previews.at(-1), volumePercentToGain(expectedNewPct));

  // 2. blur and lostpointercapture cancel volume drag without committing
  let volCommits = 0;
  previews.length = 0;
  const cancelVol = new WidgetVolumeController({
    getElement: () => root,
    getDeckState: () => ({ seq: 5, volume: 0.8 }),
    previewVolume: g => previews.push(g),
    transportVolume: async () => { volCommits += 1; return { ok: true }; }
  });
  const startPct = volumeGainToPercent(0.8);
  cancelVol.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 3, clientY: 40 });
  await winReg.dispatch("blur", {});
  assert.equal(volCommits, 0);
  assert.equal(cancelVol.getUiPercent(), startPct);
  assert.equal(previews.at(-1), volumePercentToGain(startPct));

  volTrack.dispatch("pointerdown", { button: 0, pointerId: 4, clientY: 30 });
  await volTrack.dispatch("lostpointercapture", { pointerId: 4 });
  assert.equal(volCommits, 0);
  assert.equal(cancelVol.getUiPercent(), startPct);
  assert.equal(previews.at(-1), volumePercentToGain(startPct));
  cancelVol.detach();

  // 3. Pre-commit remote update survives rejected ({ ok: false }) RPC without flashing stale startValue
  let resolveRpc;
  let rejectRpc;
  previews.length = 0;
  let liveDeck = { seq: 10, volume: 0.8 };
  const rejectCtrl = new WidgetVolumeController({
    getElement: () => root,
    getDeckState: () => liveDeck,
    previewVolume: g => previews.push(g),
    transportVolume: () => new Promise((resolve, reject) => { resolveRpc = resolve; rejectRpc = reject; })
  });
  rejectCtrl.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 5, clientY: 40 });
  const upReject = docReg.dispatch("pointerup", { pointerId: 5 });
  // Wait: simulate pre-commit update before pointerup
  resolveRpc({ ok: true, command: { seq: 11, volume: 0.6 } });
  await upReject;

  previews.length = 0;
  liveDeck = { seq: 10, volume: 0.8 };
  const rejectCtrl2 = new WidgetVolumeController({
    getElement: () => root,
    getDeckState: () => liveDeck,
    previewVolume: g => previews.push(g),
    transportVolume: () => new Promise((resolve, reject) => { resolveRpc = resolve; rejectRpc = reject; })
  });
  rejectCtrl.detach();
  rejectCtrl2.attach();
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 6, clientY: 40 });
  rejectCtrl2.syncFromDeckState({ seq: 12, volume: 0.2 });
  const upFail = docReg.dispatch("pointerup", { pointerId: 6 });
  previews.length = 0;
  const expectedFailPct = volumeGainToPercent(0.2);
  resolveRpc({ ok: false, reason: "denied" });
  await upFail;
  assert.equal(rejectCtrl2.getUiPercent(), expectedFailPct);
  assert.equal(Number(volTrack.dataset.volumeValue), expectedFailPct);
  assert.deepEqual(previews, [volumePercentToGain(expectedFailPct)]);

  // Thrown RPC also converges to pre-commit newer state
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 7, clientY: 40 });
  rejectCtrl2.syncFromDeckState({ seq: 13, volume: 0.35 });
  const upThrow = docReg.dispatch("pointerup", { pointerId: 7 });
  previews.length = 0;
  const expectedThrowPct = volumeGainToPercent(0.35);
  rejectRpc(new Error("socket dropped"));
  await assert.rejects(() => upThrow, /socket dropped/);
  assert.equal(rejectCtrl2.getUiPercent(), expectedThrowPct);
  assert.equal(Number(volTrack.dataset.volumeValue), expectedThrowPct);
  assert.deepEqual(previews, [volumePercentToGain(expectedThrowPct)]);

  // Successful RPC without seq must NOT let pre-commit older/unknown state overwrite committed value
  volTrack.dispatch("pointerdown", { button: 0, pointerId: 8, clientY: 40 });
  rejectCtrl2.syncFromDeckState({ seq: 13, volume: 0.1 });
  const upOkNoSeq = docReg.dispatch("pointerup", { pointerId: 8 });
  resolveRpc({ ok: true });
  await upOkNoSeq;
  assert.equal(rejectCtrl2.getUiPercent(), 60);
  rejectCtrl2.detach();

  // 4. Calibration controller cancels on lostpointercapture, blur, pointercancel and commits on pointerup
  const calShell = root.append(createEl("DIV", { classes: ["cd-player-shell"], rect: { left: 0, top: 0, width: 1000, height: 500 } }));
  const zone = calShell.append(createEl("DIV", { attrs: { "data-cd-cal-zone": "buttonPlay" }, rect: { left: 100, top: 100, width: 100, height: 50 } }));
  zone.style.cssText = "left:10%;top:20%;";
  let calSaves = 0;
  const cal = new WidgetCalibrationController({
    getElement: () => root,
    canEdit: () => true,
    getCanvas: () => ({ width: 1434, height: 887 }),
    saveArea: async () => { calSaves += 1; }
  });
  cal.attach();
  for (const [evType, target] of [["lostpointercapture", zone], ["blur", null], ["pointercancel", null]]) {
    zone.dispatch("pointerdown", { button: 0, pointerId: 15, clientX: 110, clientY: 110 });
    docReg.dispatch("pointermove", { pointerId: 15, clientX: 250, clientY: 200 });
    assert.notEqual(zone.style.cssText, "left:10%;top:20%;");
    if (evType === "blur") await winReg.dispatch("blur", {});
    else if (target) await target.dispatch(evType, { pointerId: 15 });
    else await docReg.dispatch(evType, { pointerId: 15 });
    assert.equal(calSaves, 0);
    assert.equal(zone.style.cssText, "left:10%;top:20%;");
    assert.equal(cal.active, false);
  }
  zone.dispatch("pointerdown", { button: 0, pointerId: 16, clientX: 110, clientY: 110 });
  await docReg.dispatch("pointerup", { pointerId: 16 });
  assert.equal(calSaves, 1);
  cal.detach();
});

test("PR#6 r2 regression: CassetteWidget ignores pointerdown while render is in flight and resumes afterward", async () => {
  const dom = buildWidgetDomTree();
  let releaseRender;
  renderBehavior = async (app) => {
    app.element = dom.appRoot;
    app.rendered = true;
    await app._onRender({}, {});
    return app;
  };
  const widget = await openWidget({ force: true, silent: true });

  // Start an async render; gestures on old DOM while render is pending must be ignored
  renderBehavior = async (app) => {
    await new Promise(resolve => { releaseRender = resolve; });
    app.element = dom.appRoot;
    app.rendered = true;
    await app._onRender({}, {});
    return app;
  };
  const pendingRender = widget.render({ force: true });
  dom.shell.dispatch("pointerdown", { button: 0, pointerId: 30, clientX: 50, clientY: 50, target: dom.shell });
  dom.resizeHandle.dispatch("pointerdown", { button: 0, pointerId: 31, clientX: 100 });
  dom.volTrack.dispatch("pointerdown", { button: 0, pointerId: 32, clientY: 50 });
  assert.equal(dom.appRoot.classList.contains("is-dragging"), false);
  assert.equal(dom.appRoot.classList.contains("is-resizing"), false);
  assert.equal(dom.volTrack.classList.contains("is-dragging"), false);
  assert.equal(documentListeners.get("pointermove")?.size ?? 0, 0);

  releaseRender();
  await pendingRender;

  // Gestures work again after render resolves
  dom.shell.dispatch("pointerdown", { button: 0, pointerId: 33, clientX: 50, clientY: 50, target: dom.shell });
  assert.equal(dom.appRoot.classList.contains("is-dragging"), true);
  await docReg.dispatch("pointerup", { pointerId: 33 });
  assert.equal(dom.appRoot.classList.contains("is-dragging"), false);

  // Gestures also work again after a rejected render
  renderBehavior = "throw";
  await assert.rejects(() => widget.render({ force: true }), /render boom/);
  dom.volTrack.dispatch("pointerdown", { button: 0, pointerId: 34, clientY: 50 });
  assert.equal(dom.volTrack.classList.contains("is-dragging"), true);
  await docReg.dispatch("pointercancel", { pointerId: 34 });
  assert.equal(dom.volTrack.classList.contains("is-dragging"), false);
});
