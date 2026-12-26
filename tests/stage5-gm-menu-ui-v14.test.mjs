import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// ---------------- Minimal DOM & Foundry Harness ----------------

function makeClassList() {
  const set = new Set();
  return {
    add: (...c) => c.forEach((x) => x && set.add(x)),
    remove: (...c) => c.forEach((x) => set.delete(x)),
    toggle: (x, force) => (force === undefined ? (set.has(x) ? (set.delete(x), false) : (set.add(x), true)) : (force ? (set.add(x), true) : (set.delete(x), false))),
    contains: (x) => set.has(x)
  };
}

function matchesSelector(el, sel) {
  if (!el || !sel) return false;
  return sel.split(",").some((part) => {
    const s = part.trim();
    if (!s) return false;
    let rest = s;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (String(el.tagName || "").toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const attrRe = /\[([^\]=^$*]+)(?:(\^?=)["']?([^"'\]]*)["']?)?\]/g;
    let m;
    while ((m = attrRe.exec(rest)) !== null) {
      const [, attr, op, val] = m;
      const got = el.getAttribute?.(attr);
      if (op === "=") {
        if (String(got ?? "") !== val) return false;
      } else if (op === "^=") {
        if (!String(got ?? "").startsWith(val)) return false;
      } else if (got === null || got === undefined) {
        return false;
      }
    }
    rest = rest.replace(attrRe, "");
    const classes = rest.match(/\.[a-zA-Z0-9_-]+/g) ?? [];
    for (const cls of classes) {
      if (!el.classList?.contains?.(cls.slice(1))) return false;
    }
    return true;
  });
}

function createEl(tag = "DIV", { attrs = {}, dataset = {}, value = "", name = "", type = "", checked = false, disabled = false, classes = [] } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  if (name && !attrMap.has("name")) attrMap.set("name", name);
  if (type && !attrMap.has("type")) attrMap.set("type", type);
  const ds = { ...dataset };
  for (const [k, v] of attrMap.entries()) {
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      ds[camel] = String(v);
    }
  }
  const el = {
    tagName: tag.toUpperCase(),
    classList: makeClassList(),
    dataset: ds,
    children: [],
    parentElement: null,
    hidden: false,
    disabled,
    isConnected: true,
    value,
    name,
    type,
    checked,
    scrollTop: 0,
    textContent: "",
    title: "",
    focused: false,
    focus() { el.focused = true; },
    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = el;
        el.children.push(node);
      }
      return nodes[0];
    },
    getAttribute(key) {
      if (key === "name" && el.name) return el.name;
      if (key === "type" && el.type) return el.type;
      if (key.startsWith("data-")) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (camel in el.dataset) return el.dataset[camel];
      }
      return attrMap.has(key) ? attrMap.get(key) : null;
    },
    setAttribute(key, val) {
      attrMap.set(key, String(val));
      if (key.startsWith("data-")) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = String(val);
      }
    },
    removeAttribute(key) {
      attrMap.delete(key);
      if (key.startsWith("data-")) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete el.dataset[camel];
      }
    },
    matches(sel) { return matchesSelector(el, sel); },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
    addEventListener(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, new Set());
      listeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      listeners.get(evt)?.delete(fn);
    },
    async dispatch(evt, eventObj = {}) {
      const e = {
        type: evt,
        target: eventObj.target ?? el,
        currentTarget: el,
        preventDefault() { e.defaultPrevented = true; },
        defaultPrevented: false,
        ...eventObj
      };
      let cur = el;
      while (cur) {
        e.currentTarget = cur;
        const set = cur._listeners?.get(evt);
        if (set) {
          for (const fn of [...set]) await fn(e);
        }
        if (!eventObj.bubbles) break;
        cur = cur.parentElement;
      }
      return e;
    },
    _listeners: listeners
  };
  el.classList.add(...classes);
  return el;
}

class MockFormData {
  constructor(form) {
    this._map = new Map();
    const walk = (n) => {
      for (const c of n.children) {
        if (c.name) {
          if (c.type === "checkbox") {
            if (c.checked) this._map.set(c.name, c.value || "on");
          } else {
            this._map.set(c.name, c.value ?? "");
          }
        }
        walk(c);
      }
    };
    walk(form);
  }
  get(key) { return this._map.has(key) ? this._map.get(key) : null; }
}
globalThis.FormData = MockFormData;

const hookRegistry = new Map();
const notifications = [];
let confirmCalls = [];
let confirmAnswer = true;
const settingsStore = {};

const gmUser = { id: "gm", name: "GM", isGM: true, active: true, role: 4 };
const player1 = { id: "p1", name: "Alice", isGM: false, active: true, role: 1 };
const player2 = { id: "p2", name: "Bob", isGM: false, active: false, role: 1 };

function resetStore() {
  Object.keys(settingsStore).forEach((k) => delete settingsStore[k]);
  Object.assign(settingsStore, {
    debug: false,
    effectsEnabled: true,
    deckClickSfx: true,
    fadeMs: 160,
    personalVolume: 0.8,
    personalMute: false,
    preloadStrategy: "cassette",
    preloadNextTrack: true,
    preloadMaxEntries: 40,
    preloadConcurrency: 4,
    syncPulseInterval: 10,
    transportSfx: {
      schemaVersion: 1,
      volume: 0.7,
      fallbackSynth: true,
      actions: { play: "modules/cassette-deck/assets/sfx/play.ogg", pause: "", stop: "", rew: "", fwd: "", open: "", close: "", select: "" }
    },
    permissions: {
      schemaVersion: 2,
      defaultPlayer: {
        openWidget: true,
        browseUnlocked: true,
        selectCassette: false,
        play: false,
        pause: false,
        stop: false,
        seek: false,
        nextPrev: false,
        volume: false
      },
      users: {
        p1: { play: true }
      }
    },
    library: {
      schemaVersion: 4,
      revision: 1,
      cassettes: [
        {
          id: "c1",
          title: "Alpha Signal",
          description: "First recording",
          discovered: true,
          sort: 10,
          access: { mode: "unlocked", users: [], roles: [] },
          effects: { preset: "clean", intensity: 1 },
          label: { font: "" },
          tracks: [
            { id: "t1", title: "Intro", path: "audio/intro.ogg", transcript: "", tags: ["lore"], duration: 125 },
            { id: "t2", title: "Signal", path: "audio/signal.ogg", transcript: "", tags: ["radio"], duration: null }
          ]
        },
        {
          id: "c2",
          title: "Bunker Log",
          description: "Hidden bunker audio",
          discovered: false,
          sort: 20,
          access: { mode: "unlocked", users: [], roles: [] },
          effects: { preset: "old-tape", intensity: 2 },
          label: { font: "" },
          tracks: [
            { id: "t3", title: "Emergency", path: "audio/bunker.mp3", transcript: "", tags: ["bunker", "alarm"], duration: null }
          ]
        }
      ]
    },
    deckState: {
      schemaVersion: 2,
      seq: 1,
      playbackSeq: 1,
      status: "stopped",
      lidOpen: false,
      cassetteId: "c1",
      trackId: "t1",
      trackPath: "audio/intro.ogg",
      offset: 0,
      duration: 125,
      volume: 0.8
    },
    widgetState: { open: false, minimized: false, lidOpen: false }
  });
  notifications.length = 0;
  confirmCalls = [];
  confirmAnswer = true;
}

