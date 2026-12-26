import { getSharedNow, normalizeDuration, normalizeTimestamp } from "./utils.mjs";
import { DEFAULT_DECK_STATE, DEFAULT_LIBRARY, DEFAULT_PERMISSIONS, DEFAULT_WIDGET_STATE, SCHEMA_VERSIONS, SETTINGS } from "./constants.mjs";
import { logger } from "./logger.mjs";
import { getSetting, setSetting } from "./settings.mjs";
import { AuthorityService } from "./authority.mjs";
import { normalizeCassette } from "../models/cassette.mjs";
import { estimateOffset, expectedEndAt as computeExpectedEndAt, normalizePlaybackRate, normalizeTrackPath } from "../models/deck-state.mjs";
import { isSafeAudioPath } from "../models/validators.mjs";

const MIGRATION_VERSION = 6;
let migrationInProgress = false;

export function isMigrationInProgress() {
  return migrationInProgress;
}

function deepClone(value) {
  return foundry.utils.deepClone(value);
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function differs(a, b) {
  try { return JSON.stringify(stable(a)) !== JSON.stringify(stable(b)); }
  catch (_error) { return true; }
}

function normalizeWidgetPosition(position) {
  const left = Number(position?.left);
  const top = Number(position?.top);
  return Number.isFinite(left) && Number.isFinite(top) ? { left: Math.max(8, Math.round(left)), top: Math.max(8, Math.round(top)) } : null;
}

function normalizeWidgetSize(size) {
  const width = Number(size?.width);
  return Number.isFinite(width) ? { width: Math.max(320, Math.round(width)) } : null;
}

async function migrateWidgetState() {
  const raw = getSetting(SETTINGS.widgetState) ?? {};
  const current = foundry.utils.mergeObject(deepClone(DEFAULT_WIDGET_STATE), raw, { inplace: false });
  const next = {
    lastKnownPosition: normalizeWidgetPosition(current.lastKnownPosition),
    lastKnownSize: normalizeWidgetSize(current.lastKnownSize),
    browserOpen: Boolean(raw.browserOpen ?? raw.libraryOpen ?? false),
    diagnostics: Boolean(current.diagnostics),
    debugOverlay: Boolean(current.debugOverlay),
    calibrationMode: Boolean(current.calibrationMode)
  };
  if (!differs(current, next)) return false;
  await setSetting(SETTINGS.widgetState, next);
  return true;
}

function migrateCassetteEffects(source = {}) {
  const legacyPreset = source.effectPreset ?? source.preset ?? source.effect?.preset ?? source.effects?.preset;
  const legacyIntensity = source.effectIntensity ?? source.intensity ?? source.effect?.intensity ?? source.effects?.intensity;
  return {
    effects: {
      ...(source.effects ?? {}),
      preset: String(legacyPreset || "clean"),
      intensity: Number.isFinite(Number(legacyIntensity)) ? Number(legacyIntensity) : 1
    }
  };
}

function migrateLibraryValue(raw) {
  const source = foundry.utils.mergeObject(deepClone(DEFAULT_LIBRARY), raw ?? {}, { inplace: false });
  const cassettes = Array.isArray(source.cassettes) ? source.cassettes : [];
  return {
    ...source,
    schemaVersion: SCHEMA_VERSIONS.library,
    revision: Math.max(0, Number(source.revision ?? 0) || 0),
    updatedAt: normalizeTimestamp(source.updatedAt),
    cassettes: cassettes.map((cassette) => normalizeCassette({ ...cassette, ...migrateCassetteEffects(cassette) }))
  };
}

export function migrateDeckStateValue(raw, library) {
  const deck = foundry.utils.mergeObject(deepClone(DEFAULT_DECK_STATE), raw ?? {}, { inplace: false });
  delete deck.command;
  const status = ["idle", "playing", "paused", "stopped"].includes(String(deck.status)) ? String(deck.status) : "idle";
  const cassette = library?.cassettes?.find?.((item) => item.id === deck.cassetteId) ?? null;
  const track = cassette?.tracks?.find?.((item) => item.id === deck.trackId) ?? null;
  const previousPath = normalizeTrackPath(deck.trackPath);
  const rawNextPath = track ? normalizeTrackPath(track.path) : (cassette ? previousPath : null);
  const nextPath = rawNextPath && isSafeAudioPath(rawNextPath, { allowRemote: false }) ? rawNextPath : null;
  const sameMediaIdentity = Boolean(track && previousPath && nextPath && previousPath === nextPath);
  const legacyMissingPath = Boolean(track && !previousPath && nextPath);
  const deckDuration = normalizeDuration(deck.duration);
  const trackDuration = normalizeDuration(track?.duration);
  const duration = sameMediaIdentity
    ? (trackDuration ?? deckDuration)
    : trackDuration;
  const now = getSharedNow();
  const startedAt = normalizeTimestamp(deck.startedAt);
  const playbackRate = normalizePlaybackRate(deck.playbackRate);
  const offset = Math.max(0, Number(deck.offset ?? 0) || 0);
  const durationChanged = sameMediaIdentity && duration !== null && duration !== deckDuration;
  let expectedEndAt = null;
  if (sameMediaIdentity) {
    expectedEndAt = durationChanged
      ? (status === "playing" && startedAt ? computeExpectedEndAt({ ...deck, status, startedAt, offset, playbackRate }, duration, now) : null)
      : normalizeTimestamp(deck.expectedEndAt);
  } else if (legacyMissingPath && status === "playing" && startedAt && duration !== null) {
    expectedEndAt = computeExpectedEndAt({ ...deck, status, startedAt, offset, playbackRate }, duration, now);
  }
  const activeStatus = status === "playing" || status === "paused";
  const expired = (status === "playing" && (!cassette || !track || !nextPath || Boolean(deck.lidOpen)
    || (previousPath && !sameMediaIdentity) || !startedAt
    || (!durationChanged && expectedEndAt && expectedEndAt <= now) || (duration && estimateOffset({ ...deck, status, startedAt, offset, playbackRate }, now) >= duration)))
    || (status === "paused" && (!cassette || !track || !nextPath || (previousPath && !sameMediaIdentity)));
  const resolvedCassetteId = cassette ? String(cassette.id) : null;
  const resolvedTrackId = cassette && track ? String(track.id) : null;
  return {
    ...deck,
    schemaVersion: SCHEMA_VERSIONS.deckState,
    revision: Math.max(0, Number(deck.revision ?? 0) || 0),
    seq: Math.max(0, Number(deck.seq ?? 0) || 0),
    playbackSeq: Math.max(0, Number(deck.playbackSeq ?? deck.seq ?? 0) || 0),
    authorityEpoch: Math.max(0, Number(deck.authorityEpoch ?? 0) || 0),
    authorityUserId: deck.authorityUserId ? String(deck.authorityUserId) : null,
    authorityHeartbeatAt: normalizeTimestamp(deck.authorityHeartbeatAt),
    status: expired ? "stopped" : (!cassette && !activeStatus ? "idle" : status),
    cassetteId: resolvedCassetteId,
    trackId: resolvedTrackId,
    trackPath: resolvedTrackId ? nextPath : null,
    startedAt: expired ? null : startedAt,
    pausedAt: expired ? null : normalizeTimestamp(deck.pausedAt),
    offset: expired ? 0 : offset,
    playbackRate,
    duration: resolvedTrackId ? duration : null,
    expectedEndAt: expired ? null : expectedEndAt,
    volume: Math.min(1, Math.max(0, Number(deck.volume ?? 0.8) || 0)),
    lidOpen: Boolean(deck.lidOpen)
  };
}

function migratePermissionsValue(raw) {
  const permissions = foundry.utils.mergeObject(deepClone(DEFAULT_PERMISSIONS), raw ?? {}, { inplace: false });
  permissions.schemaVersion = SCHEMA_VERSIONS.permissions;
  permissions.defaultPlayer = foundry.utils.mergeObject(deepClone(DEFAULT_PERMISSIONS.defaultPlayer), permissions.defaultPlayer ?? {}, { inplace: false });
  permissions.users = permissions.users && typeof permissions.users === "object" ? permissions.users : {};
  return permissions;
}

async function maybeSet(key, next, label) {
  const current = getSetting(key);
  if (!differs(current, next)) return false;
  await setSetting(key, next);
  logger.info(`Migration updated ${label}.`);
  return true;
}

export async function runMigrations() {
  let changed = await migrateWidgetState();
  if (!AuthorityService.isLocalAuthority) {
    logger.log("Client migration complete. World migration is reserved for the active authority GM.");
    return { ok: true, changed, worldSkipped: true };
  }

  migrationInProgress = true;
  try {
    const installedVersion = Math.max(0, Number(getSetting(SETTINGS.migrationVersion) ?? 0) || 0);
    const existingBackup = getSetting(SETTINGS.migrationBackup);
    const hasAnyBackup = Boolean(existingBackup && typeof existingBackup === "object" && Object.keys(existingBackup).length > 0);
    const hasCurrentBackup = Number(existingBackup?.targetVersion) === MIGRATION_VERSION
      && Number(existingBackup?.fromVersion) === installedVersion;
    if (installedVersion >= MIGRATION_VERSION) {
      if (installedVersion === MIGRATION_VERSION && hasAnyBackup) await setSetting(SETTINGS.migrationBackup, {});
      logger.log(`Migration already current at version ${installedVersion}.`);
      return { ok: true, changed, migrationVersion: installedVersion, current: true };
    }

    if (!hasCurrentBackup) {
      await setSetting(SETTINGS.migrationBackup, {
        createdAt: Date.now(),
        fromVersion: installedVersion,
        targetVersion: MIGRATION_VERSION,
        library: deepClone(getSetting(SETTINGS.library)),
        deckState: deepClone(getSetting(SETTINGS.deckState)),
        permissions: deepClone(getSetting(SETTINGS.permissions))
      });
    }

    const library = migrateLibraryValue(getSetting(SETTINGS.library));
    changed = await maybeSet(SETTINGS.library, library, "library") || changed;
    changed = await maybeSet(SETTINGS.deckState, migrateDeckStateValue(getSetting(SETTINGS.deckState), library), "deck state") || changed;
    changed = await maybeSet(SETTINGS.permissions, migratePermissionsValue(getSetting(SETTINGS.permissions)), "permissions") || changed;
    await setSetting(SETTINGS.migrationVersion, MIGRATION_VERSION);
    await setSetting(SETTINGS.migrationBackup, {});
    changed = true;

    logger.log(`Migration check complete. Changed: ${changed ? "yes" : "no"}.`);
    return { ok: true, changed, migrationVersion: MIGRATION_VERSION };
  } finally {
    migrationInProgress = false;
  }
}
