import fs from "node:fs";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

const hookHandlers = new Map();
const keybindings = new Map();
const notifications = [];
let controlsRenderCalls = 0;
let confirmAnswer = true;
let lastFilePickerOptions = null;
let sharedCloseCalls = 0;
const settingsStore = {};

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
    maxHeight: "",
    fontSize: "",
    cssText: "",
    setProperty(k, v) { props.set(k, String(v)); },
    getPropertyValue(k) { return props.get(k) ?? ""; },
    removeProperty(k) { props.delete(k); }
  };
}

function camelKey(attr) {
  return attr.startsWith("data-") ? attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : "";
}

function matchesAtom(el, atom) {
  if (!el || !atom) return false;
  const attrMatches = [...atom.matchAll(/\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g)];
  const remainder = atom.replace(/\[[^\]]+\]/g, "");
  const classes = [...remainder.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
  const tag = remainder.replace(/\.[a-zA-Z0-9_-]+/g, "");
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  for (const cls of classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const [, key, val] of attrMatches) {
    if (key === "name") {
      if (el.name !== val && el.getAttribute("name") !== val) return false;
      continue;
    }
    const actual = el.getAttribute(key);
    const ds = el.dataset[camelKey(key)];
    if (val === undefined) {
      if (actual === null && ds === undefined) return false;
    } else if (actual !== val && ds !== val) {
      return false;
    }
  }
  return true;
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

function matchesSimple(el, selector) {
  if (!el || !selector) return false;
  return selector.split(",").map(s => s.trim()).filter(Boolean).some(part => matchesCompound(el, part));
}

function createEl(tag = "DIV", { classes = [], attrs = {}, text = "", value = "", name = "", checked = false, rect = { left: 10, top: 20, right: 440, bottom: 286, width: 430, height: 266 } } = {}) {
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
    name: name || attrs.name || "",
    value,
    checked,
    disabled: false,
    hidden: false,
    inert: false,
    title: "",
    alt: "",
    textContent: text,
    isConnected: true,
    children,
    parentElement: null,
    classList: createClassList(),
    style: createStyle(),
    dataset,
    _rect: rect,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    async dispatch(type, event = {}) {
      const ev = { type, currentTarget: el, target: el, preventDefault() {}, stopPropagation() {}, ...event };
      await Promise.all([...(listeners.get(type) ?? [])].map(fn => fn(ev)));
      // Minimal bubbling for form input/change/click tests
      if (event.bubbles) {
        let parent = el.parentElement;
        while (parent) {
          await parent.dispatch(type, { ...ev, currentTarget: parent, target: el, bubbles: false });
          parent = parent.parentElement;
        }
      }
      return ev;
    },
    setAttribute(k, v) {
      attributes.set(k, String(v));
      const ck = camelKey(k);
      if (ck) dataset[ck] = String(v);
    },
    removeAttribute(k) {
      attributes.delete(k);
      const ck = camelKey(k);
      if (ck) delete dataset[ck];
    },
    getAttribute(k) { return attributes.get(k) ?? null; },
    hasAttribute(k) { return attributes.has(k); },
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

class FakeApplicationV2 {
  static DEFAULT_OPTIONS = {};
  static PARTS = {};
  rendered = false;
  element = null;
  lastContext = null;
  async render() {
    this.lastContext = await this._prepareContext({});
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  }
  async _prepareContext() { return {}; }
  async _onRender() {}
  async close() {
    await this._preClose?.({});
    this.rendered = false;
  }
  async _preClose() {}
  _updatePosition() {}
  setPosition() {}
  bringToFront() {}
}

class FakeFormData {
  #entries = new Map();
  constructor(form) {
    for (const node of form.querySelectorAll("input, select, textarea")) {
      if (!node.name) continue;
      if (node.type === "checkbox") {
        if (node.checked) this.#entries.set(node.name, "on");
      } else {
        this.#entries.set(node.name, node.value ?? "");
      }
    }
  }
  get(key) {
    return this.#entries.has(key) ? this.#entries.get(key) : null;
  }
}

function createFakeAudioContext() {
  return {
    state: "running",
    async close() { sharedCloseCalls += 1; this.state = "closed"; }
  };
}

let fontWidthScale = 10;

function resetEnv() {
  hookHandlers.clear();
  keybindings.clear();
  notifications.length = 0;
  controlsRenderCalls = 0;
  confirmAnswer = true;
  lastFilePickerOptions = null;
  sharedCloseCalls = 0;
  fontWidthScale = 10;

  Object.assign(settingsStore, {
    effectsEnabled: true,
    fadeMs: 0,
    deckClickSfx: true,
    personalVolume: 1,
    personalMute: false,
    preloadStrategy: "none",
    syncPulseInterval: 0,
    transportSfx: { volume: 0.7, fallbackSynth: true, actions: {} },
    playerLayoutOverride: {},
    permissions: {
      schemaVersion: 3,
      defaultPlayer: {
        openWidget: true,
        browseUnlocked: true,
        selectCassette: true,
        play: false, pause: false, stop: false, seek: false, next: false, previous: false, eject: false, volume: false
      },
      users: {}
    },
    widgetState: { browserOpen: false, debugOverlay: false, calibrationMode: false },
    deckState: {
      authorityUserId: "gm",
      seq: 1,
      playbackSeq: 1,
      revision: 1,
      status: "stopped",
      lidOpen: false,
      cassetteId: "tape-1",
      trackId: "tr-1",
      trackPath: "audio/a.mp3",
      volume: 0.8
    },
    library: {
      schemaVersion: 4,
      revision: 1,
      updatedAt: 1000,
      cassettes: [
        {
          id: "tape-1",
          title: "Alpha Tape",
          description: "",
          discovered: true,
          sort: 10,
          access: { mode: "unlocked", users: [], roles: [] },
          effects: { preset: "old-tape", intensity: 1 },
          label: { font: "" },
          tracks: [
            { id: "tr-1", title: "Short Track", path: "audio/a.mp3", duration: 60, transcript: "Visible transcript", tags: [] },
            { id: "tr-2", title: "Second Track", path: "audio/b.mp3", duration: 90, transcript: "", tags: [] }
          ]
        },
        {
          id: "tape-secret",
          title: "GM Secret",
          description: "",
          discovered: false,
          sort: 20,
          access: { mode: "locked", users: [], roles: [] },
          effects: { preset: "ruined", intensity: 2 },
          label: { font: "" },
          tracks: [
            { id: "tr-s1", title: "Classified", path: "audio/secret.mp3", duration: 30, transcript: "TOP SECRET INTEL", tags: [] }
          ]
        }
      ]
    }
  });

  const gm = { id: "gm", name: "GM", active: true, isGM: true, role: 4 };
  const player = { id: "p1", name: "Alice", active: true, isGM: false, role: 1 };

  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    setTimeout: (cb) => ({ cb }),
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame() {}
  };
  globalThis.document = {
    activeElement: null,
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
    fonts: { ready: Promise.resolve(), addEventListener() {}, removeEventListener() {} },
    createElement(tag) {
      if (tag === "canvas") {
        return { getContext: () => ({ font: "", measureText: txt => ({ width: String(txt).length * fontWidthScale }) }) };
      }
      return createEl(tag);
    }
  };
  globalThis.getComputedStyle = () => ({ font: "700 11px Courier New", fontFamily: "Courier New", fontWeight: "700", fontSize: "11px" });
  globalThis.CSS = { escape: v => String(v) };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.FormData = FakeFormData;
  globalThis.CONST = {
    USER_ROLES: { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 },
    KEYBINDING_PRECEDENCE: { NORMAL: 0 }
  };
  globalThis.Hooks = {
    on(name, fn) {
      if (!hookHandlers.has(name)) hookHandlers.set(name, []);
      hookHandlers.get(name).push(fn);
    },
    callAll(name, ...args) {
      for (const fn of hookHandlers.get(name) ?? []) fn(...args);
    }
  };
  globalThis.ui = {
    controls: { render: () => { controlsRenderCalls += 1; } },
    notifications: {
      info: msg => notifications.push({ level: "info", msg }),
      warn: msg => notifications.push({ level: "warn", msg }),
      error: msg => notifications.push({ level: "error", msg })
    }
  };
  globalThis.game = {
    user: gm,
    time: { serverTime: 100000 },
    users: { activeGM: gm, contents: [gm, player], get: id => (id === "gm" ? gm : (id === "p1" ? player : null)) },
    modules: { get: () => ({ active: true }) },
    keybindings: {
      register(mod, name, cfg) {
        keybindings.set(`${mod}.${name}`, cfg);
      }
    },
    settings: {
      get: (_, key) => settingsStore[key],
      set: async (_, key, val) => {
        settingsStore[key] = val;
        if (key === "library") globalThis.Hooks.callAll("cassetteDeck.libraryChanged", val);
        if (key === "permissions") globalThis.Hooks.callAll("cassetteDeck.permissionsChanged", val);
        if (key === "deckState") globalThis.Hooks.callAll("cassetteDeck.deckStateChanged", val);
        return val;
      }
    }
  };
  globalThis.foundry = {
    applications: {
      api: {
        ApplicationV2: FakeApplicationV2,
        HandlebarsApplicationMixin: Base => Base,
        DialogV2: { confirm: async () => confirmAnswer }
      },
      apps: {
        FilePicker: {
          implementation: class {
            constructor(options) { lastFilePickerOptions = options; }
            render() {}
          }
        }
      },
      settings: { menus: {} }
    },
    utils: {
      deepClone: structuredClone,
      escapeHTML: s => String(s),
      getRoute: p => p,
      randomID: (() => { let i = 1; return () => `id-${i++}`; })(),
      mergeObject: (a, b) => ({ ...structuredClone(a), ...structuredClone(b) })
    }
  };
  globalThis.AudioContext = class { constructor() { return createFakeAudioContext(); } };
  globalThis.Audio = class extends EventTarget {
    paused = true; duration = 60; readyState = 4; currentTime = 0; volume = 1;
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() {}
    removeAttribute() {}
  };
}

resetEnv();

const { HOOKS, MODULE_ID, SETTINGS } = await import("../scripts/core/constants.mjs");
const { isEditableElementFocused, registerHooks, registerKeybindings } = await import("../scripts/hooks.mjs");
const { formatTrackCounter, resolveDrawerPlacement, resolveOpenButtonState, resolveTranscriptPlacement, buildWidgetContext } = await import("../scripts/apps/widget/widget-context.mjs");
const { WidgetActionController } = await import("../scripts/apps/widget/widget-action-controller.mjs");
const { CassetteWidget, openWidget, closeWidget, getWidget } = await import("../scripts/apps/cassette-widget.mjs");
const { CassetteLibraryApp, openLibraryApp } = await import("../scripts/apps/cassette-library-app.mjs");
const { CassetteButtonSfxApp } = await import("../scripts/apps/button-sfx-app.mjs");
const { LibraryPreviewController } = await import("../scripts/services/audio/library-preview-controller.mjs");
const { invalidateLibraryCache, writeLibraryAsAuthority } = await import("../scripts/services/library-service.mjs");
const { BUTTON_ASSETS } = await import("../scripts/apps/widget/widget-layout.mjs");

function buildWidgetDom({ includeDrawer = true } = {}) {
  const appRoot = createEl("ASIDE", { classes: ["cd-widget-app"], rect: { left: 40, top: 60, right: 470, bottom: 326, width: 430, height: 266 } });
  const widgetRoot = appRoot.append(createEl("DIV", { classes: ["cd-widget", "cd-widget--v2"], attrs: { "data-cd-widget": "" } }));
  const shell = widgetRoot.append(createEl("SECTION", { classes: ["cd-player-shell"], attrs: { "data-cd-drag-handle": "" } }));
  const cassetteLayer = shell.append(createEl("DIV", { classes: ["cd-player-shell__cassette-layer"] }));
  cassetteLayer.append(createEl("IMG", { classes: ["cd-cassette-wheel"] }));
  cassetteLayer.append(createEl("IMG", { classes: ["cd-cassette-wheel"] }));
  cassetteLayer.append(createEl("IMG", { classes: ["cd-player-shell__cassette-base"] }));
  const titleBox = shell.append(createEl("DIV", { classes: ["cd-player-shell__cassette-title"], attrs: { "data-cd-cassette-title": "" } }));
  titleBox.append(createEl("SPAN", { classes: ["cd-cassette-label-text"], attrs: { "data-cd-cassette-title-text": "" } }));
  shell.append(createEl("IMG", { classes: ["cd-player-shell__lid", "cd-player-shell__lid--open"] }));
  shell.append(createEl("IMG", { classes: ["cd-player-shell__lid", "cd-player-shell__lid--closed"] }));
  let drawer = null;
  if (includeDrawer) {
    drawer = shell.append(createEl("ASIDE", { classes: ["cd-library-drawer"] }));
    drawer.append(createEl("BUTTON", { classes: ["cd-mini-button"], attrs: { "data-action": "close-lid" } }));
    drawer.append(createEl("BUTTON", { classes: ["cd-mini-button"], attrs: { "data-action": "open-lid" } }));
    drawer.append(createEl("BUTTON", { classes: ["cd-mini-button"], attrs: { "data-action": "transport-eject" } }));
  }
  for (const [id, assets] of Object.entries(BUTTON_ASSETS)) {
    const btn = shell.append(createEl("BUTTON", { classes: ["cd-shell-button"], attrs: { "data-button-id": id, "data-action": id === "open" ? "open-lid" : `transport-${id}`, "data-normal-src": assets.normal, "data-pressed-src": assets.pressed } }));
    btn.append(createEl("IMG", { classes: ["cd-shell-button__image"], attrs: { src: assets.normal } }));
  }
  const retroBar = widgetRoot.append(createEl("DIV", { classes: ["cd-retro-bar"], attrs: { "data-cd-drag-handle": "" }, rect: { left: 40, top: 332, right: 470, bottom: 360, width: 430, height: 28 } }));
  const counter = retroBar.append(createEl("SPAN", { classes: ["cd-retro-bar__counter"], attrs: { "data-cd-track-counter": "" } }));
  const viewport = retroBar.append(createEl("DIV", { classes: ["cd-retro-bar__viewport"], attrs: { "data-cd-ticker-viewport": "" }, rect: { left: 100, top: 334, right: 320, bottom: 356, width: 220, height: 22 } }));
  const ticker = viewport.append(createEl("SPAN", { classes: ["cd-retro-bar__ticker"], attrs: { "data-cd-ticker": "" } }));
  const transcriptBtn = retroBar.append(createEl("BUTTON", { classes: ["cd-retro-bar__transcript-btn"], attrs: { "data-action": "toggle-transcript", "data-no-drag": "" } }));
  const transcript = widgetRoot.append(createEl("DIV", { classes: ["cd-transcript-panel"], attrs: { "data-cd-transcript": "", "data-no-drag": "" } }));
  return { appRoot, widgetRoot, shell, drawer, retroBar, counter, viewport, ticker, transcriptBtn, transcript };
}

function buildLibraryDom(cassette) {
  const root = createEl("SECTION", { classes: ["cd-library-app"] });
  const form = root.append(createEl("FORM", { attrs: { "data-cd-library-form": "" } }));
  const makeInput = (tag, name, value, extra = {}) => form.append(createEl(tag, { name, value, attrs: { name }, ...extra }));
  makeInput("INPUT", "id", cassette.id);
  const titleInput = makeInput("INPUT", "title", cassette.title);
  makeInput("INPUT", "sort", String(cassette.sort));
  makeInput("INPUT", "discovered", "on", { type: "checkbox", checked: cassette.discovered });
  const accessSelect = makeInput("SELECT", "accessMode", cassette.access.mode);
  const presetSelect = makeInput("SELECT", "effectPreset", cassette.effects.preset);
  const intensityInput = makeInput("INPUT", "effectIntensity", String(cassette.effects.intensity));
  makeInput("SELECT", "labelFont", cassette.label?.font ?? "");
  makeInput("TEXTAREA", "description", cassette.description ?? "");
  const usersSection = form.append(createEl("SECTION", { attrs: { "data-cd-access-section": "users" } }));
  const rolesSection = form.append(createEl("SECTION", { attrs: { "data-cd-access-section": "roles" } }));
  const rows = new Map();
  for (const track of cassette.tracks) {
    const row = form.append(createEl("ARTICLE", { attrs: { "data-track-row": "", "data-track-id": track.id } }));
    const tTitle = row.append(createEl("INPUT", { value: track.title, attrs: { "data-track-field": "title" } }));
    const tPath = row.append(createEl("INPUT", { value: track.path, attrs: { "data-track-field": "path" } }));
    row.append(createEl("TEXTAREA", { value: track.transcript, attrs: { "data-track-field": "transcript" } }));
    row.append(createEl("INPUT", { value: track.tagText ?? (Array.isArray(track.tags) ? track.tags.join(", ") : String(track.tags ?? "")), attrs: { "data-track-field": "tags" } }));
    const previewBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "preview-track" } }));
    previewBtn.append(createEl("I", { classes: ["fa-solid", "fa-headphones"] }));
    const browseBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "browse-audio" } }));
    const removeBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "remove-track" } }));
    const moveUpBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "move-track-up" } }));
    rows.set(track.id, { row, tTitle, tPath, previewBtn, browseBtn, removeBtn, moveUpBtn });
  }
  const addTrackBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "add-track" } }));
  const saveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "save-cassette" } }));
  const dupBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "duplicate-cassette" } }));
  const moveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "move-cassette-down" } }));
  const normBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "normalize-sort" } }));
  const createBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "create-cassette" } }));
  const deleteBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "delete-cassette" } }));
  const selectSecondBtn = root.append(createEl("BUTTON", { attrs: { "data-action": "select-cassette", "data-cassette-id": "tape-secret" } }));
  const reloadBtn = root.append(createEl("BUTTON", { attrs: { "data-action": "conflict-reload" } }));
  const keepBtn = root.append(createEl("BUTTON", { attrs: { "data-action": "conflict-keep-draft" } }));
  return { root, form, titleInput, accessSelect, presetSelect, intensityInput, usersSection, rolesSection, rows, addTrackBtn, saveBtn, dupBtn, moveBtn, normBtn, createBtn, deleteBtn, selectSecondBtn, reloadBtn, keepBtn };
}