class BaseAppV2 {
  constructor() {
    this.rendered = false;
    this.element = null;
    this.bringToFrontCalls = 0;
  }
  async _prepareContext(options) { return { ...options }; }
  async _onRender() {}
  async render() {
    this.lastContext = await this._prepareContext({});
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  }
  bringToFront() { this.bringToFrontCalls += 1; }
  async close(options = {}) {
    await this._preClose?.(options);
    this.rendered = false;
    return this;
  }
  async _preClose() {}
}

globalThis.window = globalThis;
globalThis.Event = class MockEvent {
  constructor(type, opts = {}) { this.type = type; this.bubbles = Boolean(opts.bubbles); }
};
globalThis.Hooks = {
  on(name, fn) {
    if (!hookRegistry.has(name)) hookRegistry.set(name, []);
    hookRegistry.get(name).push(fn);
  },
  callAll(name, ...args) {
    for (const fn of hookRegistry.get(name) ?? []) fn(...args);
  }
};
globalThis.ui = {
  notifications: {
    info: (msg) => notifications.push({ level: "info", msg }),
    warn: (msg) => notifications.push({ level: "warn", msg }),
    error: (msg) => notifications.push({ level: "error", msg })
  },
  controls: { rendered: true, render() {} }
};
globalThis.CONST = { USER_ROLES: { PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 } };
globalThis.foundry = {
  applications: {
    api: {
      ApplicationV2: BaseAppV2,
      HandlebarsApplicationMixin: (Base) => Base,
      DialogV2: {
        async confirm(opts) {
          confirmCalls.push(opts);
          return confirmAnswer;
        }
      }
    }
  },
  utils: {
    deepClone: (v) => structuredClone(v),
    mergeObject: (target, source, { inplace = false } = {}) => {
      const out = inplace ? target : structuredClone(target ?? {});
      const merge = (a, b) => {
        if (!b || typeof b !== "object") return a;
        for (const [k, v] of Object.entries(b)) {
          if (v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" && !Array.isArray(a[k])) {
            merge(a[k], v);
          } else {
            a[k] = structuredClone(v);
          }
        }
        return a;
      };
      return merge(out, source);
    },
    escapeHTML: (s) => String(s),
    randomID: () => `id-${Math.random().toString(36).slice(2, 8)}`,
    getRoute: (p) => p,
    saveDataToFile: () => {}
  }
};
globalThis.game = {
  version: "13.351",
  user: gmUser,
  time: { serverTime: Date.now() },
  modules: new Map([["cassette-deck", { version: "2.0.0", active: true }], ["socketlib", { active: true }]]),
  users: {
    contents: [gmUser, player1, player2],
    activeGM: gmUser,
    get: (id) => [gmUser, player1, player2].find((u) => u.id === id) ?? null
  },
  settings: {
    register: () => {},
    registerMenu: () => {},
    get: (_mod, key) => structuredClone(settingsStore[key]),
    set: async (_mod, key, val) => {
      settingsStore[key] = structuredClone(val);
      return val;
    }
  }
};

resetStore();

const { HOOKS, SETTINGS } = await import("../scripts/core/constants.mjs");
const { registerSettings } = await import("../scripts/core/settings.mjs");
const { registerHooks } = await import("../scripts/hooks.mjs");
const { DiagnosticsApp } = await import("../scripts/apps/diagnostics-app.mjs");
const { CassettePermissionsApp, openPermissionsApp } = await import("../scripts/apps/permissions-app.mjs");
const { CassetteButtonSfxApp, openButtonSfxApp } = await import("../scripts/apps/button-sfx-app.mjs");
const { CassetteLibraryApp, openLibraryApp } = await import("../scripts/apps/cassette-library-app.mjs");
const { EffectsService } = await import("../scripts/services/effects-service.mjs");
const { PreloadService } = await import("../scripts/services/preload-service.mjs");
const { getDiagnosticsSummary } = await import("../scripts/services/diagnostics-service.mjs");
const { invalidateLibraryCache, readLibrary } = await import("../scripts/services/library-service.mjs");
const { PERMISSION_DEFINITIONS } = await import("../scripts/core/permissions.mjs");

// ---------------- TESTS ----------------

test("§5.1 & §5.3: All 4 GM windows are resizable, register restricted Settings menu shortcuts, and reuse singletons", async () => {
  resetStore();
  assert.equal(DiagnosticsApp.DEFAULT_OPTIONS.window.resizable, true);
  assert.equal(CassettePermissionsApp.DEFAULT_OPTIONS.window.resizable, true);
  assert.equal(CassetteButtonSfxApp.DEFAULT_OPTIONS.window.resizable, true);
  assert.equal(CassetteLibraryApp.DEFAULT_OPTIONS.window.resizable, true);

  const menus = new Map();
  const prevRegMenu = game.settings.registerMenu;
  game.settings.registerMenu = (_mod, key, config) => menus.set(key, config);
  try {
    registerSettings();
    for (const key of [SETTINGS.libraryMenu, SETTINGS.permissionsMenu, SETTINGS.transportSfxMenu, SETTINGS.diagnosticsMenu]) {
      const menu = menus.get(key);
      assert.ok(menu, `Missing registerMenu entry for ${key}`);
      assert.equal(menu.restricted, true);
      assert.equal(typeof menu.type, "function");
      assert.ok(menu.type.prototype instanceof BaseAppV2);
    }

    // Launching Permissions twice via Settings menu launcher reuses existing rendered singleton without re-rendering over dirty state
    const origPermRender = CassettePermissionsApp.prototype.render;
    let permRenderCount = 0;
    CassettePermissionsApp.prototype.render = async function () {
      permRenderCount += 1;
      this.element = createEl("DIV");
      this.rendered = true;
      await this._onRender({}, {});
      return this;
    };
    try {
      const Launcher = menus.get(SETTINGS.permissionsMenu).type;
      const first = await new Launcher().render(true);
      const second = await new Launcher().render(true);
      assert.equal(first, second);
      assert.equal(permRenderCount, 1);
      assert.equal(first.bringToFrontCalls, 2);
      await first.close();
    } finally {
      CassettePermissionsApp.prototype.render = origPermRender;
    }

    // Same for Button SFX singleton launcher
    const origSfxRender = CassetteButtonSfxApp.prototype.render;
    let sfxRenderCount = 0;
    CassetteButtonSfxApp.prototype.render = async function () {
      sfxRenderCount += 1;
      this.element = createEl("DIV");
      this.rendered = true;
      await this._onRender({}, {});
      return this;
    };
    try {
      const SfxLauncher = menus.get(SETTINGS.transportSfxMenu).type;
      const first = await new SfxLauncher().render(true);
      const second = await new SfxLauncher().render(true);
      assert.equal(first, second);
      assert.equal(sfxRenderCount, 1);
      assert.equal(first.bringToFrontCalls, 2);
      await first.close();
    } finally {
      CassetteButtonSfxApp.prototype.render = origSfxRender;
    }
  } finally {
    game.settings.registerMenu = prevRegMenu;
  }
});

