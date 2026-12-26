import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// ---------------- Minimal Foundry & Audio Harness ----------------

const hookRegistry = new Map();
const notifications = [];
let confirmCalls = 0;
let confirmResolver = null;
const settingsStore = {};

const gm1 = { id: "gm1", name: "GM1", isGM: true, active: true, role: 4 };
const gm2 = { id: "gm2", name: "GM2", isGM: true, active: true, role: 4 };
const viewerUser = { id: "viewer", name: "Viewer", isGM: false, active: true, role: 1 };
const playOnlyUser = { id: "playonly", name: "PlayOnly", isGM: false, active: true, role: 1 };

function resetStore() {
  Object.keys(settingsStore).forEach((k) => delete settingsStore[k]);
  Object.assign(settingsStore, {
    debug: false,
    effectsEnabled: true,
    deckClickSfx: true,
    fadeMs: 160,
    personalVolume: 1,
    personalMute: false,
    preloadStrategy: "cassette",
    preloadNextTrack: true,
    preloadMaxEntries: 40,
    preloadConcurrency: 4,
    syncPulseInterval: 0,
    transportSfx: {
      schemaVersion: 1,
      volume: 0.7,
      fallbackSynth: true,
      actions: { play: "", pause: "", stop: "", rew: "", fwd: "", open: "", close: "", select: "" }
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
        next: false,
        previous: false,
        eject: false,
        volume: false
      },
      users: {
        playonly: { play: true }
      }
    },
    library: {
      schemaVersion: 4,
      revision: 1,
      cassettes: [
        {
          id: "c-vis",
          title: "Visible Tape",
          description: "",
          discovered: true,
          sort: 10,
          access: { mode: "unlocked", users: [], roles: [] },
          effects: { preset: "clean", intensity: 1 },
          label: { font: "" },
          tracks: [
            { id: "t1", title: "Track 1", path: "audio/t1.ogg", transcript: "", tags: [], duration: 120 },
            { id: "t2", title: "Track 2", path: "audio/t2.ogg", transcript: "", tags: [], duration: 180 }
          ]
        },
        {
          id: "c-vis-2",
          title: "Visible Tape 2",
          description: "",
          discovered: true,
          sort: 20,
          access: { mode: "unlocked", users: [], roles: [] },
          effects: { preset: "clean", intensity: 1 },
          label: { font: "" },
          tracks: [
            { id: "t21", title: "Other Track", path: "audio/other.ogg", transcript: "", tags: [], duration: 90 }
          ]
        },
        {
          id: "c-secret",
          title: "Hidden Tape",
          description: "",
          discovered: false,
          sort: 30,
          access: { mode: "locked", users: [], roles: [] },
          effects: { preset: "clean", intensity: 1 },
          label: { font: "" },
          tracks: [
            { id: "ts1", title: "Secret 1", path: "audio/secret-1.ogg", transcript: "", tags: [], duration: 240 },
            { id: "ts2", title: "Secret 2", path: "audio/secret-2.ogg", transcript: "", tags: [], duration: 300 }
          ]
        }
      ]
    },
    deckState: {
      schemaVersion: 2,
      revision: 1,
      seq: 1,
      playbackSeq: 1,
      authorityEpoch: 1,
      authorityUserId: "gm1",
      authorityHeartbeatAt: Date.now(),
      status: "playing",
      lidOpen: false,
      cassetteId: "c-vis",
      trackId: "t1",
      trackPath: "audio/t1.ogg",
      offset: 10,
      startedAt: Date.now() - 30_000,
      pausedAt: null,
      playbackRate: 1,
      duration: 120,
      expectedEndAt: Date.now() + 80_000,
      volume: 0.8
    },
    widgetState: { browserOpen: false, debugOverlay: false, calibrationMode: false }
  });
  notifications.length = 0;
  confirmCalls = 0;
  confirmResolver = null;
  globalThis.game.user = gm1;
  globalThis.game.users.activeGM = gm1;
}

class BaseAppV2 {
  constructor() {
    this.rendered = false;
    this.element = null;
  }
  async _prepareContext(options) { return { ...options }; }
  async _onRender() {}
  async render() {
    this.lastContext = await this._prepareContext({});
    this.rendered = true;
    await this._onRender(this.lastContext, {});
    return this;
  }
  bringToFront() {}
  async close(options = {}) {
    await this._preClose?.(options);
    this.rendered = false;
    return this;
  }
  async _preClose() {}
}