beforeEach(() => {
  resetEnv();
  invalidateLibraryCache();
});

afterEach(async () => {
  await closeWidget();
});

// ---------------- §4.1 SCENE CONTROL & KEYBINDING ----------------

test("§4.1: scene control button registers cleanly, updates on permissions/role changes, and keybinding respects focus/repeat/permissions", async () => {
  registerHooks();
  registerKeybindings();

  // Scene control button
  const controls = { tokens: { tools: { select: { order: 1 }, measure: { order: 5 } } } };
  globalThis.Hooks.callAll("getSceneControlButtons", controls);
  const tool = controls.tokens.tools.cassetteDeck;
  assert.ok(tool);
  assert.equal(tool.name, "cassetteDeck");
  assert.equal(tool.order, 6);
  assert.equal(tool.icon, "fa-solid fa-radio");
  assert.equal(tool.button, true);
  assert.equal(tool.visible, true);

  // Player without openWidget sees visible: false
  const player = globalThis.game.users.get("p1");
  globalThis.game.user = player;
  settingsStore.permissions.defaultPlayer.openWidget = false;
  globalThis.Hooks.callAll("getSceneControlButtons", controls);
  assert.equal(controls.tokens.tools.cassetteDeck.visible, false);

  // permissionsChanged & role updateUser refresh controls
  globalThis.Hooks.callAll(HOOKS.permissionsChanged);
  assert.equal(controlsRenderCalls, 1);
  globalThis.Hooks.callAll("updateUser", player, { name: "Renamed" });
  assert.equal(controlsRenderCalls, 1);
  globalThis.Hooks.callAll("updateUser", player, { role: 2 });
  assert.equal(controlsRenderCalls, 2);

  // Keybinding registered with empty default binding
  const kb = keybindings.get(`${MODULE_ID}.toggleWidget`);
  assert.ok(kb);
  assert.deepEqual(kb.editable, []);
  assert.equal(kb.onDown({ isRepeat: false }), false); // no openWidget perm

  settingsStore.permissions.defaultPlayer.openWidget = true;
  assert.equal(kb.onDown({ isRepeat: true }), false); // repeat ignored

  // Editable element focus checks
  globalThis.document.activeElement = { tagName: "INPUT", isContentEditable: false };
  assert.equal(isEditableElementFocused(), true);
  assert.equal(kb.onDown({ isRepeat: false }), false);

  globalThis.document.activeElement = { tagName: "DIV", isContentEditable: false, getAttribute: () => "plaintext-only", hasAttribute: () => true };
  assert.equal(isEditableElementFocused(), true);
  assert.equal(kb.onDown({ isRepeat: false }), false);

  globalThis.document.activeElement = { tagName: "P", isContentEditable: false, getAttribute: () => null, closest: s => (s.includes(".ProseMirror") ? {} : null) };
  assert.equal(isEditableElementFocused(), true);
  assert.equal(kb.onDown({ isRepeat: false }), false);

  globalThis.document.activeElement = null;
  const origRender = CassetteWidget.prototype.render;
  CassetteWidget.prototype.render = async function () { this.rendered = true; return this; };
  try {
    assert.equal(kb.onDown({ isRepeat: false }), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(getWidget() !== null);
  } finally {
    CassetteWidget.prototype.render = origRender;
  }
});

// ---------------- §4.2 & §4.3 DRAWER, OPEN, TICKER, TRANSCRIPT ----------------

test("§4.2 & §4.3: smart drawer placement, full OPEN toggle, disabled action guard, ticker cache, and protected plain-text transcript", async () => {
  // Pure placement tests
  assert.deepEqual(resolveDrawerPlacement({ left: 20, right: 450, width: 430 }, 1200), { side: "right", inset: false, maxWidth: 240 });
  assert.deepEqual(resolveDrawerPlacement({ left: 750, right: 1180, width: 430 }, 1200), { side: "left", inset: false, maxWidth: 240 });
  assert.equal(resolveDrawerPlacement({ left: 20, right: 450, width: 430 }, 660).maxWidth, 182);
  assert.equal(resolveDrawerPlacement({ left: 20, right: 340, width: 320 }, 400).inset, true);

  assert.equal(formatTrackCounter(null, null), "--/--");
  assert.equal(formatTrackCounter(settingsStore.library.cassettes[0], settingsStore.library.cassettes[0].tracks[1]), "02/02");
  assert.equal(resolveOpenButtonState({ lidOpen: true, canBrowseUnlocked: false, canCloseLid: true }).action, "close-lid");

  // Disabled button guard in WidgetActionController
  let called = 0;
  const root = createEl("DIV");
  const btn = root.append(createEl("BUTTON", { attrs: { "data-action": "open-lid" } }));
  btn.disabled = true;
  const ac = new WidgetActionController({ getElement: () => root, callbacks: { openLid: () => { called += 1; } } });
  ac.attach();
  await root.dispatch("click", { target: btn });
  assert.equal(called, 0);
  btn.disabled = false;
  btn.setAttribute("aria-disabled", "true");
  await root.dispatch("click", { target: btn });
  assert.equal(called, 0);
  ac.detach();

  // Live widget patching: drawer side, OPEN toggle, ticker overflow cache, protected transcript
  const dom = buildWidgetDom();
  const origRender = CassetteWidget.prototype.render;
  CassetteWidget.prototype.render = async function () {
    this.element = dom.appRoot;
    this.rendered = true;
    await this._onRender({}, {});
    return this;
  };
  try {
    const widget = await openWidget({ force: true, silent: true });
    assert.equal(dom.drawer.classList.contains("is-drawer-right"), true);
    assert.equal(dom.counter.textContent, "01/02");
    assert.equal(dom.ticker.textContent, "Short Track");
    assert.equal(dom.ticker.classList.contains("is-scrolling"), false);
    assert.equal(dom.transcriptBtn.hidden, false);
    assert.equal(dom.transcript.hidden, true);

    // Toggle transcript open -> plain text & max-height bounded (stays below when room permits)
    await dom.appRoot.dispatch("click", { target: dom.transcriptBtn });
    assert.equal(dom.transcript.hidden, false);
    assert.equal(dom.transcript.textContent, "Visible transcript");
    assert.equal(dom.transcript.classList.contains("is-above"), false);
    assert.equal(dom.transcript.style.maxHeight, "220px");

    // Open lid & revoke browseUnlocked for player -> OPEN becomes close-lid and stays enabled!
    globalThis.game.user = globalThis.game.users.get("p1");
    settingsStore.permissions.defaultPlayer.browseUnlocked = false;
    settingsStore.deckState = { ...settingsStore.deckState, seq: 2, lidOpen: true };
    widget.cacheDeckState(settingsStore.deckState);
    const openBtn = dom.shell.querySelector('[data-button-id="open"]');
    assert.equal(openBtn.dataset.action, "close-lid");
    assert.equal(openBtn.disabled, false);
    assert.equal(openBtn.getAttribute("aria-disabled"), null);

    // Switch player to GM-secret cassette -> P1: secret transcript MUST NEVER enter DOM and panel closes
    settingsStore.deckState = { ...settingsStore.deckState, seq: 3, cassetteId: "tape-secret", trackId: "tr-s1", lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.transcriptBtn.hidden, true);
    assert.equal(dom.transcript.hidden, true);
    assert.equal(dom.transcript.textContent, "");
    assert.equal(openBtn.dataset.action, "open-lid");
    assert.equal(openBtn.disabled, true);
    assert.equal(openBtn.getAttribute("aria-disabled"), "true");

    // buildWidgetContext also omits unauthorized transcript completely
    const ctxResult = await buildWidgetContext({
      deckState: settingsStore.deckState,
      runtime: { command: null },
      resolveDuration: () => null,
      getVolumePercent: () => 80,
      isMomentaryPressed: () => false,
      preloadSummary: () => ""
    });
    assert.equal(ctxResult.context.transcriptText, "");
    assert.equal(ctxResult.context.hasTranscript, false);

    // Long title triggers scrolling marquee; volume-only update does NOT re-measure
    globalThis.game.user = globalThis.game.users.get("gm");
    settingsStore.library.cassettes[0].tracks[0].title = "Very Long Soviet Magnetic Tape Signal Recording Number One";
    invalidateLibraryCache();
    settingsStore.deckState = { ...settingsStore.deckState, seq: 4, cassetteId: "tape-1", trackId: "tr-1" };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.ticker.classList.contains("is-scrolling"), true);
    const firstDuration = dom.ticker.style.getPropertyValue("--cd-ticker-duration");
    // Volume pulse with unchanged font/width/text must NOT overwrite animation metrics
    fontWidthScale = 999;
    settingsStore.deckState = { ...settingsStore.deckState, seq: 5, volume: 0.4 };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.ticker.style.getPropertyValue("--cd-ticker-duration"), firstDuration);
  } finally {
    CassetteWidget.prototype.render = origRender;
  }

  const widgetCss = fs.readFileSync(path.resolve("styles/widget.css"), "utf8");
  assert.match(widgetCss, /prefers-reduced-motion:\s*reduce/);
});

