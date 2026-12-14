import test from "node:test";
import assert from "node:assert/strict";
import { HOOKS, SETTINGS } from "../scripts/core/constants.mjs";
import { migrateDeckStateValue } from "../scripts/core/migration.mjs";
import { registerSettings } from "../scripts/core/settings.mjs";
import { EffectsService } from "../scripts/services/effects-service.mjs";
import { normalizeTrack } from "../scripts/models/cassette.mjs";
import { canonicalizeLocalPath, isSafeAudioPath } from "../scripts/models/validators.mjs";
import { normalizeTimestamp, resolveFoundryAssetPath } from "../scripts/core/utils.mjs";
import { withTrackSnapshot } from "../scripts/models/deck-state.mjs";
import { gmCommitSync, gmHandleTransportRequest, gmReconcileDeckStateWithLibrary } from "../scripts/services/deck-service.mjs";
import { SyncService } from "../scripts/services/sync-service.mjs";
import { PreloadService } from "../scripts/services/preload-service.mjs";

const gm = { id: "gm", active: true, isGM: true };
let sequence = 0;
const values = {
  effectsEnabled: true, autoSyncOnReady: false, syncPulseInterval: 0,
  library: { revision: 1, cassettes: [{ id: "tape", effects: { preset: "old-tape", playbackRate: 0.8 },
    tracks: [{ id: "one", path: "short.mp3", duration: 5 }, { id: "two", path: "long.mp3" }] }] }
};
globalThis.foundry = { utils: {
  deepClone: structuredClone, getRoute: path => path, randomID: () => String(++sequence),
  mergeObject: (base, source) => ({ ...structuredClone(base), ...structuredClone(source) })
} };
globalThis.game = { user: gm, users: { contents: [gm], get: id => id === gm.id ? gm : null }, settings: {
  get: (_, key) => values[key],
  set: async (_, key, value) => {
    await new Promise(resolve => setImmediate(resolve));
    values[key] = value;
    return value;
  }
} };
globalThis.window = globalThis;
globalThis.Audio = class extends EventTarget {
  load() { this.dispatchEvent(new Event("error")); }
  pause() {}
  removeAttribute() {}
};
function playing() {
  return { authorityUserId: gm.id, authorityHeartbeatAt: Date.now(), cassetteId: "tape", trackId: "one",
    trackPath: "short.mp3", duration: 5, expectedEndAt: Date.now() + 5000, status: "playing", lidOpen: false,
    offset: 0, startedAt: Date.now(), playbackRate: 0.8, seq: 4, revision: 6, playbackSeq: 3 };
}

test("durations and deadlines reject missing or nonpositive values", () => {
  for (const value of [null, 0, undefined, "", -1, Infinity, NaN]) {
    assert.equal(normalizeTimestamp(value), null);
    assert.equal(normalizeTrack({ duration: value }).duration, null);
  }
  assert.equal(normalizeTimestamp("123"), 123);
  assert.equal(normalizeTrack({ duration: 2.4 }).duration, 2.4);
  assert.equal(withTrackSnapshot({ duration: 5 }, {}).duration, null);
  assert.equal(withTrackSnapshot({ duration: 5 }, {}, { preserveDuration: true }).duration, 5);
});

test("encoded local filenames survive validation and route escaping", () => {
  const path = "audio/%D0%90%20%23_50%.mp3";
  assert.equal(isSafeAudioPath(path), true);
  assert.equal(canonicalizeLocalPath(`/${path}?v=1#test`), path);
  assert.equal(resolveFoundryAssetPath(path), path.replace("50%", "50%25"));
  assert.equal(isSafeAudioPath("tape_50%.mp3#hash"), true);
  assert.equal(isSafeAudioPath("audio/tape.mp3%20"), false);
  for (const bad of ["%FF", "%C3", "%E2%82", "%00", "%7F", "%20//host/a", "///javascript:alert", "%2F%2Fhost/a", "%5C%5Chost/a", "uploads/..%2f..%2fsecrets", "https%3A/foo"]) {
    assert.equal(canonicalizeLocalPath(`${bad}.ogg`), null, bad);
  }
  assert.equal(canonicalizeLocalPath("?v=1"), null);
  assert.equal(canonicalizeLocalPath("   "), null);
});

test("concurrent sync writes serialize and recover from rejected requests", async () => {
  values.deckState = playing();
  const results = await Promise.allSettled([gmCommitSync(), gmCommitSync({ requesterId: "missing" }), gmCommitSync()]);
  assert.equal(results[1].status, "rejected");
  assert.deepEqual([results[0], results[2]].map(({ value }) => [value.command.seq, value.command.revision]), [[5, 7], [6, 8]]);
});

