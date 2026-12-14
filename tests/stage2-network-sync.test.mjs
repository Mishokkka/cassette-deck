import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AuthorityService } from "../scripts/core/authority.mjs";
import { HOOKS } from "../scripts/core/constants.mjs";
import { CassetteSocket } from "../scripts/core/socket.mjs";
import { runMigrations, migrateDeckStateValue } from "../scripts/core/migration.mjs";
import { getSharedNow } from "../scripts/core/utils.mjs";
import { playbackAnchor, projectPlaybackOffset } from "../scripts/models/deck-state.mjs";
import { AudioEngine } from "../scripts/services/audio-engine.mjs";
import { NativeAudioHandle } from "../scripts/services/audio/native-audio-handle.mjs";
import { PreloadService } from "../scripts/services/preload-service.mjs";
import { buildCommandFromDeckState, ensureAuthorityState, gmBuildSyncCommand, gmHandleTransportRequest } from "../scripts/services/deck-service.mjs";
import { SyncService } from "../scripts/services/sync-service.mjs";

const gm = { id: "gm", active: true, isGM: true, role: 4 };
const assistant = { id: "a", active: true, isGM: true, role: 3 };
const player = { id: "p", active: true, role: 1 };
const users = [assistant, gm, player];
const handlers = new Map();
const writes = [], broadcasts = [], events = [], timers = new Set(), intervals = new Set(), listeners = new Map();
const channel = {
  register: (name, handler) => handlers.set(name, handler),
  executeForOthers: (name, command) => broadcasts.push({ name, command })
};
const now = 100000;
let sequence = 0, values, media, startPlayback;
const sender = user => ({ socketdata: { userId: user.id } });
const nextTimer = async () => {
  const [timer] = timers;
  assert.ok(timer);
  timers.delete(timer);
  await timer.callback();
};
const state = (patch = {}) => ({
  authorityUserId: gm.id, authorityEpoch: 1, authorityHeartbeatAt: now, seq: 4, revision: 4, playbackSeq: 4,
  trackId: "one", cassetteId: "tape", trackPath: "a.mp3", status: "playing", offset: 2, startedAt: now - 20000,
  duration: 60, expectedEndAt: now + 52500, playbackRate: 0.8, volume: 0.7, ...patch
});

beforeEach(() => {
  writes.length = broadcasts.length = events.length = 0;
  timers.clear();
  intervals.clear();
  listeners.clear();
  media = null;
  startPlayback = () => Promise.resolve();
  values = { deckState: state(), autoSyncOnReady: false, syncPulseInterval: 10, effectsEnabled: true, fadeMs: 0,
    library: { revision: 1, cassettes: [{ id: "tape", effects: { preset: "old-tape", playbackRate: 0.8, volumeMultiplier: 0.6 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }] }] } };
  globalThis.game = { user: gm, time: { serverTime: now }, modules: { get: () => ({ active: true }) },
    users: { contents: users, get: id => users.find(user => id === user.id) },
    settings: { get: (_, key) => values[key], set: async (_, key, value) => {
      writes.push(key);
      values[key] = value;
      return value;
    } } };
  globalThis.foundry = { utils: { deepClone: structuredClone, randomID: () => String(++sequence), getRoute: path => path,
    mergeObject: (base, source) => ({ ...structuredClone(base), ...structuredClone(source) }) } };
  globalThis.Hooks = { callAll: (name, payload) => events.push({ name, payload }) };
  globalThis.ui = { notifications: { warn() {}, error() {} } };
  globalThis.window = {
    setTimeout(callback, delay) { const timer = { callback, delay }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer),
    setInterval(callback, delay) { const timer = { callback, delay }; intervals.add(timer); return timer; },
    clearInterval: timer => intervals.delete(timer),
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); }
  };
  globalThis.Audio = class extends EventTarget {
    paused = true;
    currentTime = 0;
    duration = 60;
    play() {
      media = this;
      const result = startPlayback();
      return Promise.resolve(result).then((value) => {
        this.paused = false;
        return value;
      });
    }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
  };
  globalThis.socketlib = { registerModule: () => channel };
  CassetteSocket.init();
});
afterEach(async () => {
  SyncService.stop();
  PreloadService.clear();
  await AudioEngine.unload();
});

test("activeGM wins, fallback prioritizes role, heartbeat age is irrelevant", () => {
  assert.equal(AuthorityService.authorityUser, gm);
  game.users.activeGM = assistant;
  game.user = player;
  assert.equal(AuthorityService.authorityUser, assistant);
  assert.equal(AuthorityService.isStateAuthorityCurrent({ authorityUserId: assistant.id, authorityHeartbeatAt: 1 }), true);
});