test("§5.3: getSceneControlButtons hook isolates exceptions for Foundry v14 compatibility", () => {
  resetStore();
  hookRegistry.clear();
  registerHooks();

  const brokenControls = {
    get tokens() { throw new Error("v14 shape changed"); }
  };
  assert.doesNotThrow(() => {
    Hooks.callAll("getSceneControlButtons", brokenControls);
  });

  // Valid v13/v14 object shape still registers the Cassette Deck token tool
  const controls = { tokens: { tools: { existing: { order: 3 } } } };
  Hooks.callAll("getSceneControlButtons", controls);
  assert.ok(controls.tokens.tools.cassetteDeck);
  assert.equal(controls.tokens.tools.cassetteDeck.order, 4);
  assert.equal(controls.tokens.tools.cassetteDeck.visible, true);
});

test("§5.1 & §5.2: DiagnosticsApp preserves scrollTop across refresh, exposes raw JSON size and localized sync label, copies values, and catches async errors", async () => {
  resetStore();
  invalidateLibraryCache();
  const summary = getDiagnosticsSummary();
  assert.equal(typeof summary.library.rawSizeBytes, "number");
  assert.ok(summary.library.rawSizeBytes > 50);

  // UTF-8 byte measurement accounts for multibyte Cyrillic characters accurately
  settingsStore.library.cassettes[0].title = "Новая кассета";
  invalidateLibraryCache();
  const utf8Summary = getDiagnosticsSummary();
  const serialized = JSON.stringify(readLibrary());
  const expectedUtf8Bytes = new TextEncoder().encode(serialized).length;
  assert.equal(utf8Summary.library.rawSizeBytes, expectedUtf8Bytes);
  assert.ok(utf8Summary.library.rawSizeBytes > serialized.length);

  const app = new DiagnosticsApp();
  let scroller;
  const origRender = BaseAppV2.prototype.render;
  app.render = function (opts = {}) {
    return DiagnosticsApp.prototype.render.call(this, opts);
  };
  BaseAppV2.prototype.render = async function () {
    this.lastContext = await this._prepareContext({});
    const root = createEl("DIV");
    scroller = root.append(createEl("DIV", { classes: ["cd-diagnostics"] }));
    const copyBtn = scroller.append(createEl("BUTTON", {
      attrs: { "data-action": "copy-text", "data-copy-value": "cmd-123", "data-copy-label": "commandId" }
    }));
    const repairBtn = scroller.append(createEl("BUTTON", { attrs: { "data-action": "repair-library" } }));
    root._copyBtn = copyBtn;
    root._repairBtn = repairBtn;
    this.element = root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };

  let copied = null;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (txt) => { copied = txt; } } }
  });

  try {
    await app.render();
    assert.equal(app.lastContext.syncActiveLabel, "нет");
    assert.match(app.lastContext.libraryRawSizeLabel, /(Б|КБ|МБ)$/);

    // Simulate user scrolling down, then refreshing -> scrollTop restored on newly rendered DOM
    scroller.scrollTop = 240;
    await app.render({ force: true });
    assert.equal(scroller.scrollTop, 240);

    // Copy action copies text and shows info notification
    await app.element.dispatch("click", { target: app.element._copyBtn });
    assert.equal(copied, "cmd-123");
    assert.ok(notifications.some((n) => n.level === "info" && /скопировано/i.test(n.msg)));

    // Async rejection inside #confirmAndRepairLibrary is caught by try/catch (return await)
    confirmAnswer = true;
    const origSet = game.settings.set;
    game.settings.set = async () => { throw new Error("Repair storage failed"); };
    notifications.length = 0;
    try {
      await app.element.dispatch("click", { target: app.element._repairBtn });
      assert.ok(notifications.some((n) => n.level === "error" && /Repair storage failed/.test(n.msg)));
    } finally {
      game.settings.set = origSet;
    }

    await app.close();
  } finally {
    BaseAppV2.prototype.render = origRender;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});