test("next track cannot inherit short media duration or deadline", async () => {
  values.deckState = playing();
  const { deckState, command } = await gmHandleTransportRequest({ requesterId: gm.id, action: "next" });
  assert.equal(deckState.trackId, "two");
  assert.equal(deckState.duration, null);
  assert.equal(deckState.expectedEndAt, null);
  assert.equal(command.duration, null);
});

test("effects sync snapshots old rate and preserves a future shuttle anchor", async () => {
  values.deckState = { ...playing(), startedAt: Date.now() - 2000 };
  await gmCommitSync();
  values.effectsEnabled = false;
  const result = await gmReconcileDeckStateWithLibrary();
  assert.ok(result.deckState.offset >= 1.6 && result.deckState.offset < 1.9);
  assert.equal(result.deckState.playbackRate, 1);
  assert.equal(result.command.forceRefreshEffects, true);
  assert.equal(result.command.clickSfx, false);
  const anchor = Date.now() + 500;
  values.deckState.startedAt = anchor;
  values.effectsEnabled = true;
  const { deckState } = await gmReconcileDeckStateWithLibrary();
  assert.equal(deckState.startedAt, anchor);
  assert.equal(deckState.expectedEndAt, anchor + (5 - deckState.offset) / deckState.playbackRate * 1000);
});

test("unknown deadline clears timer; real metadata replaces inaccurate duration", async () => {
  PreloadService.clear();
  values.deckState = { ...playing(), expectedEndAt: null, duration: null };
  SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 30 });
  assert.equal(PreloadService.getCachedDuration("short.mp3"), null);
  assert.equal(SyncService.getStatus().endTimerActive, false);
  SyncService.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(SyncService.getStatus().endTimerActive, false);
    assert.deepEqual(PreloadService.recordDuration("short.mp3", 30), { updated: true, duration: 30 });
    SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 30 });
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 37500);
    values.deckState.duration = 30;
    SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 10 });
    assert.equal(PreloadService.getCachedDuration("short.mp3"), 10);
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 12500);
    SyncService.handleDeckStateChanged({ ...values.deckState, duration: 30, expectedEndAt: null });
    assert.equal(SyncService.getStatus().endTimerActive, true);
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 12500);
    SyncService.handleDeckStateChanged({ ...values.deckState, trackId: "unknown", trackPath: "unknown.mp3", duration: null, expectedEndAt: null });
    assert.equal(SyncService.getStatus().endTimerActive, false);
  } finally {
    SyncService.stop();
    PreloadService.clear();
  }
});

test("effectsEnabled and fadeMs register as restricted world settings with hooks", () => {
  const registered = new Map();
  const emitted = [];
  const prevHooks = globalThis.Hooks;
  const prevRegister = game.settings.register;
  const prevRegisterMenu = game.settings.registerMenu;
  const prevInvalidate = EffectsService.invalidateSfxCache;
  let invalidated = 0;

  globalThis.Hooks = { callAll: (...args) => emitted.push(args) };
  game.settings.register = (_moduleId, key, config) => registered.set(key, config);
  game.settings.registerMenu = () => {};
  EffectsService.invalidateSfxCache = () => { invalidated++; };

  try {
    registerSettings();
    const effectsDef = registered.get(SETTINGS.effectsEnabled);
    const fadeDef = registered.get(SETTINGS.fadeMs);
    const sfxDef = registered.get(SETTINGS.transportSfx);

    assert.equal(effectsDef.scope, "world");
    assert.equal(effectsDef.restricted, true);
    assert.equal(effectsDef.config, true);
    assert.equal(fadeDef.scope, "world");
    assert.equal(fadeDef.restricted, true);
    assert.equal(fadeDef.config, true);

    effectsDef.onChange();
    sfxDef.onChange();
    assert.deepEqual(emitted, [[HOOKS.effectsEnabledChanged]]);
    assert.equal(invalidated, 1);
  } finally {
    globalThis.Hooks = prevHooks;
    game.settings.register = prevRegister;
    game.settings.registerMenu = prevRegisterMenu;
    EffectsService.invalidateSfxCache = prevInvalidate;
  }
});