test("server projection respects future anchors, duration and long delays", () => {
  assert.equal(getSharedNow(), now);
  const command = { status: "playing", issuedAt: now - 30000, offset: 3, playbackRate: 0.5, transportDelayMs: 500 };
  assert.equal(projectPlaybackOffset(command), 17.75);
  assert.equal(projectPlaybackOffset({ ...command, anchorAt: now + 1 }), 3);
  assert.equal(projectPlaybackOffset({ ...command, duration: 12 }), 12);
  game.time.serverTime = 0;
  assert.ok(Math.abs(getSharedNow() - Date.now()) < 1000);
});

test("socketlib identity, error results, exactly-once transport and read-only sync", async t => {
  const applied = t.mock.method(AudioEngine, "applyTransportCommand", async () => ({ ok: true }));
  assert.equal(handlers.has("gmIssueSession"), false);
  const write = handlers.get("gmWriteLibrary");
  assert.equal((await write.call(sender(player), { requesterId: gm.id })).code, "GM_ONLY");
  assert.equal((await write.call(sender(assistant), { expectedRevision: 99 })).code, "LIBRARY_CONFLICT");
  const sync = await handlers.get("gmSyncRequest").call(sender(assistant), {});
  assert.equal(sync.serverNow, now);
  assert.equal(sync.command.offset, 18);
  assert.equal(sync.command.volumeMultiplier, 0.6);
  assert.equal(applied.mock.callCount(), 0);
  await CassetteSocket.requestSync();
  assert.equal(applied.mock.callCount(), 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(broadcasts, []);
  const result = await handlers.get("gmTransportRequest").call(sender(assistant), { action: "volume", volume: 0.4 });
  assert.equal(result.ok, true);
  assert.equal("command" in values.deckState, false);
  assert.equal(applied.mock.callCount(), 2);
  assert.equal(broadcasts.length, 1);
  assert.deepEqual(result.command.nativeEffects, sync.command.nativeEffects);
  await CassetteSocket.broadcastCurrentSync();
  assert.equal(broadcasts[1].name, "clientApplySyncPulse");
  assert.deepEqual(broadcasts[1].command.nativeEffects, sync.command.nativeEffects);
  const receive = handlers.get("clientApplySyncPulse");
  await receive.call(sender(assistant), broadcasts[1].command);
  assert.equal(applied.mock.callCount(), 2);
  await receive.call(sender(gm), broadcasts[1].command);
  assert.equal(applied.mock.callCount(), 3);
  t.mock.method(channel, "executeForOthers", () => { throw new Error("offline"); });
  assert.equal((await CassetteSocket.broadcastCurrentSync()).ok, false);
  assert.deepEqual(writes, ["deckState"]);
});

test("missed Play followed by Volume recovers once; newer Stop wins", async () => {
  game.user = player;
  const schedule = patch => {
    values.deckState = state(patch);
    AudioEngine.scheduleStateRecovery(values.deckState);
  };
  schedule({});
  schedule({ seq: 5, volume: 0.4 });
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "volume" }));
  assert.equal(timers.size, 1);
  assert.equal([...timers][0].delay, 1000);
  await nextTimer();
  assert.equal(AudioEngine.getRuntimeState().playing, true);
  assert.equal(media.currentTime, 18);
  assert.equal(AudioEngine.getRuntimeState().playbackCommand.seq, 5);
  schedule({ seq: 6, playbackSeq: 6 });
  values.deckState = state({ seq: 7, playbackSeq: 7, status: "stopped" });
  await nextTimer();
  assert.equal(AudioEngine.getRuntimeState().playing, false);
  schedule(values.deckState);
  assert.equal(timers.size, 0);
});

test("sync preserves pending shuttle, projects once, and updates same-path ended metadata", async () => {
  const command = buildCommandFromDeckState(state({ seq: 10, playbackSeq: 10, startedAt: now + 500 }),
    { action: "seek", transportDelayMs: 500, suppressClick: true });
  const pending = AudioEngine.applyTransportCommand(command);
  const sync = { ...command, commandId: "pulse", action: "sync" };
  assert.equal((await AudioEngine.applyTransportCommand(sync)).ignored, true);
  assert.equal([...timers][0].delay, 500);
  game.time.serverTime += 500;
  await nextTimer();
  await pending;
  assert.equal(media.currentTime, 2);
  const newer = { ...sync, commandId: "new", authorityEpoch: 2, playbackSeq: 11, trackId: "two", anchorAt: now - 19500 };
  await AudioEngine.applyTransportCommand(newer);
  assert.equal(media.currentTime, 18);
  media.dispatchEvent(new Event("ended"));
  const ended = events.find(event => event.name.endsWith("audioTrackEnded")).payload;
  assert.deepEqual([ended.trackId, ended.authorityEpoch, ended.playbackSeq], ["two", 2, 11]);
  assert.equal((await AudioEngine.applyTransportCommand(sync)).ignored, true);
});