globalThis.window = globalThis;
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
        confirm() {
          confirmCalls += 1;
          return new Promise((resolve) => { confirmResolver = resolve; });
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
          if (v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" && !Array.isArray(a[k])) merge(a[k], v);
          else a[k] = structuredClone(v);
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
  user: gm1,
  time: { serverTime: Date.now() },
  modules: new Map([["cassette-deck", { version: "2.0.0", active: true }], ["socketlib", { active: true }]]),
  users: {
    contents: [gm1, gm2, viewerUser, playOnlyUser],
    activeGM: gm1,
    get: (id) => [gm1, gm2, viewerUser, playOnlyUser].find((u) => u.id === id) ?? null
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

const { gmBuildSyncCommand, gmHandleTransportRequest, gmReconcileDeckStateWithLibrary, ensureAuthorityState } = await import("../scripts/services/deck-service.mjs");
const { invalidateLibraryCache, getCassetteSummaries, getVisibleTrackSummaries, getCassettes } = await import("../scripts/services/library-service.mjs");
const { SyncService } = await import("../scripts/services/sync-service.mjs");
const { PreloadService } = await import("../scripts/services/preload-service.mjs");
const { registerPublicApi } = await import("../scripts/core/api.mjs");
const { migrateDeckStateValue } = await import("../scripts/core/migration.mjs");
const { isSafeAudioPath } = await import("../scripts/models/validators.mjs");
const { resolveOpenButtonState } = await import("../scripts/apps/widget/widget-context.mjs");
const { effectiveDeckStateFromRuntime } = await import("../scripts/apps/widget/widget-state.mjs");
const { playHtmlShuttleScan } = await import("../scripts/services/audio/shuttle-preview.mjs");
const { NativeAudioHandle } = await import("../scripts/services/audio/native-audio-handle.mjs");
const { DiagnosticsApp } = await import("../scripts/apps/diagnostics-app.mjs");
const { CassetteLibraryApp } = await import("../scripts/apps/cassette-library-app.mjs");
const { CassettePermissionsApp } = await import("../scripts/apps/permissions-app.mjs");
const { CassetteButtonSfxApp } = await import("../scripts/apps/button-sfx-app.mjs");

// ---------------- TESTS ----------------

test("Audit #1 & #2: Viewer cannot stop deck via open/closeLid, gets local drawer on OPEN, and payload overrides enforce granular permissions", async () => {
  resetStore();
  invalidateLibraryCache();

  // Variant A: Viewer (browseUnlocked=true, selectCassette=false) gets local toggle-widget-library on OPEN
  const viewerClosed = resolveOpenButtonState({ lidOpen: false, canBrowseUnlocked: true, canSelectCassette: false, canCloseLid: false, localDrawerOpen: false });
  assert.equal(viewerClosed.action, "toggle-widget-library");
  assert.equal(viewerClosed.allowed, true);
  assert.equal(viewerClosed.pressed, false);
  const viewerOpenDrawer = resolveOpenButtonState({ lidOpen: false, canBrowseUnlocked: true, canSelectCassette: false, canCloseLid: false, localDrawerOpen: true });
  assert.equal(viewerOpenDrawer.action, "toggle-widget-library");
  assert.equal(viewerOpenDrawer.pressed, true);

  // Authority rejects open and closeLid from pure Viewer
  await assert.rejects(
    () => gmHandleTransportRequest({ requesterId: viewerUser.id, action: "open" }),
    (err) => err?.code === "PERMISSION_DENIED"
  );
  settingsStore.deckState.lidOpen = true;
  await assert.rejects(
    () => gmHandleTransportRequest({ requesterId: viewerUser.id, action: "closeLid" }),
    (err) => err?.code === "PERMISSION_DENIED"
  );
  settingsStore.deckState.lidOpen = false;

  // Granular payload bypasses blocked for play-only user
  settingsStore.deckState.status = "stopped";
  await assert.rejects(
    () => gmHandleTransportRequest({ requesterId: playOnlyUser.id, action: "play", cassetteId: "c-vis-2" }),
    (err) => err?.code === "PERMISSION_DENIED"
  );
  await assert.rejects(
    () => gmHandleTransportRequest({ requesterId: playOnlyUser.id, action: "play", trackId: "t2" }),
    (err) => err?.code === "PERMISSION_DENIED"
  );
  await assert.rejects(
    () => gmHandleTransportRequest({ requesterId: playOnlyUser.id, action: "play", offset: 45 }),
    (err) => err?.code === "PERMISSION_DENIED"
  );
  // Plain play on current cassette/track still succeeds
  const allowedPlay = await gmHandleTransportRequest({ requesterId: playOnlyUser.id, action: "play" });
  assert.equal(allowedPlay.ok, true);
  assert.equal(allowedPlay.deckState.status, "playing");
});

test("Audit #3 & Minor #2: Hidden cassette tracks never preload or leak through API, and library helpers fail closed on null visibleTo", async () => {
  resetStore();
  invalidateLibraryCache();
  PreloadService.clear();
  registerPublicApi();

  // Fail-closed when visibleTo is explicitly null
  assert.deepEqual(getCassetteSummaries({ visibleTo: null }), []);
  assert.deepEqual(getVisibleTrackSummaries({ visibleTo: null }), []);
  assert.deepEqual(getCassettes({ visibleTo: null }), []);

  // Switch to player user with hidden cassette inserted on deck
  globalThis.game.user = viewerUser;
  settingsStore.deckState.cassetteId = "c-secret";
  settingsStore.deckState.trackId = "ts1";
  settingsStore.deckState.trackPath = "audio/secret-1.ogg";

  const requestedSrcs = [];
  const origAudio = globalThis.Audio;
  globalThis.Audio = class MockAudio {
    set src(v) { requestedSrcs.push(v); this._src = v; }
    get src() { return this._src; }
    load() {}
    addEventListener() {}
    removeEventListener() {}
    removeAttribute() {}
  };
  try {
    await PreloadService.warmFromCurrentContext({ reason: "test-hidden", force: true });
    assert.deepEqual(requestedSrcs, []);

    // Even if AudioEngine recorded duration for a played hidden track, player API hides it
    PreloadService.recordDuration("audio/secret-1.ogg", 240);
    PreloadService.recordDuration("audio/t1.ogg", 120);
    const playerPreload = globalThis.game.cassetteDeck.getPreloadState();
    assert.equal(playerPreload.entries.some((e) => e.path.includes("secret")), false);
    assert.equal(playerPreload.entries.some((e) => e.path === "audio/t1.ogg"), true);

    // Non-GM sync request while hidden cassette is stopped/idle redacts hidden IDs & path
    globalThis.game.user = gm1;
    settingsStore.deckState.status = "stopped";
    const redactedSync = gmBuildSyncCommand({ requesterId: viewerUser.id, reason: "test-redacted" });
    assert.equal(redactedSync.deckState.cassetteId, null);
    assert.equal(redactedSync.deckState.trackPath, null);
    assert.equal(redactedSync.command.path, null);
  } finally {
    globalThis.Audio = origAudio;
    PreloadService.clear();
  }
});

test("Audit #4, #5, #6, #7: Authority reclaims on stale GM write & sanitizes deleted cassette; play-while-playing is noop; deleted active track advances trackId", async () => {
  resetStore();
  invalidateLibraryCache();

  // #6: PLAY while already playing same track with no offset is a noop (does NOT jump back to stale offset=10)
  const alreadyPlaying = await gmHandleTransportRequest({ requesterId: gm1.id, action: "play" });
  assert.equal(alreadyPlaying.ignored, true);
  assert.equal(alreadyPlaying.deckState.offset, 10);

  // #7: Deleting active playing track stops playback AND updates trackId to surviving track
  settingsStore.deckState.trackId = "t2";
  settingsStore.deckState.trackPath = "audio/t2.ogg";
  settingsStore.library.cassettes[0].tracks = [settingsStore.library.cassettes[0].tracks[0]];
  invalidateLibraryCache();
  const reconciled = await gmReconcileDeckStateWithLibrary({ reason: "track-deleted" });
  assert.equal(reconciled.deckState.status, "stopped");
  assert.equal(reconciled.deckState.trackId, "t1");
  const playAfterDelete = await gmHandleTransportRequest({ requesterId: gm1.id, action: "play" });
  assert.equal(playAfterDelete.ok, true);
  assert.equal(playAfterDelete.deckState.trackId, "t1");

  // #5: ensureAuthorityState sanitizes deleted cassette instead of deadlocking with BAD_STATE
  settingsStore.deckState.status = "playing";
  settingsStore.deckState.cassetteId = "deleted-cassette";
  settingsStore.deckState.trackId = "deleted-track";
  settingsStore.deckState.authorityUserId = "gm2";
  const claimed = await ensureAuthorityState({ reason: "handoff" });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.deckState.status, "stopped");
  assert.equal(claimed.deckState.cassetteId, null);
  assert.equal(claimed.deckState.trackId, null);
  const firstEpoch = claimed.deckState.authorityEpoch;

  // #4: Stale GM2 write reverting authorityUserId & older cassette triggers reclaim while preserving GM1's newer committed state
  SyncService.start();
  await new Promise((r) => setImmediate(r));
  const newerPlay = await gmHandleTransportRequest({ requesterId: gm1.id, action: "play", cassetteId: "c-vis-2", trackId: "t21" });
  const newerEpoch = newerPlay.deckState.authorityEpoch;
  settingsStore.deckState.authorityUserId = "gm2";
  settingsStore.deckState.authorityEpoch = newerEpoch - 1;
  settingsStore.deckState.cassetteId = "c-vis";
  settingsStore.deckState.trackId = "t1";
  settingsStore.deckState.trackPath = "audio/t1.ogg";
  settingsStore.deckState.seq = newerPlay.deckState.seq - 1;
  settingsStore.deckState.playbackSeq = newerPlay.deckState.playbackSeq - 1;
  SyncService.handleDeckStateChanged(settingsStore.deckState);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(settingsStore.deckState.authorityUserId, "gm1");
  assert.ok(settingsStore.deckState.authorityEpoch > newerEpoch);
  assert.equal(settingsStore.deckState.cassetteId, "c-vis-2");
  SyncService.stop();
});

test("Audit #8 & #9: WaveShaper saturation curve has zero DC offset (2049 odd samples) and overlapping shuttle scans do not pause each other", async () => {
  // #8: Inspect generated WaveShaperNode curve directly via mock AudioContext
  const capturedCurves = [];
  const makeNode = (context = null) => ({
    context,
    gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() {} },
    frequency: { value: 1000, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    Q: { value: 1, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    delayTime: { value: 0.02, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    threshold: { value: -24, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    ratio: { value: 1, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    knee: { value: 20, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    attack: { value: 0.005, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    release: { value: 0.1, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
    connect() { return this; },
    disconnect() {},
    start() {},
    stop() {},
    set curve(c) { if (c) capturedCurves.push(c); },
    get curve() { return capturedCurves.at(-1) ?? null; }
  });
  const origAudio = globalThis.Audio;
  const origAudioCtx = globalThis.AudioContext;
  globalThis.Audio = class MockEl {
    constructor() { this.paused = true; this.readyState = 4; this.duration = 60; this.currentTime = 0; this.volume = 1; this.playbackRate = 1; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() {}
    addEventListener() {}
    removeEventListener() {}
    removeAttribute() {}
  };
  globalThis.AudioContext = class MockCtx {
    constructor() { this.state = "running"; this.currentTime = 0; this.sampleRate = 48000; this.destination = makeNode(this); }
    createMediaElementSource() { return makeNode(this); }
    createBiquadFilter() { return makeNode(this); }
    createWaveShaper() { return makeNode(this); }
    createDynamicsCompressor() { return makeNode(this); }
    createGain() { return makeNode(this); }
    createDelay() { return makeNode(this); }
    createOscillator() { return makeNode(this); }
    createBufferSource() { return makeNode(this); }
    createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    resume() { return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  };

  try {
    const handle = new NativeAudioHandle("audio/t1.ogg");
    await handle.play({
      offset: 0,
      volume: 0.8,
      playbackRate: 1,
      nativeEffects: { enabled: true, preset: "unreadable", intensity: 2, saturation: 1.5, highpassHz: 400, lowpassHz: 1800, compressorThreshold: -40, compressorRatio: 8 }
    });
    assert.ok(capturedCurves.length >= 1);
    const curve = capturedCurves.at(-1);
    assert.equal(curve.length % 2, 1, "WaveShaper curve must have odd sample count");
    assert.equal(curve[(curve.length - 1) / 2], 0, "Zero input must map to exact 0.0 (zero DC offset)");
    handle.destroy();
    await NativeAudioHandle.closeSharedContext();
  } finally {
    globalThis.Audio = origAudio;
    globalThis.AudioContext = origAudioCtx;
  }

  // #9: Overlapping playHtmlShuttleScan — aborting Scan 1 does NOT pause Scan 2
  let activeEpoch = 1;
  let cancelScan1 = null;
  const sharedAudio = {
    readyState: 4,
    paused: true,
    volume: 1,
    currentTime: 0,
    playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; }
  };
  const scan1 = playHtmlShuttleScan({
    audio: sharedAudio,
    start: 0,
    target: 20,
    previewMs: 300,
    volume: 0.8,
    isCurrent: () => activeEpoch === 1,
    onCancelRegister: (fn) => { if (fn) cancelScan1 = fn; }
  });
  await new Promise((r) => setTimeout(r, 15));
  activeEpoch = 2;
  cancelScan1?.();
  sharedAudio.paused = false; // Scan 2 starts playing
  await scan1;
  assert.equal(sharedAudio.paused, false, "Aborted scan 1 must not pause scan 2 after exit");
});

test("Audit #12 & Minor #6/#9: PreloadService concurrent retry keeps newer entry, clear() does not inflate evicted, and peekCachedDuration avoids LRU mutation", async () => {
  resetStore();
  PreloadService.clear();

  // peekCachedDuration does not touch lastAccessed
  PreloadService.recordDuration("audio/lru.ogg", 50);
  const before = PreloadService.getState().find((e) => e.path === "audio/lru.ogg").lastAccessed;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(PreloadService.peekCachedDuration("audio/lru.ogg"), 50);
  const after = PreloadService.getState().find((e) => e.path === "audio/lru.ogg").lastAccessed;
  assert.equal(after, before);

  // clear() must not increment stats.evicted
  const evictedBeforeClear = PreloadService.getSummary().stats.evicted;
  PreloadService.clear();
  assert.equal(PreloadService.getSummary().stats.evicted, evictedBeforeClear);

  // Concurrent retries on failed entry do not delete replacement entry
  let audioCount = 0;
  const origAudio = globalThis.Audio;
  globalThis.Audio = class MockRetryAudio {
    constructor() {
      this._id = ++audioCount;
      this._handlers = new Map();
      this.readyState = 0;
    }
    addEventListener(evt, fn) { this._handlers.set(evt, fn); }
    removeEventListener() {}
    removeAttribute() {}
    load() {
      if (this._id === 1) {
        setTimeout(() => this._handlers.get("error")?.(), 10);
      } else {
        this.duration = 77;
        this.readyState = 1;
        setTimeout(() => this._handlers.get("loadedmetadata")?.(), 25);
      }
    }
  };
  try {
    const p1 = PreloadService.preloadTrack({ path: "audio/flaky.ogg" });
    const p2 = PreloadService.preloadTrack({ path: "audio/flaky.ogg" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "error");
    assert.equal(r2.status, "ready");
    assert.equal(PreloadService.peekCachedDuration("audio/flaky.ogg"), 77);
    assert.equal(audioCount, 2, "Second retry must not orphan and spawn a 3rd Audio");
  } finally {
    globalThis.Audio = origAudio;
    PreloadService.clear();
  }
});

test("Audit #15, #18, #19, Minor #4/#5/#11: eject clears nulls, DiagnosticsApp avoids resurrection, empty Library Ctrl+S is safe, close() deduplicates confirm, migration & validators hardened", async () => {
  resetStore();

  // #15: effectiveDeckStateFromRuntime preserves explicit null on eject
  const ejected = effectiveDeckStateFromRuntime({
    baseState: { seq: 5, cassetteId: "c-vis", trackId: "t1", trackPath: "audio/t1.ogg", duration: 120, status: "playing" },
    runtime: {
      command: { seq: 6, action: "eject", status: "idle", cassetteId: null, trackId: null, path: null, duration: null, lidOpen: true }
    }
  });
  assert.equal(ejected.cassetteId, null);
  assert.equal(ejected.trackId, null);
  assert.equal(ejected.trackPath, null);
  assert.equal(ejected.duration, null);

  // Minor #5: validators reject control chars after query/hash and validate remote audio URLs
  assert.equal(isSafeAudioPath("audio/song.ogg?foo=\x00bar", { allowRemote: false }), false);
  assert.equal(isSafeAudioPath("https://example.com/evil.html", { allowRemote: true }), false);
  assert.equal(isSafeAudioPath("https://example.com/audio/track.ogg", { allowRemote: true }), true);

  // Minor #4: migrateDeckStateValue clears deleted cassette and preserves expectedEndAt on legacy missing trackPath
  const deletedMig = migrateDeckStateValue({ status: "playing", cassetteId: "missing", trackId: "t1", trackPath: "audio/t1.ogg" }, settingsStore.library);
  assert.equal(deletedMig.status, "stopped");
  assert.equal(deletedMig.cassetteId, null);
  assert.equal(deletedMig.trackId, null);
  assert.equal(deletedMig.trackPath, null);

  const legacyNow = Date.now();
  const legacyMig = migrateDeckStateValue({
    status: "playing",
    cassetteId: "c-vis",
    trackId: "t1",
    trackPath: null,
    offset: 10,
    startedAt: legacyNow - 5000,
    playbackRate: 1
  }, settingsStore.library);
  assert.equal(legacyMig.status, "playing");
  assert.ok(legacyMig.expectedEndAt > legacyNow);

  // #18: DiagnosticsApp closed during confirm does NOT resurrect itself
  const diag = new DiagnosticsApp();
  let diagRenders = 0;
  diag.render = async function () {
    diagRenders += 1;
    this.element = { addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, contains() { return true; } };
    this.rendered = true;
    await this._onRender({}, {});
    return this;
  };
  await diag.render();
  let clickHandler;
  diag.element.addEventListener = (evt, fn) => { if (evt === "click") clickHandler = fn; };
  await diag._onRender({}, {});
  const pending = clickHandler({
    target: { closest: () => ({ dataset: { action: "reset-deck" } }) },
    preventDefault() {}
  });
  await diag.close();
  const rendersAfterClose = diagRenders;
  confirmResolver?.(true);
  await pending;
  assert.equal(diagRenders, rendersAfterClose);
  assert.equal(diag.rendered, false);

  // #19: Ctrl+S on empty CassetteLibraryApp does not throw or emit error toast
  settingsStore.library.cassettes = [];
  invalidateLibraryCache();
  notifications.length = 0;
  const libApp = new CassetteLibraryApp();
  let keydownHandler;
  libApp.element = {
    addEventListener(evt, fn) { if (evt === "keydown") keydownHandler = fn; },
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  libApp.rendered = true;
  await libApp._prepareContext({});
  await libApp._onRender({}, {});
  keydownHandler({ ctrlKey: true, key: "s", preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(notifications.some((n) => n.level === "error"), false);
  await libApp.close({ forceClose: true });

  // Minor #11: rapid close() on dirty PermissionsApp spawns only ONE confirm dialog
  confirmCalls = 0;
  const permApp = new CassettePermissionsApp();
  let changeHandler;
  const rowMock = {
    dataset: { rowKind: "default", rowId: "defaultPlayer" },
    querySelector: () => null
  };
  const inputMock = {
    closest: (sel) => (sel === "[data-permission-key]" ? inputMock : sel === "[data-permission-row]" ? rowMock : null)
  };
  permApp.element = {
    addEventListener(evt, fn) { if (evt === "change") changeHandler = fn; },
    removeEventListener() {},
    contains: () => true,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  permApp.rendered = true;
  await permApp._onRender({}, {});
  changeHandler({ target: inputMock });
  const c1 = permApp.close();
  const c2 = permApp.close();
  assert.equal(confirmCalls, 1);
  confirmResolver?.(true);
  await Promise.all([c1, c2]);
});

test("Audit #13, #14, #20 & Minor CSS/Template invariants hold", () => {
  const libCss = fs.readFileSync(path.resolve("styles/library.css"), "utf8");
  assert.match(libCss, /\.cd-library-app\s+\.window-content\s*\{[\s\S]*container-type:\s*inline-size/);
  assert.doesNotMatch(libCss, /\.cd-library\s*\{[\s\S]*container-type:\s*inline-size/);
  assert.doesNotMatch(libCss, /\.cd-editor-head\s*\{[\s\S]*top:\s*-14px/);

  const permCss = fs.readFileSync(path.resolve("styles/permissions.css"), "utf8");
  assert.match(permCss, /\.cd-permissions__legend-swatch\s*\{/);
  assert.match(permCss, /\.cd-permissions__legend-swatch--overridden\s*\{/);
  assert.match(permCss, /\.cd-permissions__legend-swatch--inherited\s*\{/);

  const diagHbs = fs.readFileSync(path.resolve("templates/gm/diagnostics.hbs"), "utf8");
  assert.match(diagHbs, /class="cd-mini-button cd-diag-copy-btn"/);

  const widgetCss = fs.readFileSync(path.resolve("styles/widget.css"), "utf8");
  assert.match(widgetCss, /\.cassette-deck\s+\.cd-overlay-button,\s*\.cassette-deck\s+\.cd-widget-resize-handle\s*\{[\s\S]*min-height:\s*0/);
  assert.match(widgetCss, /\.cassette-deck\s+\.cd-library-drawer\s+\.cd-mini-button\s*\{[\s\S]*min-height:\s*24px/);

  const sfxHbs = fs.readFileSync(path.resolve("templates/gm/button-sfx.hbs"), "utf8");
  assert.match(sfxHbs, /\{\{#unless isGM\}\}/);

  const libHbs = fs.readFileSync(path.resolve("templates/gm/library.hbs"), "utf8");
  assert.match(libHbs, /<label for="cd-track-path-\{\{id\}\}">Файл<\/label>/);

  const widgetHbs = fs.readFileSync(path.resolve("templates/widget/widget.hbs"), "utf8");
  assert.match(widgetHbs, /\{\{#if canSelectCassette\}\}[\s\S]*data-action="close-lid"[\s\S]*data-action="open-lid"/);
  assert.match(widgetHbs, /aria-pressed="/);
});

test("Astra Audit M1 & m1: failed authority reclaim preserves newer local state across claim-retry, and preload waiter does not restart after clear()", async () => {
  resetStore();
  invalidateLibraryCache();

  // M1: First reclaim attempt fails transiently, automatic claim-retry succeeds and preserves GM1's newer cassette
  SyncService.start();
  await new Promise((r) => setImmediate(r));
  const newerPlay = await gmHandleTransportRequest({ requesterId: gm1.id, action: "play", cassetteId: "c-vis-2", trackId: "t21" });
  const newerEpoch = newerPlay.deckState.authorityEpoch;

  // Stale write from GM2 overwrites world deckState
  settingsStore.deckState.authorityUserId = "gm2";
  settingsStore.deckState.authorityEpoch = newerEpoch - 1;
  settingsStore.deckState.cassetteId = "c-vis";
  settingsStore.deckState.trackId = "t1";
  settingsStore.deckState.trackPath = "audio/t1.ogg";
  settingsStore.deckState.seq = newerPlay.deckState.seq - 1;
  settingsStore.deckState.playbackSeq = newerPlay.deckState.playbackSeq - 1;

  const origSet = game.settings.set;
  let failOnce = true;
  game.settings.set = async (...args) => {
    if (failOnce && args[1] === "deckState") {
      failOnce = false;
      throw new Error("transient reclaim write failure");
    }
    return origSet(...args);
  };
  const origSetTimeout = window.setTimeout;
  let retryCallback = null;
  window.setTimeout = (fn, delay) => {
    if (delay === 1500) {
      retryCallback = fn;
      return 9999;
    }
    return origSetTimeout(fn, delay);
  };

  try {
    SyncService.handleDeckStateChanged(settingsStore.deckState);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof retryCallback, "function", "Failed reclaim should schedule claim-retry");

    retryCallback();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(settingsStore.deckState.authorityUserId, "gm1");
    assert.ok(settingsStore.deckState.authorityEpoch > newerEpoch);
    assert.equal(settingsStore.deckState.cassetteId, "c-vis-2", "claim-retry must preserve GM1's newer local cassette");
  } finally {
    window.setTimeout = origSetTimeout;
    game.settings.set = origSet;
    SyncService.stop();
  }

  // m1: Preload waiter does NOT allocate a new Audio or repopulate cache after PreloadService.clear()
  PreloadService.clear();
  let allocs = 0;
  const origAudio = globalThis.Audio;
  globalThis.Audio = class MockSlowAudio {
    constructor() {
      allocs += 1;
      this._handlers = new Map();
      this.readyState = 0;
    }
    addEventListener(evt, fn) { this._handlers.set(evt, fn); }
    removeEventListener() {}
    removeAttribute() {}
    load() {}
  };
  try {
    const p1 = PreloadService.preloadTrack({ path: "audio/slow-cancel.ogg" });
    const p2 = PreloadService.preloadTrack({ path: "audio/slow-cancel.ogg" });
    await new Promise((r) => setImmediate(r));
    assert.equal(allocs, 1);
    PreloadService.clear();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "cancelled");
    assert.equal(r2.status, "cancelled");
    assert.equal(allocs, 1, "Waiter must not allocate replacement Audio after clear()");
    assert.equal(PreloadService.getState().length, 0, "Cleared cache must stay empty");
  } finally {
    globalThis.Audio = origAudio;
    PreloadService.clear();
  }
});

test("Astra Audit M2: secondary GM editing stale form during incompatible delete echo gap triggers conflict instead of resurrecting deleted cassette", async () => {
  resetStore();
  invalidateLibraryCache();
  const { CassetteSocket } = await import("../scripts/core/socket.mjs");

  globalThis.game.user = gm2;
  globalThis.game.users.activeGM = gm1;
  const origSocket = CassetteSocket.socket;
  const origReady = CassetteSocket.ready;
  const origFormData = globalThis.FormData;

  globalThis.FormData = class SimpleFD {
    constructor(form) { this._form = form; }
    get(key) { return this._form._fields?.[key] ?? null; }
  };

  let lastContext = null;
  let clickHandler = null;
  let inputHandler = null;
  const formMock = {
    _fields: { id: "c-vis", title: "Visible Tape", description: "", sort: "10", accessMode: "unlocked", effectPreset: "clean", effectIntensity: "1", labelFont: "" },
    matches: (s) => s === "[data-cd-library-form]",
    closest: (s) => (s === "[data-cd-library-form]" ? formMock : null),
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const titleInputMock = {
    name: "title",
    value: "Visible Tape",
    matches: () => false,
    closest: (s) => (s === "[data-cd-library-form]" ? formMock : null)
  };
  const deleteBtnMock = {
    dataset: { action: "delete-cassette" },
    closest: (s) => (s === "[data-action]" ? deleteBtnMock : null)
  };

  const app = new CassetteLibraryApp();
  app.render = async function () {
    lastContext = await this._prepareContext({});
    this.element = {
      contains: () => true,
      addEventListener(evt, fn) {
        if (evt === "click") clickHandler = fn;
        if (evt === "input") inputHandler = fn;
      },
      removeEventListener() {},
      querySelector: (s) => (s === "[data-cd-library-form]" ? formMock : null),
      querySelectorAll: () => []
    };
    this.rendered = true;
    await this._onRender(lastContext, {});
    return this;
  };

  try {
    await app.render();
    assert.equal(lastContext.selected.id, "c-vis");

    // Simulate secondary GM delete RPC succeeding on authority GM1 BEFORE local updateSetting echo arrives!
    const deletedLibrary = structuredClone(settingsStore.library);
    deletedLibrary.revision = 2;
    deletedLibrary.cassettes = deletedLibrary.cassettes.filter((c) => c.id !== "c-vis");
    CassetteSocket.ready = true;
    CassetteSocket.socket = {
      executeAsUser: async () => ({ ok: true, library: deletedLibrary })
    };

    const deletePending = clickHandler({ target: deleteBtnMock, preventDefault() {} });
    await new Promise((r) => setImmediate(r));
    confirmResolver?.(true);
    await deletePending;

    // Echo has NOT arrived yet (local rev is still 1). Secondary GM types into stale form during echo gap!
    formMock._fields.title = "Edited Deleted Tape";
    titleInputMock.value = "Edited Deleted Tape";
    inputHandler({ target: titleInputMock });

    // Now the exact self-echo (rev 2) arrives from Foundry!
    settingsStore.library = deletedLibrary;
    invalidateLibraryCache();
    app.handleExternalLibraryChange(deletedLibrary);
    await new Promise((r) => setImmediate(r));

    assert.equal(lastContext.hasConflict, true, "Editing stale form during incompatible delete echo gap MUST show conflict banner");
    assert.equal(lastContext.conflictRevision, 2);
  } finally {
    CassetteSocket.socket = origSocket;
    CassetteSocket.ready = origReady;
    globalThis.FormData = origFormData;
    await app.close({ forceClose: true });
    globalThis.game.user = gm1;
    globalThis.game.users.activeGM = gm1;
  }
});