// ---------------- §4.4 DRAFT EDITOR, CONFLICT, PREVIEW, SFX, CSS ----------------

test("§4.4: CassetteLibraryApp keeps dirty draft, handles self-save vs external conflict, mutates tracks locally, guards late FilePicker, and toggles access sections", async () => {
  const handles = [];
  let appDom;
  const app = new CassetteLibraryApp({
    createPreviewHandle: (filePath, opts) => {
      const h = {
        path: filePath,
        playing: false,
        destroyed: false,
        volume: 0,
        lastRefresh: null,
        opts,
        async play({ volume }) { h.playing = true; h.volume = volume; return { ok: true }; },
        async refreshEffects(fx) { h.lastRefresh = fx; },
        setVolume(v) { h.volume = v; },
        destroy() { h.playing = false; h.destroyed = true; }
      };
      handles.push(h);
      return h;
    }
  });
  registerHooks();

  const origRender = CassetteLibraryApp.prototype.render;
  CassetteLibraryApp.prototype.render = async function () {
    this.lastContext = await this._prepareContext({});
    appDom = buildLibraryDom(this.lastContext.selected);
    this.element = appDom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };
  try {
    await app.render();
    assert.equal(appDom.usersSection.hidden, true);
    assert.equal(appDom.rolesSection.hidden, true);

    // Dynamic accessMode visibility
    appDom.accessSelect.value = "users";
    await appDom.accessSelect.dispatch("change", { bubbles: true });
    assert.equal(appDom.usersSection.hidden, false);
    assert.equal(appDom.rolesSection.hidden, true);

    // Local add/move/remove track mutate #draft WITHOUT writing to world settings
    const revBefore = settingsStore.library.revision;
    await appDom.root.dispatch("click", { target: appDom.addTrackBtn });
    assert.equal(settingsStore.library.revision, revBefore);
    assert.equal(app.lastContext.selected.tracks.length, 3);

    // Edit title -> external save by another GM bumps revision to 2 -> conflict banner appears, draft preserved!
    appDom.titleInput.value = "Unsaved Draft Title";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const extLib = structuredClone(settingsStore.library);
    extLib.cassettes[0].title = "Other GM Edit";
    await writeLibraryAsAuthority(extLib, { expectedRevision: 1 });
    app.handleExternalLibraryChange(settingsStore.library);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.lastContext.hasConflict, true);
    assert.equal(app.lastContext.conflictRevision, 2);
    assert.equal(app.lastContext.selected.title, "Unsaved Draft Title");

    // conflict-keep-draft rebases and lets Save succeed
    await appDom.root.dispatch("click", { target: appDom.keepBtn });
    assert.equal(app.lastContext.hasConflict, false);
    await appDom.root.dispatch("click", { target: appDom.saveBtn });
    assert.equal(settingsStore.library.revision, 3);
    assert.equal(settingsStore.library.cassettes[0].title, "Unsaved Draft Title");
    // Self-save must NOT show conflict banner
    assert.equal(app.lastContext.hasConflict, false);

    // Duplicate draft duplicates unsaved title without discard prompt
    confirmAnswer = false;
    appDom.titleInput.value = "Draft For Copy";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    await appDom.root.dispatch("click", { target: appDom.dupBtn });
    assert.equal(settingsStore.library.revision, 4);
    assert.match(settingsStore.library.cassettes.at(-1).title, /Draft For Copy — копия/);

    // Move / normalize confirm discard when dirty
    appDom.titleInput.value = "Dirty Again";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const revBeforeMove = settingsStore.library.revision;
    await appDom.root.dispatch("click", { target: appDom.moveBtn });
    assert.equal(settingsStore.library.revision, revBeforeMove);
    await appDom.root.dispatch("click", { target: appDom.normBtn });
    assert.equal(settingsStore.library.revision, revBeforeMove);

    // Late FilePicker callback ignored when track was removed
    confirmAnswer = true;
    await appDom.root.dispatch("click", { target: appDom.reloadBtn });
    const firstRow = [...appDom.rows.values()][0];
    await appDom.root.dispatch("click", { target: firstRow.browseBtn });
    const staleCallback = lastFilePickerOptions.callback;
    await appDom.root.dispatch("click", { target: firstRow.removeBtn });
    staleCallback("audio/late.mp3");
    assert.equal(app.lastContext.selected.tracks.some(t => t.path === "audio/late.mp3"), false);

    // Reload clean & verify preview stops cleanly on close WITHOUT closing shared AudioContext
    await appDom.root.dispatch("click", { target: appDom.reloadBtn });
    const pRow = [...appDom.rows.values()][0];
    settingsStore.effectsEnabled = false;
    await appDom.root.dispatch("click", { target: pRow.previewBtn });
    assert.equal(handles.length, 1);
    assert.equal(handles[0].playing, true);
    assert.equal(app.getPreviewState().path, pRow.tPath.value);

    // Live effect update in preview forces effectsEnabled = true even when world effects are off
    appDom.presetSelect.value = "ruined";
    await appDom.presetSelect.dispatch("change", { bubbles: true });
    assert.equal(handles[0].lastRefresh.nativeEffects.enabled, true);
    assert.equal(handles[0].lastRefresh.nativeEffects.preset, "ruined");

    // Personal mute updates preview volume immediately (both directly and through the audioRuntimeChanged hook wiring)
    settingsStore.personalMute = true;
    app.refreshPreviewVolume();
    assert.equal(handles[0].volume, 0);

    await app.close();
    assert.equal(handles[0].destroyed, true);
    assert.equal(sharedCloseCalls, 0);

    // Verify hooks.mjs routes personalVolumeChanged to openLibraryApp instance
    let hookPreviewRefreshCalls = 0;
    const origRefresh = CassetteLibraryApp.prototype.refreshPreviewVolume;
    CassetteLibraryApp.prototype.refreshPreviewVolume = () => { hookPreviewRefreshCalls += 1; };
    const openedLib = await openLibraryApp();
    try {
      globalThis.Hooks.callAll(HOOKS.audioRuntimeChanged, { personalVolumeChanged: true });
      assert.equal(hookPreviewRefreshCalls, 1);
    } finally {
      CassetteLibraryApp.prototype.refreshPreviewVolume = origRefresh;
      await openedLib.close();
    }
  } finally {
    CassetteLibraryApp.prototype.render = origRender;
  }
});