test("failed start is retryable by equal-order sync", async t => {
  const command = buildCommandFromDeckState(state({ authorityEpoch: 3 }));
  const play = t.mock.method(NativeAudioHandle.prototype, "play", async () => { throw new Error("failed"); });
  assert.equal((await AudioEngine.applyTransportCommand(command)).ok, false);
  play.mock.restore();
  await AudioEngine.applyTransportCommand({ ...command, commandId: "retry" });
  assert.equal(AudioEngine.getRuntimeState().playing, true);
});

test("idle authority skips heartbeat and interval changes restart only pulses", async () => {
  values.deckState = state({ status: "stopped", authorityHeartbeatAt: 1 });
  assert.equal((await ensureAuthorityState()).ignored, true);
  SyncService.start();
  assert.equal(intervals.size, 0);
  await new Promise(resolve => setImmediate(resolve));
  const [first] = intervals;
  await SyncService.refreshAuthority();
  assert.ok(intervals.has(first));
  values.syncPulseInterval = 20;
  SyncService.restartPulseTimer();
  assert.equal(intervals.size, 1);
  assert.equal([...intervals][0].delay, 20000);
  assert.deepEqual(writes, []);
});

for (const advancing of [true, false]) {
  test(`natural end deferrals are bounded when advancing=${advancing}`, async t => {
    values.deckState = state({ startedAt: now - 75000, expectedEndAt: now });
    const runtime = { playing: true, path: "a.mp3", duration: 60, currentTime: 56 };
    t.mock.method(AudioEngine, "getRuntimeState", () => runtime);
    t.mock.method(CassetteSocket, "broadcastTransportCommand", async () => {});
    SyncService.start();
    await new Promise(resolve => setImmediate(resolve));
    await nextTimer();
    assert.equal([...timers][0].delay, 5300);
    if (advancing) {
      runtime.currentTime++;
      await nextTimer();
      assert.equal([...timers][0].delay, 4050);
      runtime.currentTime++;
    }
    await nextTimer();
    assert.equal(values.deckState.status, "stopped");
  });
}

test("migration retry keeps the original backup until all writes succeed", async t => {
  values.migrationVersion = 5;
  values.deckState = state({ command: { legacy: true }, expectedEndAt: now - 1 });
  const original = structuredClone(values.deckState);
  const save = game.settings.set;
  const failing = t.mock.method(game.settings, "set", async (...args) => {
    if (args[1] === "migrationVersion") throw new Error("interrupted");
    return save(...args);
  });
  await assert.rejects(runMigrations(), /interrupted/);
  assert.deepEqual(values.migrationBackup.deckState, original);
  assert.equal(values.deckState.status, "stopped");
  assert.equal("command" in values.deckState, false);
  await assert.rejects(runMigrations(), /interrupted/);
  assert.deepEqual(values.migrationBackup.deckState, original);
  failing.mock.restore();
  await runMigrations();
  assert.equal(values.migrationVersion, 6);
  assert.deepEqual(values.migrationBackup, {});
  assert.deepEqual(writes.slice(-2), ["migrationVersion", "migrationBackup"]);
});

test("authority handoff, volume, noop, and closeLid never double-advance active offset", async () => {
  const handoff = await ensureAuthorityState({ force: true });
  assert.equal(handoff.command.offset, 18);
  assert.equal(handoff.command.anchorAt, now);
  assert.equal(projectPlaybackOffset(handoff.command, now), 18);
  assert.equal(projectPlaybackOffset(handoff.command, now + 5000), 22);

  const vol = await gmHandleTransportRequest({ requesterId: gm.id, action: "volume", volume: 0.5 });
  assert.equal(vol.command.offset, 18);
  assert.equal(vol.command.anchorAt, now);
  assert.equal(projectPlaybackOffset(vol.command, now), 18);
  assert.equal(projectPlaybackOffset(vol.command, now + 5000), 22);

  const close = await gmHandleTransportRequest({ requesterId: gm.id, action: "closeLid" });
  assert.equal(close.command.offset, 18);
  assert.equal(close.command.anchorAt, now);
  assert.equal(projectPlaybackOffset(close.command, now), 18);

  values.deckState = state({ offset: 2, startedAt: now - 20000 });
  const noop = await gmHandleTransportRequest({ requesterId: gm.id, action: "play", cassetteId: "missing" });
  assert.equal(noop.command.action, "noop");
  assert.equal(noop.command.offset, 18);
  assert.equal(noop.command.anchorAt, now);
  assert.equal(projectPlaybackOffset(noop.command, now), 18);

  values.deckState = state({ offset: 10, startedAt: now + 500 });
  const future = await ensureAuthorityState({ force: true });
  assert.equal(future.command.offset, 10);
  assert.equal(future.command.anchorAt, now + 500);
  assert.equal(projectPlaybackOffset(future.command, now), 10);
  assert.equal(projectPlaybackOffset(future.command, now + 1500), 10.8);
});