test("migration clears stale duration and expectedEndAt when trackPath changes", () => {
  const switched = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "two",
    trackPath: "short.mp3",
    duration: 5,
    expectedEndAt: Date.now() + 5000,
    status: "playing"
  }, values.library);
  assert.equal(switched.trackPath, "long.mp3");
  assert.equal(switched.duration, null);
  assert.equal(switched.expectedEndAt, null);

  const unchanged = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "two",
    trackPath: "long.mp3",
    duration: 42,
    expectedEndAt: 9999999999999,
    status: "playing"
  }, values.library);
  assert.equal(unchanged.duration, 42);
  assert.equal(unchanged.expectedEndAt, 9999999999999);

  const missingOldPath = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "two",
    trackPath: null,
    duration: 5,
    expectedEndAt: Date.now() + 5000,
    status: "playing"
  }, values.library);
  assert.equal(missingOldPath.trackPath, "long.mp3");
  assert.equal(missingOldPath.duration, null);
  assert.equal(missingOldPath.expectedEndAt, null);

  const clearedPathLibrary = {
    revision: 1,
    cassettes: [{ id: "tape", tracks: [{ id: "two", path: "", duration: null }] }]
  };
  const clearedTrackPath = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "two",
    trackPath: "short.mp3",
    duration: 5,
    expectedEndAt: Date.now() + 5000,
    status: "playing"
  }, clearedPathLibrary);
  assert.equal(clearedTrackPath.trackPath, null);
  assert.equal(clearedTrackPath.duration, null);
  assert.equal(clearedTrackPath.expectedEndAt, null);

  const deletedTrack = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "missing",
    trackPath: "short.mp3",
    duration: 5,
    expectedEndAt: Date.now() + 5000,
    status: "playing"
  }, values.library);
  assert.equal(deletedTrack.duration, null);
  assert.equal(deletedTrack.expectedEndAt, null);
});

test("intervening volume command cannot mask active track path replacement from reconciliation", async () => {
  const prevLibrary = structuredClone(values.library);
  values.effectsEnabled = true;
  values.library = {
    revision: 1,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 0.8 },
      tracks: [{ id: "one", path: "short.mp3", duration: 30 }]
    }]
  };
  values.deckState = { ...playing(), status: "stopped", lidOpen: false, offset: 0, startedAt: null };
  try {
    await gmHandleTransportRequest({ requesterId: gm.id, action: "play", cassetteId: "tape", trackId: "one" });
    values.library.cassettes[0].tracks[0].path = "replacement.mp3";
    values.library.cassettes[0].tracks[0].duration = null;

    const volResult = await gmHandleTransportRequest({ requesterId: gm.id, action: "volume", volume: 0.4 });
    assert.equal(volResult.deckState.trackPath, "short.mp3");

    const reconciled = await gmReconcileDeckStateWithLibrary({ reason: "library-changed" });
    assert.notEqual(reconciled.ignored, true);
    assert.equal(reconciled.deckState.status, "stopped");
    assert.equal(reconciled.deckState.trackPath, "replacement.mp3");
    assert.equal(reconciled.deckState.duration, null);
  } finally {
    values.library = prevLibrary;
    values.effectsEnabled = true;
  }
});

test("library lowpass edit reconciles even after an intervening volume command", async () => {
  const prevLibrary = structuredClone(values.library);
  values.effectsEnabled = true;
  values.library = {
    revision: 1,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 0.8, lowpass: 1800 },
      tracks: [{ id: "one", path: "short.mp3", duration: 30 }]
    }]
  };
  values.deckState = { ...playing(), status: "stopped", lidOpen: false, offset: 0, startedAt: null };
  try {
    await gmHandleTransportRequest({ requesterId: gm.id, action: "play", cassetteId: "tape", trackId: "one" });
    values.library.cassettes[0].effects.lowpass = 900;
    await gmHandleTransportRequest({ requesterId: gm.id, action: "volume", volume: 0.5 });
    const reconciled = await gmReconcileDeckStateWithLibrary({ reason: "library-changed" });
    assert.notEqual(reconciled.ignored, true);
    assert.equal(reconciled.command.forceRefreshEffects, true);
    assert.equal(reconciled.command.nativeEffects.lowpass, 900);
  } finally {
    values.library = prevLibrary;
    values.effectsEnabled = true;
  }
});

test("shuttle seek anchors future startedAt so reconciliation preserves remaining delay", async () => {
  values.effectsEnabled = true;
  values.deckState = playing();
  try {
    const before = Date.now();
    const sought = await gmHandleTransportRequest({ requesterId: gm.id, action: "seekForward" });
    assert.equal(sought.command.transportDelayMs, 500);
    assert.ok(sought.deckState.startedAt >= before + 500);
    values.effectsEnabled = false;
    const reconciled = await gmReconcileDeckStateWithLibrary({ reason: "effects-setting-changed" });
    assert.equal(reconciled.deckState.startedAt, sought.deckState.startedAt);
  } finally {
    values.effectsEnabled = true;
  }
});