test("§4.4: LibraryPreviewController isolates preview handle and generation from world events", async () => {
  let created = 0;
  let capturedOpts = null;
  let releaseFirst;
  const ctrl = new LibraryPreviewController({
    createHandle: (filePath, opts) => {
      created += 1;
      capturedOpts = opts;
      return {
        path: filePath,
        playing: true,
        destroyed: false,
        play: () => new Promise(resolve => { if (created === 1) releaseFirst = () => resolve({ ok: true }); else resolve({ ok: true }); }),
        destroy() { this.playing = false; this.destroyed = true; }
      };
    }
  });
  const first = ctrl.toggleTrack({ cassetteId: "c1", trackId: "t1", path: "audio/1.mp3", effects: { preset: "old-tape", intensity: 1 } });
  assert.equal(capturedOpts.onDurationKnown, null);
  await ctrl.toggleTrack({ cassetteId: "c1", trackId: "t2", path: "audio/2.mp3", effects: { preset: "clean", intensity: 1 } });
  releaseFirst();
  assert.equal((await first).ignored, true);
  assert.equal(ctrl.getState().trackId, "t2");
  // Changing path stops preview
  assert.equal(ctrl.stopIfTrackOrPathChanged({ cassetteId: "c1", trackId: "t2", path: "audio/changed.mp3" }), true);
  assert.equal(ctrl.getState(), null);
  // Unsafe path refused
  const bad = await ctrl.toggleTrack({ cassetteId: "c1", trackId: "t3", path: "../evil.mp3" });
  assert.equal(bad.ok, false);
});