test("§5.2: CassettePermissionsApp presets are draft-only, sync inheritance/override indicators, protect dirty drafts from external updates & close, and support Ctrl+S", async () => {
  resetStore();
  hookRegistry.clear();
  registerHooks();

  function buildPermissionsDom(context) {
    const root = createEl("DIV");
    const wrap = root.append(createEl("DIV", { attrs: { "data-cd-permissions": "" } }));
    const saveBtn = wrap.append(createEl("BUTTON", { attrs: { "data-action": "save-permissions" }, classes: context.isDirty ? ["is-dirty"] : [] }));
    const dirtyBadge = saveBtn.append(createEl("SPAN", { attrs: { "data-cd-dirty-badge": "" } }));
    dirtyBadge.hidden = !context.isDirty;
    const banner = wrap.append(createEl("SECTION", { attrs: { "data-cd-permissions-external-banner": "" } }));
    banner.hidden = !context.hasExternalChange;
    const reloadBtn = banner.append(createEl("BUTTON", { attrs: { "data-action": "reload-permissions" } }));
    const resetBtn = wrap.append(createEl("BUTTON", { attrs: { "data-action": "reset-permissions" } }));

    const rowMap = new Map();
    for (const rowData of context.rows) {
      const tr = wrap.append(createEl("TR", { attrs: { "data-permission-row": "", "data-row-kind": rowData.kind, "data-row-id": rowData.id } }));
      const checks = new Map();
      for (const val of rowData.values) {
        const label = tr.append(createEl("LABEL", {
          classes: ["cd-permission-check", ...(rowData.isDefault ? [] : [val.overridden ? "is-overridden" : "is-inherited"])]
        }));
        const input = label.append(createEl("INPUT", {
          type: "checkbox",
          checked: val.checked,
          attrs: { "data-permission-key": val.key, "data-inherited": val.inherited ? "true" : "false" }
        }));
        const mark = label.append(createEl("SPAN", { classes: ["cd-permission-check__mark"] }));
        mark.hidden = !val.overridden;
        checks.set(val.key, { label, input, mark });
      }
      const presetSelect = tr.append(createEl("SELECT", { attrs: { "data-action-preset": "" }, value: "" }));
      rowMap.set(rowData.id, { tr, checks, presetSelect });
    }
    return { root, saveBtn, resetBtn, dirtyBadge, banner, reloadBtn, rowMap };
  }

  let dom;
  let renderCount = 0;
  const origRender = CassettePermissionsApp.prototype.render;
  CassettePermissionsApp.prototype.render = async function () {
    renderCount += 1;
    this.lastContext = await this._prepareContext({});
    dom = buildPermissionsDom(this.lastContext);
    this.element = dom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };

  let setCalls = 0;
  const origSet = game.settings.set;
  game.settings.set = async (...args) => { setCalls += 1; return origSet(...args); };

  try {
    const app = await openPermissionsApp();
    // Initial state: p1 has play=true (default is false) -> overridden=true, mark visible
    assert.equal(dom.rowMap.get("p1").checks.get("play").label.classList.contains("is-overridden"), true);
    assert.equal(dom.rowMap.get("p1").checks.get("play").mark.hidden, false);
    assert.equal(dom.rowMap.get("p1").checks.get("stop").label.classList.contains("is-inherited"), true);
    assert.equal(dom.dirtyBadge.hidden, true);

    // 1. Applying a preset via <select> modifies draft ONLY (zero settings writes!)
    const p2Preset = dom.rowMap.get("p2").presetSelect;
    p2Preset.value = "controller";
    await p2Preset.dispatch("change", { bubbles: true });
    assert.equal(setCalls, 0);
    assert.equal(p2Preset.value, "");
    assert.equal(dom.rowMap.get("p2").checks.get("play").input.checked, true);
    assert.equal(dom.rowMap.get("p2").checks.get("play").label.classList.contains("is-overridden"), true);
    assert.equal(dom.rowMap.get("p2").checks.get("play").mark.hidden, false);
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), true);
    assert.equal(dom.dirtyBadge.hidden, false);

    // 2. Setting a user's checkbox back to match default returns it to inherited (WYSIWYG parity with normalizePermissionOverrides)
    const p2Play = dom.rowMap.get("p2").checks.get("play");
    p2Play.input.checked = false;
    await p2Play.input.dispatch("change", { bubbles: true });
    assert.equal(p2Play.input.dataset.inherited, "true");
    assert.equal(p2Play.label.classList.contains("is-inherited"), true);
    assert.equal(p2Play.mark.hidden, true);

    // 3. External HOOKS.permissionsChanged and updateUser(active) while dirty reveal banner WITHOUT re-rendering/wiping draft
    const rendersBeforeExternal = renderCount;
    Hooks.callAll("updateUser", player2, { active: true });
    assert.equal(renderCount, rendersBeforeExternal);
    assert.equal(dom.banner.hidden, false);
    Hooks.callAll(HOOKS.permissionsChanged);
    assert.equal(renderCount, rendersBeforeExternal);
    assert.equal(dom.banner.hidden, false);
    assert.equal(dom.rowMap.get("p2").checks.get("stop").input.checked, true);

    // 4. close() prompts confirmation when dirty; cancelling keeps app open
    confirmAnswer = false;
    await app.close();
    assert.equal(app.rendered, true);
    assert.equal(confirmCalls.length, 1);

    // 5. Ctrl+S saves draft cleanly and clears dirty + external banner
    await dom.root.dispatch("keydown", { ctrlKey: true, key: "s" });
    await new Promise((r) => setImmediate(r));
    assert.equal(setCalls, 1);
    assert.equal(settingsStore.permissions.users.p2.stop, true);
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), false);
    assert.equal(dom.banner.hidden, true);

    // 6. Clean external update re-renders automatically
    const rendersBeforeCleanExternal = renderCount;
    Hooks.callAll(HOOKS.permissionsChanged);
    await new Promise((r) => setImmediate(r));
    assert.equal(renderCount, rendersBeforeCleanExternal + 1);

    // 7. External change arriving during a FAILED save is buffered and replayed onto the form (shows banner!)
    dom.rowMap.get("p2").presetSelect.value = "viewer";
    await dom.rowMap.get("p2").presetSelect.dispatch("change", { bubbles: true });
    let rejectSave;
    game.settings.set = async () => new Promise((_, reject) => { rejectSave = () => reject(new Error("Save failed")); });
    const failingSave = dom.root.dispatch("click", { target: dom.saveBtn });
    Hooks.callAll(HOOKS.permissionsChanged);
    assert.equal(dom.banner.hidden, true);
    rejectSave();
    await failingSave;
    await new Promise((r) => setImmediate(r));
    assert.equal(dom.banner.hidden, false);

    // 8. Edits made while await resetPermissions() is in flight are NOT wiped when reset resolves
    let resolveReset;
    game.settings.set = async (...args) => new Promise((resolve) => { resolveReset = () => resolve(origSet(...args)); });
    confirmAnswer = true;
    const rendersBeforeReset = renderCount;
    const pendingReset = dom.root.dispatch("click", { target: dom.resetBtn });
    await new Promise((r) => setImmediate(r));
    dom.rowMap.get("p1").presetSelect.value = "controller";
    await dom.rowMap.get("p1").presetSelect.dispatch("change", { bubbles: true });
    resolveReset();
    await pendingReset;
    assert.equal(renderCount, rendersBeforeReset);
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), true);
    assert.equal(dom.rowMap.get("p1").checks.get("stop").input.checked, true);

    confirmAnswer = true;
    await app.close();
  } finally {
    CassettePermissionsApp.prototype.render = origRender;
    game.settings.set = origSet;
  }
});