test("paused shuttle sets anchorAt in the future for shuttle delay", async () => {
  values.deckState = state({ status: "paused", offset: 10, startedAt: null, pausedAt: now - 5000, expectedEndAt: null });
  const cued = await gmHandleTransportRequest({ requesterId: gm.id, action: "seekForward" });
  assert.equal(cued.command.action, "cue");
  assert.equal(cued.command.transportDelayMs, 500);
  assert.equal(cued.command.anchorAt, now + 500);
  assert.equal(playbackAnchor(cued.command, now) - now, 500);
});

test("fresh world with null authorityUserId populates GM authority on sync and emits transportCommandReceived", async () => {
  values.deckState = state({ authorityUserId: null, authorityEpoch: 0 });
  const syncResult = gmBuildSyncCommand({ requesterId: gm.id, reason: "fresh" });
  assert.equal(syncResult.command.authorityUserId, gm.id);

  const pulseResult = await CassetteSocket.broadcastCurrentSync({ reason: "fresh" });
  assert.equal(pulseResult.ok, true);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].command.authorityUserId, gm.id);

  game.user = player;
  await handlers.get("clientApplySyncPulse").call(sender(gm), broadcasts[0].command);
  assert.equal(AudioEngine.getRuntimeState().playing, true);
  assert.equal(
    events.some(event => event.name === HOOKS.transportCommandReceived && event.payload.commandId === broadcasts[0].command.commandId),
    true
  );
});

test("migration replaces leftover non-v6 backup and repairs lidOpen playing and orphaned paused states", async t => {
  values.migrationVersion = 5;
  values.migrationBackup = {
    createdAt: 1000,
    fromVersion: 4,
    library: { stale: true },
    deckState: { stale: true },
    permissions: { stale: true }
  };
  values.deckState = state({ lidOpen: true, command: { legacy: true } });

  const save = game.settings.set;
  const failing = t.mock.method(game.settings, "set", async (...args) => {
    if (args[1] === "migrationVersion") throw new Error("interrupted");
    return save(...args);
  });

  await assert.rejects(runMigrations(), /interrupted/);
  assert.equal(values.migrationBackup.fromVersion, 5);
  assert.equal(values.migrationBackup.targetVersion, 6);
  assert.equal(values.migrationBackup.deckState.lidOpen, true);
  assert.equal(values.deckState.status, "stopped");
  assert.equal(values.deckState.startedAt, null);
  assert.equal(values.deckState.offset, 0);

  failing.mock.restore();
  await runMigrations();
  assert.equal(values.migrationVersion, 6);
  assert.deepEqual(values.migrationBackup, {});

  const orphanedPaused = migrateDeckStateValue(
    state({ status: "paused", trackId: "missing", startedAt: null, pausedAt: now - 100, offset: 5 }),
    values.library
  );
  assert.equal(orphanedPaused.status, "stopped");
  assert.equal(orphanedPaused.offset, 0);
  assert.equal(orphanedPaused.pausedAt, null);
  assert.equal(orphanedPaused.startedAt, null);
  assert.equal(orphanedPaused.expectedEndAt, null);
});

test("autoplay recovery runs synchronously for future anchor, applies pending volume, and unload resets command order", async () => {
  game.user = player;
  const blocked = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
  startPlayback = () => Promise.reject(blocked);

  values.deckState = state({ seq: 10, playbackSeq: 10, revision: 10, authorityEpoch: 2, offset: 12, startedAt: now + 500, volume: 0.7 });
  const initialCommand = {
    ...buildCommandFromDeckState(values.deckState, { action: "play" }),
    anchorAt: now + 500,
    transportDelayMs: 500
  };
  const blockedResult = await AudioEngine.applyTransportCommand(initialCommand);
  assert.equal(blockedResult.ok, false);
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, true);
  assert.equal(timers.size, 0);

  values.deckState = state({ seq: 11, playbackSeq: 10, revision: 11, authorityEpoch: 2, offset: 12, startedAt: now + 500, volume: 0.25 });
  let playCalls = 0;
  startPlayback = () => { playCalls += 1; return Promise.resolve(); };

  listeners.get("pointerdown")({ isTrusted: true });
  assert.equal(playCalls, 1);
  assert.equal(timers.size, 0);
  assert.equal(media.currentTime, 12);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, false);
  assert.equal(listeners.size, 0);
  assert.equal(AudioEngine.getRuntimeState().volume, 0.15);

  await AudioEngine.unload();
  const lowerEpoch = buildCommandFromDeckState(state({ authorityEpoch: 1, seq: 1, playbackSeq: 1, revision: 1 }), { action: "play" });
  const afterUnload = await AudioEngine.applyTransportCommand(lowerEpoch);
  assert.equal(afterUnload.ok, true);
  assert.notEqual(afterUnload.ignored, true);
  assert.equal(AudioEngine.getRuntimeState().playing, true);
});