test("§4.4: CassetteButtonSfxApp blocks unsafe SFX paths on save/test and CSS/manifest invariants hold", async () => {
  const sfxApp = new CassetteButtonSfxApp();
  const root = createEl("DIV");
  const form = root.append(createEl("FORM", { attrs: { "data-cd-button-sfx-form": "" } }));
  const row = form.append(createEl("ARTICLE", { attrs: { "data-sfx-row": "", "data-sfx-action": "play" } }));
  const playInput = row.append(createEl("INPUT", { name: "sfx.play", value: "../bad.mp3", attrs: { name: "sfx.play" } }));
  form.append(createEl("INPUT", { name: "volume", value: "70", attrs: { name: "volume" } }));
  const saveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "save-sfx" } }));
  const testBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "test-sfx", "data-sfx-action": "play" } }));

  let setCalls = 0;
  const origSet = globalThis.game.settings.set;
  globalThis.game.settings.set = async (...args) => { setCalls += 1; return origSet(...args); };
  sfxApp.element = root;
  sfxApp.rendered = true;
  await sfxApp._onRender({}, {});

  try {
    await root.dispatch("click", { target: saveBtn });
    assert.equal(setCalls, 0);
    assert.equal(row.classList.contains("is-invalid"), true);

    await root.dispatch("click", { target: testBtn });
    assert.ok(notifications.some(n => n.level === "warn" && /небезопасн/i.test(n.msg)));

    playInput.value = "modules/cassette-deck/assets/sfx/play.ogg";
    sfxApp.render = async () => sfxApp;
    await root.dispatch("click", { target: saveBtn });
    assert.equal(setCalls, 2);
    assert.equal(row.classList.contains("is-invalid"), false);
  } finally {
    globalThis.game.settings.set = origSet;
    await sfxApp._preClose({});
  }

  // CSS scoping & deduplication invariants
  const permsCss = fs.readFileSync(path.resolve("styles/permissions.css"), "utf8");
  assert.doesNotMatch(permsCss, /(^|\n)\.cd-mini-button\s*[,{]/);
  assert.match(permsCss, /\.cassette-deck\s+\.cd-permissions\s+\.cd-mini-button/);

  const libCss = fs.readFileSync(path.resolve("styles/library.css"), "utf8");
  const libBaseCss = libCss.split("@container")[0];
  assert.equal((libBaseCss.match(/\.cd-library__sidebar-actions\s*\{/g) ?? []).length, 1);
  assert.equal((libBaseCss.match(/\.cd-track-row__top\s*\{/g) ?? []).length, 1);

  const baseCss = fs.readFileSync(path.resolve("styles/base.css"), "utf8");
  assert.match(baseCss, /\.cassette-deck\s+\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);

  const manifest = JSON.parse(fs.readFileSync(path.resolve("module.json"), "utf8"));
  assert.equal(manifest.socket, true);
  assert.equal(manifest.version, "2.0.0");
});

// ---------------- REGRESSION TESTS FOR PR #7 AUDIT FIXES ----------------

test("Regression: OPEN button stays visible without drawer, ticker prefers clientWidth/scrollWidth, and contenteditable=false does not block hotkey", async () => {
  // 1. Player without browseUnlocked (no .cd-library-drawer in DOM)
  globalThis.game.user = globalThis.game.users.get("p1");
  settingsStore.permissions.defaultPlayer.browseUnlocked = false;
  settingsStore.deckState = { ...settingsStore.deckState, seq: 10, lidOpen: true };
  const dom = buildWidgetDom({ includeDrawer: false });
  const origRender = CassetteWidget.prototype.render;
  CassetteWidget.prototype.render = async function () {
    this.element = dom.appRoot;
    this.rendered = true;
    await this._onRender({}, {});
    return this;
  };
  try {
    const widget = await openWidget({ force: true, silent: true });
    const openBtn = dom.shell.querySelector('[data-button-id="open"]');
    assert.equal(openBtn.hidden, false);
    assert.equal(openBtn.dataset.action, "close-lid");

    // Close lid -> OPEN button MUST remain visible (not hidden by unscoped close-lid selector)
    settingsStore.deckState = { ...settingsStore.deckState, seq: 11, lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(openBtn.hidden, false);
    assert.equal(openBtn.dataset.action, "open-lid");

    // Re-open lid -> still visible and toggles back to close-lid
    settingsStore.deckState = { ...settingsStore.deckState, seq: 12, lidOpen: true };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(openBtn.hidden, false);
    assert.equal(openBtn.dataset.action, "close-lid");

    // 2. Ticker uses viewport.clientWidth - paddingX and ticker.scrollWidth when available
    const origGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = () => ({
      font: "700 11px Courier New",
      fontFamily: "Courier New",
      fontWeight: "700",
      fontSize: "11px",
      paddingLeft: "6px",
      paddingRight: "6px",
      borderLeftWidth: "1px",
      borderRightWidth: "1px"
    });
    try {
      fontWidthScale = 1; // canvas would under-report heavily
      dom.viewport.clientWidth = 100; // inner width = 88px
      dom.ticker.scrollWidth = 104; // overflows inner width by 16px
      settingsStore.library.cassettes[0].tracks[0].title = "Borderline Track";
      invalidateLibraryCache();
      settingsStore.deckState = { ...settingsStore.deckState, seq: 13, cassetteId: "tape-1", trackId: "tr-1" };
      widget.cacheDeckState(settingsStore.deckState);
      assert.equal(dom.ticker.classList.contains("is-scrolling"), true);
      assert.equal(dom.ticker.style.getPropertyValue("--cd-ticker-shift"), "-28px");
    } finally {
      globalThis.getComputedStyle = origGetComputedStyle;
    }
  } finally {
    CassetteWidget.prototype.render = origRender;
  }

  // 3. contenteditable="false" inside editable container must NOT block hotkey
  globalThis.document.activeElement = {
    tagName: "SPAN",
    isContentEditable: false,
    hasAttribute: (k) => k.toLowerCase() === "contenteditable",
    getAttribute: (k) => (k.toLowerCase() === "contenteditable" ? "false" : null),
    closest: (s) => (s.includes("contenteditable='true'") ? {} : null)
  };
  assert.equal(isEditableElementFocused(), false);

  // 4. CSS narrow viewport retains --cd-drawer-max-width and inset drawer z-index is 8 (below toolbar z-index 9)
  const widgetCss = fs.readFileSync(path.resolve("styles/widget.css"), "utf8");
  assert.match(widgetCss, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.cd-library-drawer:not\(\.is-drawer-inset\)\s*\{[\s\S]*?var\(--cd-drawer-max-width,\s*210px\)/);
  assert.match(widgetCss, /\.cd-library-drawer\.is-drawer-inset\s*\{[\s\S]*?top:\s*15%;[\s\S]*?bottom:\s*8px;[\s\S]*?height:\s*auto;[\s\S]*?z-index:\s*8;/);
  assert.match(widgetCss, /\.cassette-deck\s+\.cd-shell-button\.is-disabled\s*\{/);
  assert.match(widgetCss, /\.cd-retro-bar\s*\{[\s\S]*?display:\s*flex;/);
  assert.doesNotMatch(widgetCss, /\.cd-retro-bar__ticker\s*\{[^}]*will-change:\s*transform/);
  assert.match(widgetCss, /\.cd-retro-bar__ticker\.is-scrolling\s*\{[^}]*will-change:\s*transform/);
});

test("Regression: Secondary GM delayed echo, #confirmDiscard revision/cancel safety, updateUser refresh after self-save, and preview button aria", async () => {
  const { CassetteSocket } = await import("../scripts/core/socket.mjs");
  const gm2 = { id: "gm2", name: "GM2", active: true, isGM: true, role: 4 };
  const gm1 = globalThis.game.users.get("gm");
  const origUsersGet = globalThis.game.users.get;
  globalThis.game.user = gm2;
  globalThis.game.users.activeGM = gm1; // gm2 is Secondary GM
  globalThis.game.users.contents = [gm1, gm2, globalThis.game.users.get("p1")];
  globalThis.game.users.get = (id) => (id === "gm2" ? gm2 : origUsersGet(id));

  let appDom;
  let renderCount = 0;
  const app = new CassetteLibraryApp({
    createPreviewHandle: (filePath, opts) => ({
      path: filePath,
      playing: false,
      opts,
      async play() { this.playing = true; return { ok: true }; },
      async refreshEffects() {},
      setVolume() {},
      destroy() { this.playing = false; }
    })
  });
  registerHooks();

  const origRender = CassetteLibraryApp.prototype.render;
  const origSocketWrite = CassetteSocket.writeLibrary;
  CassetteLibraryApp.prototype.render = async function () {
    renderCount += 1;
    this.lastContext = await this._prepareContext({});
    appDom = buildLibraryDom(this.lastContext.selected);
    this.element = appDom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };
  try {
    await app.render();
    assert.equal(renderCount, 1);

    // Secondary GM RPC resolves rev 2 BEFORE Foundry delivers updateSetting(rev 2)
    let delayedLib;
    CassetteSocket.writeLibrary = async (library, { expectedRevision }) => {
      assert.equal(expectedRevision, 1);
      delayedLib = structuredClone(library);
      delayedLib.revision = 2;
      return structuredClone(delayedLib);
    };
    appDom.titleInput.value = "Secondary GM Edit";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const rendersBeforeSave = renderCount;
    await appDom.root.dispatch("click", { target: appDom.saveBtn });
    assert.equal(renderCount, rendersBeforeSave); // waits for echo with rev 2

    // Now Foundry delivers rev 2
    settingsStore.library = delayedLib;
    invalidateLibraryCache();
    app.handleExternalLibraryChange(delayedLib);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(renderCount, rendersBeforeSave + 1);
    assert.equal(app.lastContext.selected.title, "Secondary GM Edit");
    assert.equal(app.lastContext.hasConflict, false);

    // Next save sends expectedRevision: 2 (no false LIBRARY_CONFLICT)
    CassetteSocket.writeLibrary = async (library, { expectedRevision }) => {
      assert.equal(expectedRevision, 2);
      const saved = structuredClone(library);
      saved.revision = 3;
      settingsStore.library = saved;
      invalidateLibraryCache();
      return structuredClone(saved);
    };
    appDom.titleInput.value = "Secondary GM Edit 2";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    await appDom.root.dispatch("click", { target: appDom.saveBtn });
    assert.equal(app.lastContext.selected.title, "Secondary GM Edit 2");

    // Verify preview button title & aria-pressed update
    const pRow = [...appDom.rows.values()][0];
    await appDom.root.dispatch("click", { target: pRow.previewBtn });
    assert.equal(pRow.previewBtn.getAttribute("aria-pressed"), "true");
    assert.equal(pRow.previewBtn.title, "Остановить предпрослушку");
    await appDom.root.dispatch("click", { target: pRow.previewBtn });
    assert.equal(pRow.previewBtn.getAttribute("aria-pressed"), "false");
    assert.equal(pRow.previewBtn.title, "Локальная предпрослушка");

    // Switch back to Authority GM for discard/updateUser tests
    globalThis.game.user = gm1;
    globalThis.game.users.activeGM = gm1;

    // #confirmDiscard: confirm discard (true), then cancel delete confirmation (false) -> draft stays dirty!
    appDom.titleInput.value = "Keep Me On Cancel";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const answers = [true, false, false];
    const origConfirm = globalThis.foundry.applications.api.DialogV2.confirm;
    let confirmCalls = 0;
    globalThis.foundry.applications.api.DialogV2.confirm = async () => answers[confirmCalls++];
    try {
      await appDom.root.dispatch("click", { target: appDom.deleteBtn });
      assert.equal(confirmCalls, 2);
      // Trying to switch cassette MUST still prompt to discard
      await appDom.root.dispatch("click", { target: appDom.selectSecondBtn });
      assert.equal(confirmCalls, 3);
      assert.equal(app.lastContext.selected.id, "tape-1");
    } finally {
      globalThis.foundry.applications.api.DialogV2.confirm = origConfirm;
    }

    // #confirmDiscard refreshes #draftBaseRevision after external save
    const extLib = structuredClone(settingsStore.library);
    extLib.revision = 3;
    extLib.cassettes[0].title = "External Rev 4";
    await writeLibraryAsAuthority(extLib, { expectedRevision: 3 }); // bumps to rev 4
    confirmAnswer = true;
    await appDom.root.dispatch("click", { target: appDom.createBtn });
    assert.equal(settingsStore.library.revision, 5);

    // updateUser role change refreshes library user list even right after self-save
    const openedLib = await openLibraryApp();
    try {
      const rendersBeforeRole = renderCount;
      globalThis.Hooks.callAll("updateUser", globalThis.game.users.get("p1"), { role: 2 });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(renderCount, rendersBeforeRole + 1);
    } finally {
      await openedLib.close();
    }
  } finally {
    CassetteSocket.writeLibrary = origSocketWrite;
    CassetteLibraryApp.prototype.render = origRender;
    globalThis.game.users.get = origUsersGet;
    globalThis.game.user = gm1;
    await app.close();
  }
});

test("Regression: LibraryPreviewController.updateEffects handles stop/mute races and deferred startup updates", async () => {
  let releaseRefresh;
  let releasePlay;
  const setVolumes = [];
  const refreshed = [];
  let handleIndex = 0;

  const ctrl = new LibraryPreviewController({
    createHandle: (filePath, opts) => {
      handleIndex += 1;
      const idx = handleIndex;
      return {
        path: filePath,
        playing: false,
        destroyed: false,
        opts,
        async play() {
          if (idx === 3) {
            await new Promise(resolve => { releasePlay = resolve; });
          }
          this.playing = true;
          return { ok: true };
        },
        async refreshEffects(fx) {
          refreshed.push({ idx, fx });
          if (idx === 1 || idx === 2) {
            await new Promise(resolve => { releaseRefresh = resolve; });
          }
        },
        setVolume(v) { setVolumes.push({ idx, v }); },
        destroy() { this.playing = false; this.destroyed = true; }
      };
    }
  });

  // 1. stop() during pending refreshEffects must not throw TypeError or call setVolume
  await ctrl.toggleTrack({ cassetteId: "c1", trackId: "t1", path: "audio/1.mp3", effects: { preset: "old-tape", intensity: 1 } });
  const volCallsBeforeStop = setVolumes.filter(x => x.idx === 1).length;
  const pendingStop = ctrl.updateEffects({ preset: "ruined", intensity: 2 });
  ctrl.stop();
  releaseRefresh();
  const resStop = await pendingStop;
  assert.equal(resStop.ignored, true);
  assert.equal(setVolumes.filter(x => x.idx === 1).length, volCallsBeforeStop);

  // 2. personalMute toggled during pending refreshEffects applies volume 0
  settingsStore.personalMute = false;
  await ctrl.toggleTrack({ cassetteId: "c1", trackId: "t2", path: "audio/2.mp3", effects: { preset: "old-tape", intensity: 1 } });
  const pendingMute = ctrl.updateEffects({ preset: "ruined", intensity: 2 });
  settingsStore.personalMute = true;
  releaseRefresh();
  const resMute = await pendingMute;
  assert.equal(resMute.volume, 0);
  assert.equal(setVolumes.filter(x => x.idx === 2).at(-1).v, 0);
  ctrl.stop();

  // 3. updateEffects during pending play() is deferred and applied right after play() resolves
  settingsStore.personalMute = false;
  const startingPlay = ctrl.toggleTrack({ cassetteId: "c1", trackId: "t3", path: "audio/3.mp3", effects: { preset: "clean", intensity: 0 } });
  const deferred = await ctrl.updateEffects({ preset: "ruined", intensity: 3 });
  assert.equal(deferred.deferred, true);
  releasePlay();
  await startingPlay;
  assert.equal(refreshed.filter(x => x.idx === 3).length, 1);
  assert.equal(refreshed.filter(x => x.idx === 3)[0].fx.nativeEffects.preset, "ruined");
  ctrl.stop();
});

test("Regression: CassetteButtonSfxApp.#clear removes is-invalid class from row", async () => {
  const sfxApp = new CassetteButtonSfxApp();
  const root = createEl("DIV");
  const form = root.append(createEl("FORM", { attrs: { "data-cd-button-sfx-form": "" } }));
  const row = form.append(createEl("ARTICLE", { attrs: { "data-sfx-row": "", "data-sfx-action": "play" } }));
  const input = row.append(createEl("INPUT", { name: "sfx.play", value: "../bad.mp3", attrs: { name: "sfx.play", "data-sfx-path": "" } }));
  const warning = row.append(createEl("SMALL", { classes: ["cd-sfx-row__warning"], attrs: { "data-sfx-warning": "" } }));
  const saveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "save-sfx" } }));
  const clearBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "clear-sfx" } }));
  const browseBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "browse-sfx" } }));
  row.classList.add("is-invalid");
  warning.hidden = false;
  input.dispatchEvent = () => true;
  sfxApp.element = root;
  sfxApp.rendered = true;
  await sfxApp._onRender({}, {});
  try {
    // Clear hides warning & removes is-invalid
    await root.dispatch("click", { target: clearBtn });
    assert.equal(input.value, "");
    assert.equal(row.classList.contains("is-invalid"), false);
    assert.equal(warning.hidden, true);

    // Failed save shows warning & sets is-invalid
    input.value = "../still-bad.mp3";
    await root.dispatch("click", { target: saveBtn });
    assert.equal(row.classList.contains("is-invalid"), true);
    assert.equal(warning.hidden, false);

    // Live valid input clears warning immediately
    input.value = "modules/cassette-deck/assets/sfx/play.ogg";
    await input.dispatch("input", { bubbles: true });
    assert.equal(row.classList.contains("is-invalid"), false);
    assert.equal(warning.hidden, true);

    // Browse callback with invalid then valid path keeps warning in sync
    await root.dispatch("click", { target: browseBtn });
    lastFilePickerOptions.callback("../picker-bad.mp3");
    assert.equal(row.classList.contains("is-invalid"), true);
    assert.equal(warning.hidden, false);
    lastFilePickerOptions.callback("modules/cassette-deck/assets/sfx/play.ogg");
    assert.equal(row.classList.contains("is-invalid"), false);
    assert.equal(warning.hidden, true);
  } finally {
    await sfxApp._preClose({});
  }
});

// ---------------- REGRESSION TESTS FOR SECOND AUDIT ----------------