test("§5.2: CassetteButtonSfxApp confirms reset, syncs volume slider & aria-invalid, protects dirty draft, and reports distinct test outcomes", async () => {
  resetStore();
  hookRegistry.clear();
  registerHooks();

  function buildSfxDom(context) {
    const root = createEl("DIV");
    const form = root.append(createEl("FORM", { attrs: { "data-cd-button-sfx-form": "" } }));
    const resetBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "reset-sfx" } }));
    const saveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "save-sfx" }, classes: context.isDirty ? ["is-dirty"] : [] }));
    const dirtyBadge = saveBtn.append(createEl("SPAN", { attrs: { "data-cd-dirty-badge": "" } }));
    dirtyBadge.hidden = !context.isDirty;
    const banner = form.append(createEl("SECTION", { attrs: { "data-cd-sfx-external-banner": "" } }));
    banner.hidden = !context.hasExternalChange;
    const reloadBtn = banner.append(createEl("BUTTON", { attrs: { "data-action": "reload-sfx" } }));

    const enabledCheck = form.append(createEl("INPUT", { type: "checkbox", name: "enabled", value: "on", checked: context.enabled }));
    const fallbackCheck = form.append(createEl("INPUT", { type: "checkbox", name: "fallbackSynth", value: "on", checked: context.fallbackSynth }));
    const volRange = form.append(createEl("INPUT", { type: "range", value: String(context.volume), attrs: { "data-sfx-volume-range": "" } }));
    const volNumber = form.append(createEl("INPUT", { type: "number", name: "volume", value: String(context.volume), attrs: { "data-sfx-volume-number": "" } }));

    const rows = new Map();
    for (const action of context.actions) {
      const row = form.append(createEl("ARTICLE", { attrs: { "data-sfx-row": "", "data-sfx-action": action.id }, classes: action.pathIsInvalid ? ["is-invalid"] : [] }));
      const input = row.append(createEl("INPUT", {
        type: "text",
        name: `sfx.${action.id}`,
        value: action.path,
        attrs: {
          "data-sfx-path": "",
          "aria-invalid": String(Boolean(action.pathIsInvalid)),
          ...(action.pathIsInvalid ? { "aria-describedby": `cd-sfx-warning-${action.id}` } : {})
        }
      }));
      const warning = row.append(createEl("SMALL", { attrs: { "data-sfx-warning": "", id: `cd-sfx-warning-${action.id}` } }));
      warning.hidden = !action.pathIsInvalid;
      const testBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "test-sfx", "data-sfx-action": action.id } }));
      rows.set(action.id, { row, input, warning, testBtn });
    }
    return { root, form, resetBtn, saveBtn, dirtyBadge, banner, reloadBtn, enabledCheck, fallbackCheck, volRange, volNumber, rows };
  }

  let dom;
  let renderCount = 0;
  const origRender = CassetteButtonSfxApp.prototype.render;
  CassetteButtonSfxApp.prototype.render = async function () {
    renderCount += 1;
    this.lastContext = await this._prepareContext({});
    dom = buildSfxDom(this.lastContext);
    this.element = dom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };

  const origPlayClick = EffectsService.playTransportClick;
  try {
    const app = await openButtonSfxApp();

    // 1. Volume slider syncs numeric input and marks dirty
    dom.volRange.value = "45";
    await dom.volRange.dispatch("input", { bubbles: true });
    assert.equal(dom.volNumber.value, "45");
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), true);
    assert.equal(dom.dirtyBadge.hidden, false);

    // 2. Live invalid path sets aria-invalid="true" & aria-describedby + reveals warning, then removes aria-describedby on valid path
    const playRow = dom.rows.get("play");
    assert.equal(playRow.input.getAttribute("aria-describedby"), null);
    playRow.input.value = "../bad.ogg";
    await playRow.input.dispatch("input", { bubbles: true });
    assert.equal(playRow.row.classList.contains("is-invalid"), true);
    assert.equal(playRow.input.getAttribute("aria-invalid"), "true");
    assert.equal(playRow.input.getAttribute("aria-describedby"), "cd-sfx-warning-play");
    assert.equal(playRow.warning.hidden, false);

    playRow.input.value = "modules/cassette-deck/assets/sfx/play.ogg";
    await playRow.input.dispatch("input", { bubbles: true });
    assert.equal(playRow.row.classList.contains("is-invalid"), false);
    assert.equal(playRow.input.getAttribute("aria-invalid"), "false");
    assert.equal(playRow.input.getAttribute("aria-describedby"), null);
    assert.equal(playRow.warning.hidden, true);

    // 3. Reset requires confirmation and discloses re-enabling button sounds
    confirmAnswer = false;
    confirmCalls.length = 0;
    await dom.root.dispatch("click", { target: dom.resetBtn });
    assert.equal(confirmCalls.length, 1);
    assert.match(confirmCalls[0].content, /Включить звуки кнопок/);
    assert.equal(settingsStore.transportSfx.actions.play, "modules/cassette-deck/assets/sfx/play.ogg");

    // 4. External transportSfxChanged while dirty shows banner without wiping form
    const rendersBeforeExt = renderCount;
    Hooks.callAll(HOOKS.transportSfxChanged);
    assert.equal(renderCount, rendersBeforeExt);
    assert.equal(dom.banner.hidden, false);
    assert.equal(dom.volNumber.value, "45");

    // 5. Close prompts while dirty
    confirmAnswer = false;
    await app.close();
    assert.equal(app.rendered, true);

    // 6. Test button distinguishes fallbackUsed, muted, file-failed
    notifications.length = 0;
    EffectsService.playTransportClick = async () => ({ ok: true, mode: "synth", fallbackUsed: true, reason: "file-fallback" });
    await dom.root.dispatch("click", { target: playRow.testBtn });
    assert.ok(notifications.some((n) => n.level === "warn" && /fallback/i.test(n.msg)));

    notifications.length = 0;
    EffectsService.playTransportClick = async () => ({ ok: false, mode: "none", fallbackUsed: false, reason: "muted" });
    await dom.root.dispatch("click", { target: playRow.testBtn });
    assert.ok(notifications.some((n) => n.level === "warn" && /личный звук/i.test(n.msg)));

    notifications.length = 0;
    EffectsService.playTransportClick = async () => ({ ok: false, mode: "none", fallbackUsed: false, reason: "file-failed" });
    await dom.root.dispatch("click", { target: playRow.testBtn });
    assert.ok(notifications.some((n) => n.level === "warn" && /не удалось воспроизвести/i.test(n.msg)));

    // 7. Confirmed reset restores defaults & clears dirty
    confirmAnswer = true;
    settingsStore.deckClickSfx = false;
    await dom.root.dispatch("click", { target: dom.resetBtn });
    assert.equal(settingsStore.deckClickSfx, true);
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), false);

    // 8. External transportSfxChanged during FAILED save is buffered and replayed (reveals banner)
    const origSet = game.settings.set;
    try {
      dom.volRange.value = "55";
      await dom.volRange.dispatch("input", { bubbles: true });
      let rejectSfx;
      game.settings.set = async () => new Promise((_, reject) => { rejectSfx = () => reject(new Error("SFX write failed")); });
      const failingSave = dom.root.dispatch("click", { target: dom.saveBtn });
      Hooks.callAll(HOOKS.transportSfxChanged);
      assert.equal(dom.banner.hidden, true);
      rejectSfx();
      await failingSave;
      await new Promise((r) => setImmediate(r));
      assert.equal(dom.banner.hidden, false);

      // 9. Edits made while await reset is in flight are preserved
      let resolveReset;
      game.settings.set = async (...args) => new Promise((resolve) => { resolveReset = () => resolve(origSet(...args)); });
      confirmAnswer = true;
      const rendersBeforeReset = renderCount;
      const pendingReset = dom.root.dispatch("click", { target: dom.resetBtn });
      await new Promise((r) => setImmediate(r));
      dom.volRange.value = "92";
      await dom.volRange.dispatch("input", { bubbles: true });
      resolveReset();
      await pendingReset;
      assert.equal(renderCount, rendersBeforeReset);
      assert.equal(dom.saveBtn.classList.contains("is-dirty"), true);
      assert.equal(dom.volNumber.value, "92");
    } finally {
      game.settings.set = origSet;
    }

    confirmAnswer = true;
    await app.close();
  } finally {
    EffectsService.playTransportClick = origPlayClick;
    CassetteButtonSfxApp.prototype.render = origRender;
  }
});