test("SyncService refreshAuthority uses live deckState under concurrency and endTimer treats duration 0 as unknown", async t => {
  values.deckState = state({ startedAt: now - 75000, expectedEndAt: now, duration: 60 });
  const runtime = { playing: true, path: "a.mp3", duration: 0, currentTime: 56 };
  t.mock.method(AudioEngine, "getRuntimeState", () => runtime);
  t.mock.method(CassetteSocket, "broadcastTransportCommand", async () => ({ ok: true }));

  SyncService.start();
  await new Promise(resolve => setImmediate(resolve));
  await nextTimer();
  assert.equal([...timers][0].delay, 5300);
  assert.equal(values.deckState.status, "playing");
  SyncService.stop();
  PreloadService.clear();
  timers.clear();
  intervals.clear();

  const broadcasted = [];
  t.mock.method(CassetteSocket, "broadcastTransportCommand", async (cmd) => {
    broadcasted.push(cmd);
    return { ok: true };
  });
  t.mock.method(PreloadService, "preloadTrack", async () => ({ ok: true }));

  values.library = {
    revision: 2,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 0.8, volumeMultiplier: 0.6 },
      tracks: [{ id: "one", path: "concurrent.mp3", duration: 120 }]
    }]
  };
  values.deckState = state({
    authorityUserId: "old-gm",
    trackPath: "concurrent.mp3",
    duration: null,
    expectedEndAt: null,
    seq: 4,
    playbackSeq: 4,
    revision: 4
  });
  const baseSet = game.settings.set;
  t.mock.method(game.settings, "set", async (moduleId, key, val) => {
    await baseSet(moduleId, key, val);
    if (key === "deckState") {
      values.deckState = state({
        authorityUserId: gm.id,
        authorityEpoch: 2,
        trackPath: "concurrent.mp3",
        seq: 99,
        playbackSeq: 99,
        revision: 99,
        duration: 120,
        offset: 0,
        startedAt: now,
        expectedEndAt: now + 150000
      });
    }
    return val;
  });

  SyncService.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(SyncService.getStatus().scheduledEnd.playbackSeq, 99);
  assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, now + 150000);
  assert.equal(broadcasted.length, 0);
});

test("missed Volume and effects changes converge via state recovery without restarting audio", async t => {
  game.user = player;
  let playCalls = 0;
  startPlayback = () => { playCalls += 1; return Promise.resolve(); };
  const refreshEffects = t.mock.method(NativeAudioHandle.prototype, "refreshEffects");

  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  assert.equal(playCalls, 1);
  assert.equal(AudioEngine.getRuntimeState().volume, 0.42);

  values.deckState = state({ seq: 5, revision: 5, volume: 0.2 });
  AudioEngine.scheduleStateRecovery(values.deckState);
  assert.equal(timers.size, 1);
  await nextTimer();
  assert.equal(playCalls, 1);
  assert.equal(AudioEngine.getRuntimeState().volume, 0.12);

  await AudioEngine.applyTransportCommand({
    ...buildCommandFromDeckState(values.deckState),
    commandId: "unchanged-pulse",
    action: "sync"
  });
  assert.equal(refreshEffects.mock.callCount(), 0);

  values.effectsEnabled = false;
  values.deckState = state({ seq: 6, revision: 6, volume: 0.7, offset: 18, startedAt: now, playbackRate: 1 });
  AudioEngine.scheduleStateRecovery(values.deckState);
  assert.equal(timers.size, 1);
  await nextTimer();
  assert.equal(playCalls, 1);
  assert.equal(refreshEffects.mock.callCount(), 1);
  assert.equal(AudioEngine.getRuntimeState().volume, 0.7);
  assert.equal(media.playbackRate, 1);

  await AudioEngine.applyTransportCommand({
    ...buildCommandFromDeckState(values.deckState),
    commandId: "post-effects-pulse",
    action: "sync"
  });
  assert.equal(refreshEffects.mock.callCount(), 1);
});