test("refreshAuthority preserves cached-duration timer while world expectedEndAt is null", async () => {
  PreloadService.clear();
  values.deckState = { ...playing(), duration: null, expectedEndAt: null, authorityHeartbeatAt: Date.now() };
  SyncService.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    PreloadService.recordDuration("short.mp3", 10);
    SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 10 });
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 12500);

    values.deckState.authorityHeartbeatAt = Date.now();
    SyncService.refreshAuthority({ reason: "user-activity" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(SyncService.getStatus().endTimerActive, true);
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 12500);
  } finally {
    SyncService.stop();
    PreloadService.clear();
  }
});

test("handleTrackDurationKnown reschedules back to world duration after intermediate short value", async () => {
  PreloadService.clear();
  const base = playing();
  values.deckState = { ...base, duration: 100, expectedEndAt: base.startedAt + 125000 };
  SyncService.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 40 });
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 50000);
    SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 100 });
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, values.deckState.startedAt + 125000);
  } finally {
    SyncService.stop();
    PreloadService.clear();
  }
});

test("small cached metadata corrections survive world-state sync and authority refresh", async () => {
  PreloadService.clear();
  const base = playing();
  values.deckState = { ...base, duration: 5, playbackRate: 0.8, expectedEndAt: base.startedAt + 6250, authorityHeartbeatAt: Date.now() };
  SyncService.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    SyncService.handleTrackDurationKnown({ path: "short.mp3", duration: 5.4 });
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, base.startedAt + 6750);

    SyncService.handleDeckStateChanged(values.deckState);
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, base.startedAt + 6750);

    values.deckState.authorityHeartbeatAt = Date.now();
    SyncService.refreshAuthority({ reason: "user-activity" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, base.startedAt + 6750);
  } finally {
    SyncService.stop();
    PreloadService.clear();
  }
});

test("sync pulse clears one-shot forceRefreshEffects flag inherited from state.command", async () => {
  const prevUsers = game.users;
  const prevModules = game.modules;
  const prevSocketlib = globalThis.socketlib;
  const prevHooks = globalThis.Hooks;
  const prevUi = globalThis.ui;
  const prevAudio = globalThis.Audio;

  const player = { id: "player-1", name: "Player", isGM: false, active: true, role: 1 };
  const handlers = new Map();
  const emittedCommands = [];

  game.users = {
    contents: [gm, player],
    get: id => (id === gm.id ? gm : id === player.id ? player : null)
  };
  game.modules = { get: id => id === "socketlib" ? { active: true } : null };
  globalThis.socketlib = {
    registerModule: () => ({
      register: (name, fn) => handlers.set(name, fn),
      executeAsUser: async () => ({ ok: true }),
      executeForOthers: async () => ({ ok: true })
    })
  };
  globalThis.Hooks = {
    callAll: (name, payload) => {
      if (name === "cassetteDeck.transportCommandReceived") emittedCommands.push(payload);
    }
  };
  globalThis.ui = { notifications: { warn: () => {}, info: () => {}, error: () => {} } };
  globalThis.Audio = class extends EventTarget {
    paused = true;
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
  };

  const { AudioEngine } = await import("../scripts/services/audio-engine.mjs");
  const { CassetteSocket } = await import(`../scripts/core/socket.mjs?pulse=${Date.now()}`);
  try {
    assert.equal(CassetteSocket.init(), true);
    await handlers.get("gmIssueSession").call(
      { socketdata: { userId: player.id } },
      { requestedUserId: player.id, requestId: "req-pulse" }
    );
    values.deckState = {
      ...playing(),
      seq: 90,
      playbackSeq: 90,
      revision: 90,
      command: { commandId: "prev-reconcile", seq: 90, playbackSeq: 90, revision: 90, forceRefreshEffects: true, path: "short.mp3" }
    };
    const result = await CassetteSocket.broadcastCurrentSync({ reason: "pulse" });
    assert.equal(result.ok, true);
    assert.equal(result.ephemeral, true);
    assert.equal(emittedCommands.length, 1);
    assert.equal(emittedCommands[0].forceRefreshEffects, false);
  } finally {
    await AudioEngine.unload();
    game.users = prevUsers;
    game.modules = prevModules;
    globalThis.socketlib = prevSocketlib;
    globalThis.Hooks = prevHooks;
    globalThis.ui = prevUi;
    globalThis.Audio = prevAudio;
  }
});