test("§5.2: CassetteLibraryApp filters sidebar without dirtying, validates track paths live, disables impossible moves, shows known durations without preloading, restores scroll/focus, and supports Ctrl+S", async () => {
  resetStore();
  invalidateLibraryCache();
  PreloadService.clear();
  PreloadService.recordDuration("audio/signal.ogg", 215);

  let preloadCalls = 0;
  const origPreloadTrack = PreloadService.preloadTrack;
  PreloadService.preloadTrack = async (...args) => { preloadCalls += 1; return origPreloadTrack.apply(PreloadService, args); };

  function buildLibraryDom(context) {
    const root = createEl("DIV");
    const filterInput = root.append(createEl("INPUT", { type: "search", value: context.searchQuery, attrs: { "data-cd-library-filter": "" } }));
    const sidebarList = root.append(createEl("DIV", { classes: ["cd-library-list"] }));
    const sidebarItems = new Map();
    for (const c of context.cassettes) {
      const btn = sidebarList.append(createEl("BUTTON", { attrs: { "data-action": "select-cassette", "data-cassette-id": c.id, "data-search-text": c.searchText } }));
      btn.hidden = c.hiddenByFilter;
      sidebarItems.set(c.id, btn);
    }

    const editor = root.append(createEl("MAIN", { classes: ["cd-library__editor"] }));
    const form = editor.append(createEl("FORM", { attrs: { "data-cd-library-form": "" } }));
    form.append(createEl("INPUT", { name: "id", value: context.selected.id }));
    const titleInput = form.append(createEl("INPUT", { name: "title", value: context.selected.title }));
    form.append(createEl("INPUT", { name: "sort", value: String(context.selected.sort) }));
    form.append(createEl("SELECT", { name: "accessMode", value: context.selected.access.mode }));
    form.append(createEl("SELECT", { name: "effectPreset", value: context.selected.effects.preset }));
    form.append(createEl("INPUT", { name: "effectIntensity", value: String(context.selected.effects.intensity) }));
    const saveBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "save-cassette" }, classes: context.isDirty ? ["is-dirty"] : [] }));
    const dirtyBadge = saveBtn.append(createEl("SPAN", { attrs: { "data-cd-dirty-badge": "" } }));
    dirtyBadge.hidden = !context.isDirty;
    const addTrackBtn = form.append(createEl("BUTTON", { attrs: { "data-action": "add-track" } }));

    const rows = new Map();
    for (const t of context.selected.tracks) {
      const row = form.append(createEl("ARTICLE", { attrs: { "data-track-row": "", "data-track-id": t.id }, classes: t.pathIsInvalid ? ["is-invalid"] : [] }));
      const tTitle = row.append(createEl("INPUT", { attrs: { "data-track-field": "title" }, value: t.title }));
      const tPath = row.append(createEl("INPUT", { attrs: { "data-track-field": "path", "aria-invalid": String(Boolean(t.pathIsInvalid)) }, value: t.path }));
      const tWarning = row.append(createEl("P", { attrs: { "data-track-warning": "" } }));
      tWarning.hidden = !t.pathIsInvalid;
      const moveUpBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "move-track-up" }, disabled: t.isFirst }));
      const moveDownBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "move-track-down" }, disabled: t.isLast }));
      const removeBtn = row.append(createEl("BUTTON", { attrs: { "data-action": "remove-track" } }));
      rows.set(t.id, { row, tTitle, tPath, tWarning, moveUpBtn, moveDownBtn, removeBtn });
    }
    return { root, filterInput, sidebarList, sidebarItems, editor, form, titleInput, saveBtn, dirtyBadge, addTrackBtn, rows };
  }

  let dom;
  const origRender = CassetteLibraryApp.prototype.render;
  CassetteLibraryApp.prototype.render = async function () {
    this.lastContext = await this._prepareContext({});
    dom = buildLibraryDom(this.lastContext);
    this.element = dom.root;
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  };

  try {
    const app = await openLibraryApp();

    // 1. libraryRawSize removed from editor context; known durations shown WITHOUT triggering PreloadService.preloadTrack
    assert.equal("libraryRawSize" in app.lastContext, false);
    assert.equal(preloadCalls, 0);
    assert.equal(app.lastContext.selected.tracks[0].durationLabel, "02:05");
    assert.equal(app.lastContext.selected.tracks[1].durationLabel, "03:35");

    // 2. Impossible reorder flags disabled at edges
    assert.equal(app.lastContext.canMoveCassetteUp, false);
    assert.equal(app.lastContext.canMoveCassetteDown, true);
    assert.equal(app.lastContext.selected.tracks[0].isFirst, true);
    assert.equal(app.lastContext.selected.tracks[0].isLast, false);
    assert.equal(app.lastContext.selected.tracks[1].isFirst, false);
    assert.equal(app.lastContext.selected.tracks[1].isLast, true);

    // 3. Sidebar search filters live by title/tags WITHOUT marking dirty
    dom.filterInput.value = "bunker";
    await dom.filterInput.dispatch("input", { bubbles: true });
    assert.equal(dom.sidebarItems.get("c1").hidden, true);
    assert.equal(dom.sidebarItems.get("c2").hidden, false);
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), false);
    assert.equal(dom.dirtyBadge.hidden, true);

    // 4. Live track path validation updates .is-invalid, aria-invalid, aria-describedby, and [data-track-warning] + marks dirty
    const row1 = dom.rows.get("t1");
    assert.equal(row1.tPath.getAttribute("aria-describedby"), null);
    row1.tPath.value = "https://remote.example/bad.mp3";
    await row1.tPath.dispatch("input", { bubbles: true });
    assert.equal(row1.row.classList.contains("is-invalid"), true);
    assert.equal(row1.tPath.getAttribute("aria-invalid"), "true");
    assert.equal(row1.tPath.getAttribute("aria-describedby"), "cd-track-warning-t1");
    assert.equal(row1.tWarning.hidden, false);
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), true);
    assert.equal(dom.dirtyBadge.hidden, false);

    row1.tPath.value = "audio/intro.ogg";
    await row1.tPath.dispatch("input", { bubbles: true });
    assert.equal(row1.row.classList.contains("is-invalid"), false);
    assert.equal(row1.tPath.getAttribute("aria-invalid"), "false");
    assert.equal(row1.tPath.getAttribute("aria-describedby"), null);
    assert.equal(row1.tWarning.hidden, true);

    // 5. Scroll & focus restoration across local track add and move, preserving sidebar filter
    dom.editor.scrollTop = 310;
    dom.sidebarList.scrollTop = 45;
    await dom.root.dispatch("click", { target: dom.addTrackBtn });
    assert.equal(dom.editor.scrollTop, 310);
    assert.equal(dom.sidebarList.scrollTop, 45);
    assert.equal(dom.filterInput.value, "bunker");
    assert.equal(dom.sidebarItems.get("c1").hidden, true);
    const addedTrack = app.lastContext.selected.tracks.at(-1);
    assert.equal(dom.rows.get(addedTrack.id).tTitle.focused, true);

    // Move newly added last track up -> focus follows move-track-up button
    dom.editor.scrollTop = 420;
    await dom.root.dispatch("click", { target: dom.rows.get(addedTrack.id).moveUpBtn });
    assert.equal(dom.editor.scrollTop, 420);
    assert.equal(dom.rows.get(addedTrack.id).moveUpBtn.focused, true);

    // 6. Ctrl+S saves dirty draft cleanly
    dom.titleInput.value = "Alpha Signal Edited";
    await dom.titleInput.dispatch("input", { bubbles: true });
    await dom.root.dispatch("keydown", { ctrlKey: true, key: "s" });
    await new Promise((r) => setImmediate(r));
    assert.equal(settingsStore.library.cassettes[0].title, "Alpha Signal Edited");
    assert.equal(dom.saveBtn.classList.contains("is-dirty"), false);

    await app.close();
  } finally {
    PreloadService.preloadTrack = origPreloadTrack;
    CassetteLibraryApp.prototype.render = origRender;
    PreloadService.clear();
  }
});