test("pending sync volume update persists across refreshPersonalVolume", async () => {
  const initial = {
    ...buildCommandFromDeckState(state({ seq: 10, playbackSeq: 10, revision: 10, startedAt: now + 500, volume: 0.8 }), {
      action: "seek",
      transportDelayMs: 500,
      suppressClick: true
    }),
    anchorAt: now + 500
  };
  const pending = AudioEngine.applyTransportCommand(initial);

  const volumeSync = await AudioEngine.applyTransportCommand({
    ...initial,
    commandId: "pending-sync-vol",
    action: "sync",
    seq: 11,
    revision: 11,
    volume: 0.2
  });
  assert.equal(volumeSync.ignored, true);

  values.personalMute = true;
  AudioEngine.refreshPersonalVolume();
  values.personalMute = false;
  const restored = AudioEngine.refreshPersonalVolume();
  assert.equal(restored.volume, 0.12);

  game.time.serverTime += 500;
  await nextTimer();
  await pending;
  assert.equal(AudioEngine.getRuntimeState().volume, 0.12);
});

test("missed Play B followed by Pause B stops mismatched active handle A", async () => {
  game.user = player;
  values.library.cassettes[0].tracks.push({ id: "two", path: "b.mp3", duration: 60 });
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  assert.equal(AudioEngine.getRuntimeState().playing, true);
  assert.equal(AudioEngine.getRuntimeState().path, "a.mp3");

  values.deckState = state({
    seq: 6,
    playbackSeq: 6,
    revision: 6,
    trackId: "two",
    trackPath: "b.mp3",
    status: "paused",
    offset: 5,
    startedAt: null,
    pausedAt: now
  });
  AudioEngine.scheduleStateRecovery(values.deckState);
  await nextTimer();
  assert.equal(AudioEngine.getRuntimeState().playing, false);
});

test("GM handoff does not restart same track whereas new track on same file restarts", async () => {
  game.user = player;
  let playCalls = 0;
  startPlayback = () => { playCalls += 1; return Promise.resolve(); };
  values.library = {
    revision: 2,
    cassettes: [{
      id: "tape",
      effects: { preset: "clean" },
      tracks: [
        { id: "one", path: "shared.mp3", duration: 60 },
        { id: "two", path: "shared.mp3", duration: 60 }
      ]
    }]
  };
  values.deckState = state({
    seq: 4,
    playbackSeq: 4,
    authorityEpoch: 1,
    trackId: "one",
    trackPath: "shared.mp3",
    offset: 0,
    startedAt: now - 5000,
    playbackRate: 1
  });
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  assert.equal(playCalls, 1);

  media.currentTime = 5.3;
  values.deckState = state({
    seq: 5,
    revision: 5,
    playbackSeq: 4,
    authorityEpoch: 2,
    trackId: "one",
    trackPath: "shared.mp3",
    offset: 0,
    startedAt: now - 5000,
    playbackRate: 1
  });
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState));
  assert.equal(playCalls, 1);

  values.deckState = state({
    seq: 6,
    revision: 6,
    playbackSeq: 5,
    authorityEpoch: 2,
    trackId: "two",
    trackPath: "shared.mp3",
    offset: 0,
    startedAt: now - 5000,
    playbackRate: 1
  });
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState));
  assert.equal(playCalls, 2);
  assert.equal(media.currentTime, 5);

  media.dispatchEvent(new Event("ended"));
  const ended = events.findLast(event => event.name === HOOKS.audioTrackEnded).payload;
  assert.deepEqual([ended.trackId, ended.playbackSeq], ["two", 5]);
});

test("migration recalculates expectedEndAt when library track duration grew", () => {
  const library = {
    revision: 1,
    cassettes: [{ id: "tape", tracks: [{ id: "one", path: "a.mp3", duration: 200 }] }]
  };
  const extended = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "one",
    trackPath: "a.mp3",
    duration: 40,
    expectedEndAt: now - 10000,
    startedAt: now - 50000,
    offset: 0,
    playbackRate: 1,
    status: "playing"
  }, library);
  assert.equal(extended.status, "playing");
  assert.equal(extended.duration, 200);
  assert.equal(extended.expectedEndAt, now + 150000);

  const trulyEnded = migrateDeckStateValue({
    cassetteId: "tape",
    trackId: "one",
    trackPath: "a.mp3",
    duration: 100,
    expectedEndAt: now - 1000,
    startedAt: now - 80000,
    offset: 150,
    playbackRate: 1,
    status: "playing"
  }, library);
  assert.equal(trulyEnded.status, "stopped");
  assert.equal(trulyEnded.offset, 0);
});