test("Audit r2: Secondary GM blocks writes while awaiting echo, handles skipped rev N+2 echo, double-click Save, and replayed external update after non-conflict error", async () => {
  const { CassetteSocket } = await import("../scripts/core/socket.mjs");
  const gm2 = { id: "gm2", name: "GM2", active: true, isGM: true, role: 4 };
  const gm1 = globalThis.game.users.get("gm");
  const origUsersGet = globalThis.game.users.get;
  globalThis.game.user = gm2;
  globalThis.game.users.activeGM = gm1;
  globalThis.game.users.contents = [gm1, gm2, globalThis.game.users.get("p1")];
  globalThis.game.users.get = (id) => (id === "gm2" ? gm2 : origUsersGet(id));

  let appDom;
  let renderCount = 0;
  let socketCalls = 0;
  let releaseWrite;
  const app = new CassetteLibraryApp();
  const origRender = CassetteLibraryApp.prototype.render;
  const origSocketWrite = CassetteSocket.writeLibrary;
  CassetteLibraryApp.prototype.render = async function () {
    renderCount += 1;
    this.lastContext = await this._prepareContext({});
    appDom = buildLibraryDom(this.lastContext.selected);
    this.element = appDom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };
  try {
    await app.render();

    // 1. Secondary GM creates cassette -> RPC returns rev 2 (with new cassette B) while local setting stays rev 1
    let rev2Lib;
    CassetteSocket.writeLibrary = async (library, { expectedRevision }) => {
      socketCalls += 1;
      assert.equal(expectedRevision, 1);
      rev2Lib = structuredClone(library);
      rev2Lib.revision = 2;
      return structuredClone(rev2Lib);
    };
    await appDom.root.dispatch("click", { target: appDom.createBtn });
    const createdId = rev2Lib.cassettes.at(-1).id;
    assert.equal(socketCalls, 1);

    // Attempting Save BEFORE echo arrives MUST be blocked (no RPC wiping cassette B!)
    await appDom.root.dispatch("click", { target: appDom.saveBtn });
    assert.equal(socketCalls, 1);
    assert.ok(notifications.some(n => n.level === "warn" && /синхронизации/i.test(n.msg)));

    // Deliver rev 3 (skipping rev 2!) -> clears awaitingEchoRevision and selects createdId
    const rev3Lib = structuredClone(rev2Lib);
    rev3Lib.revision = 3;
    settingsStore.library = rev3Lib;
    invalidateLibraryCache();
    app.handleExternalLibraryChange(rev3Lib);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.lastContext.selected.id, createdId);

    // 2. Overlapping Save double-click executes only ONE write (no false conflict banner)
    CassetteSocket.writeLibrary = async (library) => {
      socketCalls += 1;
      await new Promise(resolve => { releaseWrite = resolve; });
      const saved = structuredClone(library);
      saved.revision = 4;
      settingsStore.library = saved;
      invalidateLibraryCache();
      return structuredClone(saved);
    };
    const callsBeforeDouble = socketCalls;
    appDom.titleInput.value = "Double Click Safe";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const p1 = appDom.root.dispatch("click", { target: appDom.saveBtn });
    const p2 = appDom.root.dispatch("click", { target: appDom.saveBtn });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketCalls, callsBeforeDouble + 1);
    releaseWrite();
    await Promise.all([p1, p2]);
    assert.equal(app.lastContext.hasConflict, false);

    // 3. External update arriving during a failing (non-conflict) Save is replayed after failure
    CassetteSocket.writeLibrary = async () => {
      await new Promise(resolve => { releaseWrite = resolve; });
      throw Object.assign(new Error("Bad path"), { code: "UNSAFE_AUDIO_PATH" });
    };
    appDom.titleInput.value = "Failing Draft";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const failingSave = appDom.root.dispatch("click", { target: appDom.saveBtn });
    await new Promise(resolve => setImmediate(resolve));
    const rev5Lib = structuredClone(settingsStore.library);
    rev5Lib.revision = 5;
    rev5Lib.cassettes[0].title = "Other GM Rev 5";
    settingsStore.library = rev5Lib;
    invalidateLibraryCache();
    app.handleExternalLibraryChange(rev5Lib);
    releaseWrite();
    await failingSave;
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.lastContext.hasConflict, true);
    assert.equal(app.lastContext.conflictRevision, 5);
  } finally {
    CassetteSocket.writeLibrary = origSocketWrite;
    CassetteLibraryApp.prototype.render = origRender;
    globalThis.game.users.get = origUsersGet;
    globalThis.game.user = gm1;
    globalThis.game.users.activeGM = gm1;
    await app.close();
  }
});

test("Audit r2: Delete & Import confirm dialogs reject concurrent external changes without data loss or stale backup, and deleteCassette=false skips deleted toast", async () => {
  let appDom;
  const app = new CassetteLibraryApp();
  const origRender = CassetteLibraryApp.prototype.render;
  const origConfirm = globalThis.foundry.applications.api.DialogV2.confirm;
  CassetteLibraryApp.prototype.render = async function () {
    this.lastContext = await this._prepareContext({});
    appDom = buildLibraryDom(this.lastContext.selected);
    this.element = appDom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };
  try {
    await app.render();

    // 1. Concurrent edit while Delete confirmation dialog is open -> LIBRARY_CONFLICT (cassette preserved!)
    globalThis.foundry.applications.api.DialogV2.confirm = async () => {
      const ext = structuredClone(settingsStore.library);
      ext.cassettes[0].title = "Concurrent Edit";
      await writeLibraryAsAuthority(ext, { expectedRevision: 1 });
      return true;
    };
    await appDom.root.dispatch("click", { target: appDom.deleteBtn });
    assert.equal(settingsStore.library.cassettes.some(c => c.id === "tape-1"), true);
    assert.equal(settingsStore.library.revision, 2);
    assert.ok(notifications.some(n => n.level === "error" && /conflict|changed/i.test(n.msg)));

    // 2. Concurrent edit while Import confirmation dialog is open -> rejected without overwriting rev 2
    const importInput = createEl("INPUT", { attrs: { "data-cd-import-input": "" } });
    const importPayload = JSON.stringify({
      library: {
        schemaVersion: 4,
        revision: 1,
        cassettes: [{ id: "imp-1", title: "Imported", description: "", discovered: true, sort: 10, access: { mode: "unlocked", users: [], roles: [] }, effects: { preset: "clean", intensity: 0 }, label: { font: "" }, tracks: [] }]
      }
    });
    importInput.files = [{ name: "import.json", text: async () => importPayload }];
    importInput.value = "import.json";
    appDom.root.append(importInput);
    await app._onRender(app.lastContext, {});
    notifications.length = 0;
    globalThis.foundry.applications.api.DialogV2.confirm = async () => {
      const ext = structuredClone(settingsStore.library);
      ext.cassettes[0].title = "Concurrent Edit Rev 3";
      await writeLibraryAsAuthority(ext, { expectedRevision: 2 });
      return true;
    };
    await importInput.dispatch("change", {});
    assert.equal(settingsStore.library.revision, 3);
    assert.equal(settingsStore.library.cassettes.some(c => c.id === "imp-1"), false);
    assert.ok(notifications.some(n => n.level === "error" && /изменилась в другом окне/i.test(n.msg)));

    // 3. deleteCassette returning false (cassette removed externally before confirmation) does NOT toast "удалена"
    notifications.length = 0;
    globalThis.foundry.applications.api.DialogV2.confirm = async () => {
      settingsStore.library = {
        ...settingsStore.library,
        revision: 3,
        cassettes: settingsStore.library.cassettes.filter(c => c.id !== "tape-1")
      };
      invalidateLibraryCache();
      return true;
    };
    await appDom.root.dispatch("click", { target: appDom.deleteBtn });
    assert.equal(notifications.some(n => /кассета удалена/i.test(n.msg)), false);
    assert.equal(notifications.some(n => n.level === "warn" && /уже удалена/i.test(n.msg)), true);
  } finally {
    globalThis.foundry.applications.api.DialogV2.confirm = origConfirm;
    CassetteLibraryApp.prototype.render = origRender;
    await app.close();
  }
});

test("Audit r2: retro bar masks hidden cassette title/counter, OPEN updates img alt, keybinding checks event.repeat, controls guard & updateUser active refresh, and preview refreshEffects rejection", async () => {
  registerHooks();
  registerKeybindings();

  // 1. Keybinding checks Foundry v13 context.event.repeat
  const kb = keybindings.get(`${MODULE_ID}.toggleWidget`);
  assert.equal(kb.onDown({ event: { repeat: true } }), false);

  // 2. ui.controls.rendered === false skips render
  controlsRenderCalls = 0;
  globalThis.ui.controls.rendered = false;
  globalThis.Hooks.callAll(HOOKS.permissionsChanged);
  assert.equal(controlsRenderCalls, 0);
  delete globalThis.ui.controls.rendered;

  // 3. Unauthorized player sees masked retro bar ("--/--" & "Скрытая запись") and updated OPEN img alt
  globalThis.game.user = globalThis.game.users.get("p1");
  settingsStore.permissions.defaultPlayer.browseUnlocked = false;
  settingsStore.deckState = { ...settingsStore.deckState, seq: 20, cassetteId: "tape-secret", trackId: "tr-s1", lidOpen: true };
  const dom = buildWidgetDom({ includeDrawer: false });
  const origRender = CassetteWidget.prototype.render;
  CassetteWidget.prototype.render = async function () {
    this.element = dom.appRoot;
    this.rendered = true;
    await this._onRender({}, {});
    return this;
  };
  try {
    const widget = await openWidget({ force: true, silent: true });
    assert.equal(dom.counter.textContent, "--/--");
    assert.equal(dom.ticker.textContent, "Скрытая запись");
    const openImg = dom.shell.querySelector('[data-button-id="open"] .cd-shell-button__image');
    assert.equal(openImg.alt, "Закрыть крышку плеера");

    settingsStore.deckState = { ...settingsStore.deckState, seq: 21, lidOpen: false };
    widget.cacheDeckState(settingsStore.deckState);
    assert.match(openImg.alt, /Открыть крышку/);

    const ctxResult = await buildWidgetContext({
      deckState: settingsStore.deckState,
      runtime: { command: null },
      resolveDuration: () => null,
      getVolumePercent: () => 80,
      isMomentaryPressed: () => false,
      preloadSummary: () => ""
    });
    assert.equal(ctxResult.context.trackCounter, "--/--");
    assert.equal(ctxResult.context.tickerText, "Скрытая запись");
  } finally {
    CassetteWidget.prototype.render = origRender;
  }

  // 4. updateUser({ active: false }) triggers refreshUsers()
  globalThis.game.user = globalThis.game.users.get("gm");
  let userRefreshes = 0;
  const origRefreshUsers = CassetteLibraryApp.prototype.refreshUsers;
  const origLibRender = CassetteLibraryApp.prototype.render;
  CassetteLibraryApp.prototype.render = async function () { this.rendered = true; return this; };
  CassetteLibraryApp.prototype.refreshUsers = () => { userRefreshes += 1; };
  const openedLib = await openLibraryApp();
  try {
    globalThis.Hooks.callAll("updateUser", globalThis.game.users.get("p1"), { active: false });
    assert.equal(userRefreshes, 1);
  } finally {
    CassetteLibraryApp.prototype.refreshUsers = origRefreshUsers;
    CassetteLibraryApp.prototype.render = origLibRender;
    await openedLib.close();
  }

  // 5. LibraryPreviewController.updateEffects handles rejecting refreshEffects without unhandled rejection
  const ctrl = new LibraryPreviewController({
    createHandle: (filePath, opts) => ({
      path: filePath,
      playing: false,
      opts,
      async play() { this.playing = true; return { ok: true }; },
      async refreshEffects() { throw new Error("DSP graph error"); },
      setVolume() {},
      destroy() { this.playing = false; }
    })
  });
  await ctrl.toggleTrack({ cassetteId: "c1", trackId: "t1", path: "audio/1.mp3", effects: { preset: "old-tape", intensity: 1 } });
  const failed = await ctrl.updateEffects({ preset: "ruined", intensity: 2 });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /DSP graph error/);
  ctrl.stop();
});

// ---------------- REGRESSION TESTS FOR ASTRA PR #7 REVIEW (8 FINDINGS) ----------------