test("§5.1–§5.3: CSS container queries, bounded scroll, shared primitives, template a11y, and manifest invariants hold", () => {
  const baseCss = fs.readFileSync(path.resolve("styles/base.css"), "utf8");
  const diagCss = fs.readFileSync(path.resolve("styles/diagnostics.css"), "utf8");
  const permCss = fs.readFileSync(path.resolve("styles/permissions.css"), "utf8");
  const sfxCss = fs.readFileSync(path.resolve("styles/button-sfx.css"), "utf8");
  const libCss = fs.readFileSync(path.resolve("styles/library.css"), "utf8");

  // Shared primitives in base.css
  assert.match(baseCss, /\.cd-dirty-badge/);
  assert.match(baseCss, /\.cd-external-banner/);
  assert.match(baseCss, /\.cd-check-field/);
  assert.match(baseCss, /\.cd-input-row/);

  // Window-aware @container queries (not viewport @media) across all 4 GM windows
  for (const [name, css] of [["diagnostics", diagCss], ["permissions", permCss], ["button-sfx", sfxCss], ["library", libCss]]) {
    assert.match(css, /container-type:\s*inline-size/, `${name}.css must declare container-type: inline-size`);
    assert.match(css, /@container\s*\(max-width:/, `${name}.css must use @container breakpoint`);
    assert.doesNotMatch(css, /@media\s*\(max-width:/, `${name}.css should not use viewport @media breakpoint`);
    assert.doesNotMatch(css, /min-height:\s*(520|560)px/, `${name}.css must not lock rigid min-height`);
  }

  // Diagnostics bounded scroll containment
  assert.match(diagCss, /\.cd-diagnostics-app\s+\.window-content[\s\S]*flex-direction:\s*column/);
  assert.match(diagCss, /\.cd-diagnostics\s*\{[\s\S]*height:\s*100%[\s\S]*min-height:\s*0/);

  // Checkbox exclusion from text input styling
  assert.match(libCss, /input:not\(\[type="checkbox"\]\)/);
  assert.match(sfxCss, /input:not\(\[type="checkbox"\]\)/);

  // Template accessibility & format hint checks
  const permHbs = fs.readFileSync(path.resolve("templates/gm/permissions.hbs"), "utf8");
  assert.match(permHbs, /scope="col"/);
  assert.match(permHbs, /scope="row"/);
  assert.match(permHbs, /data-action-preset/);
  assert.match(permHbs, /cd-permission-check__mark/);

  const sfxHbs = fs.readFileSync(path.resolve("templates/gm/button-sfx.hbs"), "utf8");
  assert.match(sfxHbs, /data-sfx-volume-range/);
  assert.match(sfxHbs, /for="cd-sfx-volume-number"/);
  assert.match(sfxHbs, /id="cd-sfx-volume-number"/);
  assert.match(sfxHbs, /aria-invalid=/);
  assert.match(sfxHbs, /\{\{#if pathIsInvalid\}\}aria-describedby="cd-sfx-warning-\{\{id\}\}"\{\{\/if\}\}/);

  const libHbs = fs.readFileSync(path.resolve("templates/gm/library.hbs"), "utf8");
  assert.match(libHbs, /data-cd-library-filter/);
  assert.match(libHbs, /ogg,\s*oga,\s*mp3,\s*wav,\s*flac,\s*webm,\s*m4a,\s*aac/);
  assert.match(libHbs, /data-track-warning/);
  assert.match(libHbs, /\{\{#if pathIsInvalid\}\}aria-describedby="cd-track-warning-\{\{id\}\}"\{\{\/if\}\}/);
  assert.match(libHbs, /cd-track-duration/);

  const diagHbs = fs.readFileSync(path.resolve("templates/gm/diagnostics.hbs"), "utf8");
  assert.match(diagHbs, /libraryRawSizeLabel/);
  assert.match(diagHbs, /syncActiveLabel/);
  assert.match(diagHbs, /data-action="copy-text"/);

  // Library compact stacked layout stays AFTER base .cd-library__sidebar-actions so cascade works at 528x418
  const baseActionsIdx = libCss.indexOf(".cd-library__sidebar-actions");
  const containerIdx = libCss.indexOf("@container (max-width: 700px)");
  assert.ok(baseActionsIdx >= 0 && containerIdx > baseActionsIdx, "library.css @container block must follow base sidebar-actions rule");
  const compactBlock = libCss.slice(containerIdx);
  assert.match(compactBlock, /\.cd-library__sidebar-actions[\s\S]*max-width:\s*none/);
  assert.match(compactBlock, /\.cd-library-list[\s\S]*min-height:\s*72px/);
  assert.match(compactBlock, /overflow-y:\s*auto/);

  // Widget transcript flip & inset rules + unified Cyrillic display font
  const widgetCss = fs.readFileSync(path.resolve("styles/widget.css"), "utf8");
  assert.match(widgetCss, /\.cd-transcript-panel\.is-above[\s\S]*bottom:\s*calc\(100%\s*\+\s*6px\)/);
  assert.match(widgetCss, /\.cd-transcript-panel\.is-inset/);
  assert.match(widgetCss, /font-family:\s*"CassetteDeckDisplay"/);
  assert.match(widgetCss, /assets\/fonts\/tektur\.ttf/);
  assert.match(widgetCss, /\.cd-retro-bar__ticker[\s\S]*font-family:\s*var\(--cd-display-font\)/);
  assert.match(widgetCss, /\.cd-transcript-panel[\s\S]*font-family:\s*var\(--cd-display-font\)/);
  assert.match(widgetCss, /\.cd-library-drawer[\s\S]*font-family:\s*var\(--cd-display-font\)/);
  assert.equal(fs.existsSync(path.resolve("assets/fonts/tektur.ttf")), true);
  assert.equal(fs.existsSync(path.resolve("assets/fonts/tektur-OFL.txt")), true);

  // Library ergonomics: 12-column form grid, intensity slider, collapsible extras, track numbers, no-matches indicator
  assert.match(libCss, /\.cd-form-grid[\s\S]*repeat\(12,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(libCss, /\.cd-intensity-control/);
  assert.match(libHbs, /data-effect-intensity-range/);
  assert.match(libHbs, /data-cd-no-matches/);
  assert.match(libHbs, /cd-track-number/);
  assert.match(libHbs, /class="cd-collapsible cd-track-extras"/);

  // Manifest invariants preserved (do not bump verified to 14 before live manual smoke-test)
  const manifest = JSON.parse(fs.readFileSync(path.resolve("module.json"), "utf8"));
  assert.equal(manifest.socket, true);
  assert.equal(manifest.version, "2.0.0");
  assert.equal(manifest.compatibility.verified, "13.351");
});

test("Library ergonomics: intensity range slider syncs with numeric input, updates live preview, and empty filter shows no-matches notice", async () => {
  resetStore();
  const app = new CassetteLibraryApp();
  const root = createEl("SECTION");
  const filter = root.append(createEl("INPUT", { attrs: { "data-cd-library-filter": "" } }));
  const item1 = root.append(createEl("BUTTON", { attrs: { "data-action": "select-cassette", "data-cassette-id": "c1", "data-search-text": "alpha signal" } }));
  const noMatches = root.append(createEl("P", { attrs: { "data-cd-no-matches": "" } }));
  noMatches.hidden = true;
  const form = root.append(createEl("FORM", { attrs: { "data-cd-library-form": "" } }));
  form.append(createEl("INPUT", { name: "id", value: "c1" }));
  form.append(createEl("INPUT", { name: "title", value: "Alpha Signal" }));
  form.append(createEl("SELECT", { name: "effectPreset", value: "old-tape" }));
  const rangeInput = form.append(createEl("INPUT", { type: "range", value: "1", attrs: { "data-effect-intensity-range": "" } }));
  const numInput = form.append(createEl("INPUT", { type: "number", name: "effectIntensity", value: "1" }));

  const ctx = await app._prepareContext({});
  assert.equal(ctx.hasFilterMatches, true);
  assert.equal(ctx.hasMultipleTracks, true);
  assert.equal(ctx.selected.tracks[0].trackNumber, "01");
  assert.equal(ctx.selected.tracks[0].hasExtras, true);
  assert.equal(ctx.selected.tracks[1].trackNumber, "02");

  app.element = root;
  app.rendered = true;
  await app._onRender({}, {});

  try {
    // 1. Filter with no matching cassette reveals no-matches notice; clearing hides it again
    filter.value = "nonexistent-tape";
    await filter.dispatch("input", { bubbles: true });
    assert.equal(item1.hidden, true);
    assert.equal(noMatches.hidden, false);

    filter.value = "alpha";
    await filter.dispatch("input", { bubbles: true });
    assert.equal(item1.hidden, false);
    assert.equal(noMatches.hidden, true);

    // 2. Range slider syncs numeric field and vice-versa
    rangeInput.value = "2.75";
    await rangeInput.dispatch("input", { bubbles: true });
    assert.equal(numInput.value, "2.75");

    numInput.value = "4.2";
    await numInput.dispatch("input", { bubbles: true });
    assert.equal(rangeInput.value, "4.2");
  } finally {
    await app._preClose({});
  }
});

test("Smoke fix #3: all 4 GM windows ignore ApplicationV2 .window-header [data-action='close'] clicks without warn or preventDefault", async () => {
  resetStore();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));

  const apps = [
    new CassetteLibraryApp(),
    new CassettePermissionsApp(),
    new CassetteButtonSfxApp(),
    new DiagnosticsApp()
  ];

  try {
    for (const app of apps) {
      const root = createEl("SECTION");
      const header = root.append(createEl("HEADER", { classes: ["window-header"] }));
      const closeBtn = header.append(createEl("BUTTON", { attrs: { "data-action": "close" } }));
      root.append(createEl("DIV", { classes: ["window-content"] }));

      app.element = root;
      app.rendered = true;
      await app._onRender({}, {});

      let prevented = false;
      await root.dispatch("click", {
        target: closeBtn,
        preventDefault() { prevented = true; }
      });

      assert.equal(prevented, false, `${app.constructor.name} must not call preventDefault on .window-header close button`);
      await app._preClose({});
    }

    assert.deepEqual(
      warnings.filter((w) => /Unknown .* action:\s*close/i.test(w)),
      [],
      "No GM window may log Unknown <app> action: close"
    );
  } finally {
    console.warn = origWarn;
  }
});