test("requestSync propagates local errors, authority switches, and rejects stale responses", async () => {
  game.user = player;
  const blocked = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
  startPlayback = () => Promise.reject(blocked);
  channel.executeAsUser = async () => ({
    ok: true,
    serverNow: now,
    deckState: state(),
    command: buildCommandFromDeckState(state())
  });

  const failedApply = await CassetteSocket.requestSync({ reason: "test" });
  assert.equal(failedApply.ok, false);
  assert.equal(failedApply.reason, "autoplay blocked");

  startPlayback = () => Promise.resolve();
  channel.executeAsUser = async () => {
    game.users.activeGM = assistant;
    return { ok: true, serverNow: now, deckState: state(), command: buildCommandFromDeckState(state()) };
  };
  const switched = await CassetteSocket.requestSync({ reason: "test" });
  assert.equal(switched.ok, false);
  assert.equal(switched.code, "AUTHORITY_CHANGED");
  delete game.users.activeGM;

  values.deckState = state({ status: "paused", seq: 5, playbackSeq: 5, revision: 5, startedAt: null, pausedAt: now });
  channel.executeAsUser = async () => ({
    ok: true,
    serverNow: now,
    deckState: state({ seq: 4, playbackSeq: 4, revision: 4 }),
    command: buildCommandFromDeckState(state({ seq: 4, playbackSeq: 4, revision: 4, status: "playing" }))
  });
  const stale = await CassetteSocket.requestSync({ reason: "test" });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "STALE_SYNC");
  assert.equal(AudioEngine.getRuntimeState().playing, false);
  delete channel.executeAsUser;
});

test("SyncService retries after temporary authority claim failure and cancels on authority loss", async t => {
  values.deckState = state({ authorityUserId: "old-gm" });
  const baseSet = game.settings.set;
  let shouldFail = true;
  t.mock.method(game.settings, "set", async (moduleId, key, val) => {
    if (shouldFail && key === "deckState") throw new Error("temporary write error");
    return baseSet(moduleId, key, val);
  });

  SyncService.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(SyncService.getStatus().gmPulseActive, false);
  assert.equal(timers.size, 1);
  assert.equal([...timers][0].delay, 1500);

  shouldFail = false;
  await nextTimer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(SyncService.getStatus().gmPulseActive, true);
  assert.equal(SyncService.getStatus().endTimerActive, true);
  assert.equal(SyncService.getStatus().scheduledEnd.expectedEndAt, state().expectedEndAt);

  SyncService.stop();
  timers.clear();
  intervals.clear();
  values.deckState = state({ authorityUserId: "old-gm" });
  shouldFail = true;

  SyncService.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 1);

  game.users.activeGM = assistant;
  await SyncService.refreshAuthority({ reason: "lost-authority" });
  assert.equal(timers.size, 0);
  delete game.users.activeGM;
});