test("Hardening #1 & #5: edits during async Save stay preserved and closing library during pending write never resurrects it", async () => {
  const { CassetteSocket } = await import("../scripts/core/socket.mjs");
  const gm2 = { id: "gm2", name: "GM2", active: true, isGM: true, role: 4 };
  const gm1 = globalThis.game.users.get("gm");
  const origUsersGet = globalThis.game.users.get;
  globalThis.game.user = gm2;
  globalThis.game.users.activeGM = gm1;
  globalThis.game.users.contents = [gm1, gm2, globalThis.game.users.get("p1")];
  globalThis.game.users.get = (id) => (id === "gm2" ? gm2 : origUsersGet(id));

  let appDom;
  let renderCount = 0;
  let releaseWrite;
  let lastWrittenPayload = null;
  const app = new CassetteLibraryApp();
  const origRender = CassetteLibraryApp.prototype.render;
  const origSocketWrite = CassetteSocket.writeLibrary;
  CassetteLibraryApp.prototype.render = async function () {
    renderCount += 1;
    this.lastContext = await this._prepareContext({});
    appDom = buildLibraryDom(this.lastContext.selected);
    this.element = appDom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };
  try {
    await app.render();

    // 1. Start async Save, then type additional transcript text & add a track before Save resolves
    CassetteSocket.writeLibrary = async (library, { expectedRevision }) => {
      assert.equal(expectedRevision, 1);
      lastWrittenPayload = structuredClone(library);
      await new Promise(resolve => { releaseWrite = resolve; });
      const saved = structuredClone(library);
      saved.revision = 2;
      settingsStore.library = saved;
      invalidateLibraryCache();
      return structuredClone(saved);
    };
    appDom.titleInput.value = "First Snapshot";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const savePromise = appDom.root.dispatch("click", { target: appDom.saveBtn });
    await new Promise(resolve => setImmediate(resolve));

    // User keeps editing while Save is in flight
    const firstRow = [...appDom.rows.values()][0];
    const transcriptArea = firstRow.row.querySelector("[data-track-field='transcript']");
    transcriptArea.value = "Newer transcript typed mid-save";
    await transcriptArea.dispatch("input", { bubbles: true });
    await appDom.root.dispatch("click", { target: appDom.addTrackBtn });
    const rendersBeforeResolve = renderCount;

    releaseWrite();
    await savePromise;

    // Must NOT wipe newer edits or overwrite DOM with older snapshot
    assert.equal(renderCount, rendersBeforeResolve);
    assert.equal(lastWrittenPayload.cassettes[0].tracks.length, 2);
    assert.equal(app.lastContext.selected.tracks.length, 3);
    assert.equal(app.lastContext.selected.tracks[0].transcript, "Newer transcript typed mid-save");

    // Subsequent Save sends expectedRevision: 2 and persists newer edits
    CassetteSocket.writeLibrary = async (library, { expectedRevision }) => {
      assert.equal(expectedRevision, 2);
      const saved = structuredClone(library);
      saved.revision = 3;
      settingsStore.library = saved;
      invalidateLibraryCache();
      return structuredClone(saved);
    };
    await appDom.root.dispatch("click", { target: appDom.saveBtn });
    assert.equal(settingsStore.library.revision, 3);
    assert.equal(settingsStore.library.cassettes[0].tracks.length, 3);
    assert.equal(settingsStore.library.cassettes[0].tracks[0].transcript, "Newer transcript typed mid-save");

    // 2. Switching A -> B -> A during pending Save MUST NOT transfer rev 2 onto the re-opened rev 1 draft
    let rev3Payload = null;
    CassetteSocket.writeLibrary = async (library, { expectedRevision }) => {
      assert.equal(expectedRevision, 3);
      rev3Payload = structuredClone(library);
      await new Promise(resolve => { releaseWrite = resolve; });
      const saved = structuredClone(library);
      saved.revision = 4;
      settingsStore.library = saved;
      invalidateLibraryCache();
      return structuredClone(saved);
    };
    appDom.titleInput.value = "Saved Title Rev 4";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const switchRaceSave = appDom.root.dispatch("click", { target: appDom.saveBtn });
    await new Promise(resolve => setImmediate(resolve));

    // Switch away to tape-secret, then back to tape-1 while Save is still pending (re-reads rev 3!)
    confirmAnswer = true;
    await appDom.root.dispatch("click", { target: appDom.selectSecondBtn });
    const selectFirstBtn = appDom.root.append(createEl("BUTTON", { attrs: { "data-action": "select-cassette", "data-cassette-id": "tape-1" } }));
    await appDom.root.dispatch("click", { target: selectFirstBtn });
    const reopenedRow = [...appDom.rows.values()][0];
    const reopenedTranscript = reopenedRow.row.querySelector("[data-track-field='transcript']");
    reopenedTranscript.value = "Edited on stale reopened rev 3";
    await reopenedTranscript.dispatch("input", { bubbles: true });

    releaseWrite();
    await switchRaceSave;
    // Re-opened stale draft MUST surface conflict for rev 4 instead of getting base 4!
    assert.equal(rev3Payload.cassettes[0].title, "Saved Title Rev 4");
    assert.equal(app.lastContext.hasConflict, true);
    assert.equal(app.lastContext.conflictRevision, 4);
    await appDom.root.dispatch("click", { target: appDom.reloadBtn });

    // 3. Closing editor while a Save is pending MUST NOT resurrect/re-render the closed instance
    CassetteSocket.writeLibrary = async (library) => {
      await new Promise(resolve => { releaseWrite = resolve; });
      const saved = structuredClone(library);
      saved.revision = 5;
      settingsStore.library = saved;
      invalidateLibraryCache();
      return structuredClone(saved);
    };
    appDom.titleInput.value = "Save Then Close";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    const pendingSave = appDom.root.dispatch("click", { target: appDom.saveBtn });
    await new Promise(resolve => setImmediate(resolve));

    confirmAnswer = true;
    await app.close();
    const rendersAfterClose = renderCount;
    releaseWrite();
    await pendingSave;
    assert.equal(renderCount, rendersAfterClose);
    assert.equal(app.rendered, false);
  } finally {
    CassetteSocket.writeLibrary = origSocketWrite;
    CassetteLibraryApp.prototype.render = origRender;
    globalThis.game.users.get = origUsersGet;
    globalThis.game.user = gm1;
    globalThis.game.users.activeGM = gm1;
  }
});

test("Hardening #2: queued writeLibraryAsAuthority rejects after authority handoff inside queue callback", async () => {
  const gm1 = globalThis.game.users.get("gm");
  const gm2 = { id: "gm2", name: "GM2", active: true, isGM: true, role: 4 };
  const origSet = globalThis.game.settings.set;
  let releaseFirstSet;
  let setCalls = 0;

  globalThis.game.settings.set = async (mod, key, val) => {
    setCalls += 1;
    if (setCalls === 1) {
      await new Promise(resolve => { releaseFirstSet = resolve; });
    }
    return origSet(mod, key, val);
  };

  try {
    const lib1 = structuredClone(settingsStore.library);
    lib1.cassettes[0].title = "First GM1 Write";
    const p1 = writeLibraryAsAuthority(lib1, { expectedRevision: 1 });

    const lib2 = structuredClone(settingsStore.library);
    lib2.cassettes[0].title = "Stale Queued Write";
    const p2 = writeLibraryAsAuthority(lib2, { expectedRevision: 2 });

    await new Promise(resolve => setImmediate(resolve));
    // Authority moves to gm2 before queued write #2 runs
    globalThis.game.users.activeGM = gm2;
    releaseFirstSet();
    await p1;

    await assert.rejects(() => p2, (err) => err?.code === "AUTHORITY_MISMATCH");
    assert.equal(setCalls, 1);
    assert.equal(settingsStore.library.cassettes[0].title, "First GM1 Write");
  } finally {
    globalThis.game.settings.set = origSet;
    globalThis.game.users.activeGM = gm1;
  }
});

test("Hardening #3 & #4: hidden cassette masks physical sticker/alt/font and permission change clears transcript even during active drag", async () => {
  registerHooks();
  const player = globalThis.game.users.get("p1");
  globalThis.game.user = player;
  settingsStore.library.cassettes[1].label = { font: "SecretFont" };
  invalidateLibraryCache();

  // 1. Initial context & DOM patch mask physical sticker, dataset, alt, and custom font for hidden cassette
  settingsStore.deckState = { ...settingsStore.deckState, seq: 30, cassetteId: "tape-secret", trackId: "tr-s1", lidOpen: false };
  const ctxResult = await buildWidgetContext({
    deckState: settingsStore.deckState,
    runtime: { command: null },
    resolveDuration: () => null,
    getVolumePercent: () => 80,
    isMomentaryPressed: () => false,
    preloadSummary: () => ""
  });
  assert.equal(ctxResult.context.cassetteLabelText, "Скрытая запись");
  assert.equal(ctxResult.context.cassetteTitle, "Скрытая запись");
  assert.equal(ctxResult.context.trackTitle, "Скрытая запись");
  assert.doesNotMatch(ctxResult.context.cassetteTitleStyle, /SecretFont/);

  const dom = buildWidgetDom({ includeDrawer: true });
  let renderCalls = 0;
  const origRender = CassetteWidget.prototype.render;
  CassetteWidget.prototype.render = async function () {
    renderCalls += 1;
    this.element = dom.appRoot;
    this.rendered = true;
    await this._onRender({}, {});
    return this;
  };
  try {
    const widget = await openWidget({ force: true, silent: true });
    const stickerLabel = dom.shell.querySelector("[data-cd-cassette-title-text]");
    const baseImg = dom.shell.querySelector(".cd-player-shell__cassette-base");
    assert.equal(stickerLabel.textContent, "Скрытая запись");
    assert.equal(stickerLabel.dataset.cdOriginalText, "Скрытая запись");
    assert.equal(baseImg.alt, "Скрытая запись");
    assert.equal(stickerLabel.dataset.font, "");

    // 2. Player views visible cassette, opens transcript, begins dragging, then loses cassette access via role/permissions change
    settingsStore.library.cassettes[0].access = { mode: "roles", users: [], roles: ["2"] };
    player.role = 2;
    invalidateLibraryCache();
    settingsStore.deckState = { ...settingsStore.deckState, seq: 31, cassetteId: "tape-1", trackId: "tr-1" };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(stickerLabel.textContent, "Alpha Tape");

    await dom.appRoot.dispatch("click", { target: dom.transcriptBtn });
    assert.equal(dom.transcript.hidden, false);
    assert.equal(dom.transcript.textContent, "Visible transcript");

    // Start drag interaction (defers structural render)
    dom.shell.setPointerCapture = () => {};
    dom.shell.releasePointerCapture = () => {};
    await dom.shell.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 50, target: dom.shell });
    const rendersBeforeRevoke = renderCalls;

    // Revoke cassette access while dragging -> transcript & label MUST clear/mask synchronously!
    player.role = 1;
    globalThis.Hooks.callAll(HOOKS.permissionsChanged);
    assert.equal(renderCalls, rendersBeforeRevoke); // structural render still deferred during drag
    assert.equal(dom.transcript.hidden, true);
    assert.equal(dom.transcript.textContent, "");
    assert.equal(dom.transcriptBtn.hidden, true);
    assert.equal(dom.ticker.textContent, "Скрытая запись");
    assert.equal(dom.counter.textContent, "--/--");
    assert.equal(stickerLabel.textContent, "Скрытая запись");
    assert.equal(baseImg.alt, "Скрытая запись");

    // Even if visibility is retained, permissionsChanged still closes open transcript per §4.3
    player.role = 2;
    widget.cacheDeckState({ ...settingsStore.deckState, seq: 32 });
    await dom.appRoot.dispatch("click", { target: dom.transcriptBtn });
    assert.equal(dom.transcript.hidden, false);
    globalThis.Hooks.callAll(HOOKS.permissionsChanged);
    assert.equal(dom.transcript.hidden, true);
    assert.equal(dom.transcript.textContent, "");
  } finally {
    CassetteWidget.prototype.render = origRender;
    player.role = 1;
    globalThis.game.user = globalThis.game.users.get("gm");
  }
});