test("out-of-order effectsEnabledChanged and libraryChanged schedule client recovery", async t => {
  game.user = player;
  values.preloadStrategy = "none";
  values.library = {
    revision: 1,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 1, lowpass: 1800 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  values.deckState = state({ playbackRate: 1 });

  const hookHandlers = new Map();
  foundry.applications = { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } };
  Hooks.on = (name, fn) => hookHandlers.set(name, fn);
  const { registerHooks } = await import(`../scripts/hooks.mjs?hooks=${Date.now()}`);
  registerHooks();

  let playCalls = 0;
  startPlayback = () => { playCalls += 1; return Promise.resolve(); };
  const refreshEffects = t.mock.method(NativeAudioHandle.prototype, "refreshEffects");

  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  assert.equal(playCalls, 1);
  assert.equal(timers.size, 0);

  values.effectsEnabled = false;
  hookHandlers.get(HOOKS.effectsEnabledChanged)();
  assert.equal(timers.size, 1);
  await nextTimer();
  assert.equal(playCalls, 1);
  assert.equal(refreshEffects.mock.callCount(), 1);
  assert.equal(refreshEffects.mock.calls.at(-1).arguments[0].nativeEffects.enabled, false);

  values.effectsEnabled = true;
  values.library = {
    revision: 2,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 1, lowpass: 900 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  hookHandlers.get(HOOKS.libraryChanged)();
  assert.equal(timers.size, 1);
  await nextTimer();
  assert.equal(playCalls, 1);
  assert.equal(refreshEffects.mock.callCount(), 2);
  assert.equal(refreshEffects.mock.calls.at(-1).arguments[0].nativeEffects.lowpass, 900);
});

test("pending playback reconciles deferred effects recovery after play settles with pulses disabled", async t => {
  game.user = player;
  values.preloadStrategy = "none";
  values.syncPulseInterval = 0;
  values.library = {
    revision: 1,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.6, lowpass: 5600 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  values.deckState = state({ playbackRate: 1, volume: 0.7 });

  let playCalls = 0;
  let releasePlay;
  startPlayback = () => {
    playCalls += 1;
    return new Promise(resolve => { releasePlay = resolve; });
  };
  const refreshEffects = t.mock.method(NativeAudioHandle.prototype, "refreshEffects");

  const pending = AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(playCalls, 1);

  values.library = {
    revision: 2,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.2, lowpass: 900 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  AudioEngine.scheduleStateRecovery(values.deckState);
  assert.equal(timers.size, 1);
  await nextTimer();
  assert.equal(timers.size, 0);
  assert.equal(playCalls, 1);

  releasePlay();
  await pending;

  assert.equal(playCalls, 1);
  assert.equal(refreshEffects.mock.callCount(), 1);
  assert.equal(refreshEffects.mock.calls[0].arguments[0].nativeEffects.lowpass, 900);
  assert.ok(Math.abs(AudioEngine.getRuntimeState().volume - 0.14) < 1e-6);
  assert.equal(timers.size, 0);

  AudioEngine.scheduleStateRecovery(values.deckState);
  assert.equal(timers.size, 0);
});

test("autoplay unlock refreshes acoustics from library/world while preserving newer volume and transport intent", async t => {
  game.user = player;
  values.preloadStrategy = "none";
  values.syncPulseInterval = 0;
  const blocked = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
  const playSpy = t.mock.method(NativeAudioHandle.prototype, "play");

  values.library = {
    revision: 1,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.6, lowpass: 5600 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  values.deckState = state({ playbackRate: 1, volume: 0.7 });

  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, true);

  values.library = {
    revision: 2,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.2, lowpass: 900 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  AudioEngine.scheduleStateRecovery(values.deckState);
  await nextTimer();
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, true);

  startPlayback = () => Promise.resolve();
  listeners.get("pointerdown")({ isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(AudioEngine.getRuntimeState().autoplayBlocked, false);
  assert.equal(AudioEngine.getRuntimeState().playing, true);
  assert.ok(Math.abs(AudioEngine.getRuntimeState().volume - 0.14) < 1e-6);
  assert.equal(playSpy.mock.calls.at(-1).arguments[0].nativeEffects.lowpass, 900);

  await AudioEngine.unload();

  // Newer socket volume preserved while refreshing acoustics from library/world
  values.library = {
    revision: 2,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.6, lowpass: 5600 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  values.deckState = state({ seq: 4, revision: 4, playbackSeq: 4, playbackRate: 1, volume: 0.7 });
  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand(buildCommandFromDeckState(values.deckState, { action: "play" }));
  await AudioEngine.applyTransportCommand({
    action: "volume",
    seq: 5,
    revision: 5,
    playbackSeq: 4,
    authorityEpoch: 1,
    volume: 0.5,
    clickSfx: false
  });
  values.library = {
    revision: 3,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.2, lowpass: 900 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  startPlayback = () => Promise.resolve();
  listeners.get("pointerdown")({ isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(Math.abs(AudioEngine.getRuntimeState().volume - 0.10) < 1e-6);
  assert.equal(playSpy.mock.calls.at(-1).arguments[0].nativeEffects.lowpass, 900);

  await AudioEngine.unload();

  // Newer socket transport intent preserved over lagging world deckState
  values.deckState = state({ seq: 4, revision: 4, playbackSeq: 4, playbackRate: 1, volume: 0.7 });
  values.library = {
    revision: 3,
    cassettes: [{
      id: "tape",
      effects: { preset: "old-tape", playbackRate: 1, volumeMultiplier: 0.2, lowpass: 900 },
      tracks: [{ id: "one", path: "a.mp3", duration: 60 }]
    }]
  };
  startPlayback = () => Promise.reject(blocked);
  await AudioEngine.applyTransportCommand({
    commandId: "newer-socket-play",
    action: "play",
    status: "playing",
    seq: 6,
    revision: 6,
    playbackSeq: 6,
    authorityEpoch: 1,
    cassetteId: "tape",
    trackId: "one",
    path: "a.mp3",
    offset: 0,
    anchorAt: now,
    issuedAt: now,
    playbackRate: 1,
    volume: 0.7,
    volumeMultiplier: 0.6,
    clickSfx: false,
    nativeEffects: { enabled: true, preset: "old-tape", lowpass: 5600 }
  });
  startPlayback = () => Promise.resolve();
  listeners.get("pointerdown")({ isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(Math.abs(AudioEngine.getRuntimeState().volume - 0.42) < 1e-6);
  assert.equal(playSpy.mock.calls.at(-1).arguments[0].nativeEffects.lowpass, 5600);
});