test("Hardening #6 & #8: Secondary GM conflict preserves actualRevision before echo, blocks stale rebase, and import backup failure does not report failed import", async () => {
  const { formatErrorResult } = await import("../scripts/core/utils.mjs");
  const { CassetteSocket } = await import("../scripts/core/socket.mjs");
  const gm2 = { id: "gm2", name: "GM2", active: true, isGM: true, role: 4 };
  const gm1 = globalThis.game.users.get("gm");
  const origUsersGet = globalThis.game.users.get;

  // 1. formatErrorResult preserves sanitized numeric revision details
  const formatted = formatErrorResult(
    Object.assign(new Error("conflict"), { code: "LIBRARY_CONFLICT", details: { expectedRevision: 10, actualRevision: 11, extraSecret: "drop" } })
  );
  assert.deepEqual(formatted.details, { expectedRevision: 10, actualRevision: 11 });

  // 2. Secondary GM receives LIBRARY_CONFLICT over socket BEFORE updateSetting(2) arrives
  globalThis.game.user = gm2;
  globalThis.game.users.activeGM = gm1;
  globalThis.game.users.contents = [gm1, gm2, globalThis.game.users.get("p1")];
  globalThis.game.users.get = (id) => (id === "gm2" ? gm2 : origUsersGet(id));

  let appDom;
  const app = new CassetteLibraryApp();
  const origRender = CassetteLibraryApp.prototype.render;
  const origSocket = CassetteSocket.socket;
  const origReady = CassetteSocket.ready;
  CassetteLibraryApp.prototype.render = async function () {
    this.lastContext = await this._prepareContext({});
    appDom = buildLibraryDom(this.lastContext.selected);
    this.element = appDom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };
  try {
    await app.render();
    CassetteSocket.ready = true;
    CassetteSocket.socket = {
      executeAsUser: async () => formatted
    };
    appDom.titleInput.value = "Conflicting Secondary Edit";
    await appDom.titleInput.dispatch("input", { bubbles: true });
    await appDom.root.dispatch("click", { target: appDom.saveBtn });

    // Conflict banner shows immediately with authority actualRevision: 11 even though local rev is still 1
    assert.equal(app.lastContext.hasConflict, true);
    assert.equal(app.lastContext.conflictRevision, 11);

    // #keepDraftAfterConflict MUST refuse rebasing while local revision (1) < conflictRevision (11)
    notifications.length = 0;
    await appDom.root.dispatch("click", { target: appDom.keepBtn });
    assert.equal(app.lastContext.hasConflict, true);
    assert.ok(notifications.some(n => n.level === "warn" && /дождитесь синхронизации/i.test(n.msg)));

    // 3. Import backup download failure does NOT falsely report "импорт не выполнен" and still finalizes UI
    globalThis.game.user = gm1;
    globalThis.game.users.activeGM = gm1;
    await appDom.root.dispatch("click", { target: appDom.reloadBtn });

    const importInput = createEl("INPUT", { attrs: { "data-cd-import-input": "" } });
    const importPayload = JSON.stringify({
      library: {
        schemaVersion: 4,
        revision: 1,
        cassettes: [{ id: "imp-ok", title: "Imported OK", description: "", discovered: true, sort: 10, access: { mode: "unlocked", users: [], roles: [] }, effects: { preset: "clean", intensity: 0 }, label: { font: "" }, tracks: [] }]
      }
    });
    importInput.files = [{ name: "import.json", text: async () => importPayload }];
    importInput.value = "import.json";
    appDom.root.append(importInput);
    await app._onRender(app.lastContext, {});

    const origSaveDataToFile = globalThis.foundry.utils.saveDataToFile;
    globalThis.foundry.utils.saveDataToFile = () => { throw new Error("Download blocked"); };
    notifications.length = 0;
    confirmAnswer = true;
    try {
      await importInput.dispatch("change", {});
      assert.equal(settingsStore.library.cassettes[0].id, "imp-ok");
      assert.equal(app.lastContext.selected.id, "imp-ok");
      assert.equal(notifications.some(n => /импорт не выполнен/i.test(n.msg)), false);
      assert.equal(notifications.some(n => n.level === "warn" && /библиотека импортирована.*резервную копию/i.test(n.msg)), true);
    } finally {
      globalThis.foundry.utils.saveDataToFile = origSaveDataToFile;
    }
  } finally {
    CassetteSocket.socket = origSocket;
    CassetteSocket.ready = origReady;
    CassetteLibraryApp.prototype.render = origRender;
    globalThis.game.users.get = origUsersGet;
    globalThis.game.user = gm1;
    globalThis.game.users.activeGM = gm1;
    await app.close();
  }
});

test("Hardening #7: CassetteButtonSfxApp catches async errors, blocks overlapping writes, preserves form inputs, and avoids unsafe rollback", async () => {
  const sfxApp = new CassetteButtonSfxApp();
  const root = createEl("DIV");
  const form = root.append(createEl("FORM", { attrs: { "data-cd-button-sfx-form": "" } }));
  const enabledInput = form.append(createEl("INPUT", { name: "enabled", value: "on", attrs: { name: "enabled" } }));
  enabledInput.type = "checkbox";
  enabledInput.checked = false;
  form.append(createEl("INPUT", { name: "volume", value: "70", attrs: { name: "volume" } }));
  const row = form.append(createEl("ARTICLE", { attrs: { "data-sfx-row": "", "data-sfx-action": "play" } }));
  const pathInput = row.append(createEl("INPUT", { name: "sfx.play", value: "modules/cassette-deck/assets/sfx/play.ogg", attrs: { name: "sfx.play", "data-sfx-path": "" } }));
  const saveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "save-sfx" } }));

  const origSet = globalThis.game.settings.set;
  let releaseFirst;
  let writeAttempts = 0;
  let renderCalls = 0;

  sfxApp.element = root;
  sfxApp.rendered = true;
  sfxApp.render = async () => { renderCalls += 1; return sfxApp; };
  await sfxApp._onRender({}, {});

  try {
    // 1. Overlapping save clicks only run one write; transportSfx writes first; failure on deckClickSfx
    // reports partial save WITHOUT rolling back world setting or re-rendering/wiping form inputs!
    settingsStore.deckClickSfx = true;
    globalThis.game.settings.set = async (mod, key, val) => {
      writeAttempts += 1;
      if (key === SETTINGS.transportSfx && writeAttempts === 1) {
        await new Promise(resolve => { releaseFirst = resolve; });
        settingsStore.transportSfx = val;
        return val;
      }
      if (key === SETTINGS.deckClickSfx) {
        throw new Error("DB write failed");
      }
      settingsStore[key] = val;
      return val;
    };

    const p1 = root.dispatch("click", { target: saveBtn });
    const p2 = root.dispatch("click", { target: saveBtn });
    assert.equal(writeAttempts, 1); // second click ignored while in flight
    releaseFirst();
    await Promise.all([p1, p2]);

    assert.equal(renderCalls, 0); // form inputs NOT wiped on error
    assert.equal(pathInput.value, "modules/cassette-deck/assets/sfx/play.ogg");
    assert.equal(writeAttempts, 2); // no compensating rollback write against world setting
    assert.ok(notifications.some(n => n.level === "error" && /частичное сохранение/i.test(n.msg)));

    // 2. First setting rejection (transportSfx) is caught in #onActionClick without unhandled rejection
    notifications.length = 0;
    globalThis.game.settings.set = async () => { throw new Error("First write failed"); };
    await root.dispatch("click", { target: saveBtn });
    assert.equal(renderCalls, 0);
    assert.ok(notifications.some(n => n.level === "error" && /First write failed/i.test(n.msg)));
  } finally {
    globalThis.game.settings.set = origSet;
    await sfxApp._preClose({});
  }
});

test("Smoke fix #1: resolveTranscriptPlacement flips above near bottom viewport edge and falls back to inset on cramped screens", async () => {
  // Plenty of space below -> opens below
  assert.deepEqual(
    resolveTranscriptPlacement({ top: 332, bottom: 360 }, { top: 60, height: 266 }, 1000),
    { placement: "below", maxHeight: 220 }
  );

  // Deck pushed to bottom edge of 1450x1000 viewport (dot smoke repro) -> flips above cleanly
  assert.deepEqual(
    resolveTranscriptPlacement({ top: 964, bottom: 992 }, { top: 690, height: 268 }, 1000),
    { placement: "above", maxHeight: 220 }
  );

  // Tight space above -> clamps above height to available space
  assert.deepEqual(
    resolveTranscriptPlacement({ top: 350, bottom: 380 }, { top: 140, height: 204 }, 420),
    { placement: "above", maxHeight: 122 }
  );

  // Cramped viewport where neither above nor below has minHeight -> inset inside shell
  assert.deepEqual(
    resolveTranscriptPlacement({ top: 280, bottom: 310 }, { top: 20, height: 256 }, 330),
    { placement: "inset", maxHeight: 208 }
  );

  // Live CassetteWidget DOM toggles .is-above when deck sits at bottom edge and clears it when moved up
  const widget = new CassetteWidget();
  const dom = buildWidgetDom();
  widget.element = dom.appRoot;
  widget.rendered = true;
  globalThis.window.innerHeight = 1000;
  dom.shell._rect = { left: 40, top: 690, right: 470, bottom: 958, width: 430, height: 268 };
  dom.retroBar._rect = { left: 40, top: 964, right: 470, bottom: 992, width: 430, height: 28 };
  await widget._onRender({}, {});

  try {
    await dom.appRoot.dispatch("click", { target: dom.transcriptBtn });
    assert.equal(dom.transcript.hidden, false);
    assert.equal(dom.transcript.classList.contains("is-above"), true);
    assert.equal(dom.transcript.classList.contains("is-inset"), false);
    assert.equal(dom.transcript.style.maxHeight, "220px");

    // Moving deck up returns transcript to below placement
    dom.shell._rect = { left: 40, top: 60, right: 470, bottom: 326, width: 430, height: 266 };
    dom.retroBar._rect = { left: 40, top: 332, right: 470, bottom: 360, width: 430, height: 28 };
    widget.cacheDeckState(settingsStore.deckState);
    assert.equal(dom.transcript.classList.contains("is-above"), false);
    assert.equal(dom.transcript.classList.contains("is-inset"), false);
    assert.equal(dom.transcript.style.maxHeight, "220px");
  } finally {
    await widget._preClose({});
  }
});
