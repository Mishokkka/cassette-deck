import { SETTINGS } from "../core/constants.mjs";
import { getDeckState, getSetting } from "../core/settings.mjs";
import { logger } from "../core/logger.mjs";
import { normalizeDuration, resolveFoundryAudioPath } from "../core/utils.mjs";
import { getVisibleCassetteById, getVisibleTrackSummaries } from "./library-service.mjs";

const DEFAULT_METADATA_TIMEOUT_MS = 4500;
const DEFAULT_MAX_ENTRIES = 40;
const DEFAULT_PRELOAD_CONCURRENCY = 4;

export class PreloadService {
  static #cache = new Map();
  static #warmInfo = null;
  static #lastWarmSummary = null;
  static #warmGeneration = 0;
  static #cacheClearGeneration = 0;
  static #stats = { hits: 0, misses: 0, timeouts: 0, errors: 0, evicted: 0, cancelled: 0, obsolete: 0 };

  static #makeWarmSummary(overrides = {}) {
    return {
      timestamp: Date.now(),
      reason: null,
      strategy: null,
      requested: 0,
      attempted: 0,
      ready: 0,
      loading: 0,
      timeout: 0,
      errors: 0,
      obsolete: 0,
      superseded: false,
      invalidated: false,
      cancelled: 0,
      cacheSize: this.#cache.size,
      concurrency: 0,
      durationMs: 0,
      generation: this.#warmGeneration,
      previousGeneration: null,
      ...overrides
    };
  }

  static async preloadTrack(track, options = {}) {
    if (!track?.path) return { ok: false, reason: "track has no audio path" };
    const path = String(track.path).trim();
    if (!path) return { ok: false, reason: "track has empty audio path" };

    const startClearGen = this.#cacheClearGeneration;
    const expectedWarmGen = Number.isFinite(Number(options.warmGeneration)) ? Number(options.warmGeneration) : null;
    const isInvalidated = () => startClearGen !== this.#cacheClearGeneration
      || (expectedWarmGen !== null && expectedWarmGen !== this.#warmGeneration);

    const cached = this.#cache.get(path);
    if (cached) {
      cached.lastAccessed = Date.now();
      if (cached.promise && cached.status === "loading") await cached.promise.catch(() => null);
      if (isInvalidated()) return { ok: false, path, status: "cancelled", reason: "preload cache invalidated" };
      const latest = this.#cache.get(path);
      if (latest && latest !== cached) {
        if (latest.promise && latest.status === "loading") await latest.promise.catch(() => null);
        if (isInvalidated()) return { ok: false, path, status: "cancelled", reason: "preload cache invalidated" };
        const latestFailed = ["error", "timeout", "cancelled", "obsolete"].includes(latest.status) || latest.ok === false;
        if (!latestFailed || options.retryFailed === false) {
          this.#stats.hits += 1;
          return latest;
        }
      }
      const current = this.#cache.get(path);
      const failed = ["error", "timeout", "cancelled", "obsolete"].includes(cached.status) || cached.ok === false;
      const retryFailed = options.retryFailed !== false;
      if (!failed || !retryFailed) {
        this.#stats.hits += 1;
        return cached;
      }
      if (current === cached) {
        this.#releaseEntry(cached, { countEvicted: false });
        this.#cache.delete(path);
      } else if (current && current.status === "loading") {
        await current.promise?.catch(() => null);
        if (isInvalidated()) return { ok: false, path, status: "cancelled", reason: "preload cache invalidated" };
        return current;
      }
    }

    if (isInvalidated()) return { ok: false, path, status: "cancelled", reason: "preload cache invalidated" };
    this.#stats.misses += 1;
    this.#enforceCacheLimit({ reserve: 1 });

    const result = {
      ok: true,
      path,
      src: resolveFoundryAudioPath(path),
      timestamp: Date.now(),
      lastAccessed: Date.now(),
      duration: normalizeDuration(track.duration),
      status: "loading",
      kind: options.kind ?? "metadata",
      reason: options.reason ?? null,
      warmGeneration: Number.isFinite(Number(options.warmGeneration)) ? Number(options.warmGeneration) : null,
      nativeAudio: null,
      promise: null,
      cancel: null,
      error: null
    };

    this.#cache.set(path, result);

    try {
      const audio = new Audio();
      audio.preload = "metadata";
      audio.src = result.src;
      result.nativeAudio = audio;
      result.promise = loadAudioMetadata(audio, result, options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS);
      audio.load();
      await result.promise.catch(() => null);
      result.promise = null;
      result.cancel = null;
      if (result.status === "timeout") this.#stats.timeouts += 1;
      if (result.status === "error") this.#stats.errors += 1;
      if (result.status === "cancelled") this.#stats.cancelled += 1;
      logger.log("Preloaded audio metadata.", { path, duration: result.duration, status: result.status });
    } catch (error) {
      result.ok = false;
      result.status = "error";
      result.error = error?.message ?? "audio metadata preload failed";
      result.reason = result.error;
      this.#releaseMediaReference(result);
      result.promise = null;
      result.cancel = null;
      this.#stats.errors += 1;
      logger.warn("Audio metadata preload failed.", error);
    }

    return result;
  }

  static async preloadTracks(tracks = [], options = {}) {
    const startedAt = Date.now();
    const max = Number.isFinite(Number(options.max)) ? Math.max(0, Number(options.max)) : this.#getMaxEntries();
    const concurrency = Number.isFinite(Number(options.concurrency))
      ? Math.max(1, Math.floor(Number(options.concurrency)))
      : this.#getConcurrency();
    const warmGeneration = Number.isFinite(Number(options.warmGeneration)) ? Number(options.warmGeneration) : null;
    const shouldContinue = typeof options.shouldContinue === "function"
      ? options.shouldContinue
      : () => warmGeneration === null || warmGeneration === this.#warmGeneration;
    const unique = uniqueTracks(tracks, max);
    const results = new Array(unique.length);
    let cursor = 0;
    let attempted = 0;

    const worker = async () => {
      while (cursor < unique.length) {
        if (!shouldContinue()) return;
        const index = cursor;
        cursor += 1;
        attempted += 1;
        results[index] = await this.preloadTrack(unique[index], { ...options, warmGeneration });
      }
    };

    const workerCount = Math.min(concurrency, unique.length);
    if (workerCount > 0) await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const skipped = Math.max(0, unique.length - attempted);
    const summary = this.#makeWarmSummary({
      reason: options.reason ?? null,
      strategy: options.strategy ?? null,
      requested: tracks.length,
      attempted,
      ready: results.filter((entry) => entry?.status === "ready").length,
      loading: results.filter((entry) => entry?.status === "loading").length,
      timeout: results.filter((entry) => entry?.status === "timeout").length,
      errors: results.filter((entry) => entry?.status === "error").length,
      obsolete: results.filter((entry) => entry?.status === "obsolete").length + skipped,
      cancelled: skipped,
      superseded: warmGeneration !== null && warmGeneration !== this.#warmGeneration,
      concurrency: workerCount,
      durationMs: Date.now() - startedAt,
      generation: warmGeneration ?? this.#warmGeneration,
      cacheSize: this.#cache.size
    });
    if (warmGeneration === null || warmGeneration === this.#warmGeneration) {
      this.#lastWarmSummary = summary;
    }

    return results;
  }

  static async warmFromCurrentContext({ reason = "manual", force = false } = {}) {
    const strategy = String(getSetting(SETTINGS.preloadStrategy) || "cassette");
    if (strategy === "none" && !force) {
      this.#lastWarmSummary = this.#makeWarmSummary({ reason, strategy });
      return this.#lastWarmSummary;
    }

    if (force) {
      const previousGeneration = this.#warmGeneration;
      this.#warmGeneration += 1;
      this.#cancelLoadingWarmEntries(previousGeneration);
    }
    if (this.#warmInfo && this.#warmInfo.generation === this.#warmGeneration) return this.#warmInfo.promise;

    const startedAt = Date.now();
    const generation = this.#warmGeneration;
    const promise = (async () => {
      try {
        const maxEntries = this.#getMaxEntries();
        const tracks = this.#resolveTracksForStrategy(strategy, { max: maxEntries });
        const concurrency = this.#getConcurrency();
        const results = await this.preloadTracks(tracks, {
          strategy,
          reason,
          max: maxEntries,
          kind: "metadata",
          concurrency,
          warmGeneration: generation,
          shouldContinue: () => generation === this.#warmGeneration
        });

        const attemptedEntries = results.filter(Boolean);
        const skipped = Math.max(0, results.length - attemptedEntries.length);
        const summary = this.#makeWarmSummary({
          reason,
          strategy,
          requested: tracks.length,
          attempted: attemptedEntries.length,
          ready: attemptedEntries.filter((entry) => entry?.status === "ready").length,
          loading: attemptedEntries.filter((entry) => entry?.status === "loading").length,
          timeout: attemptedEntries.filter((entry) => entry?.status === "timeout").length,
          errors: attemptedEntries.filter((entry) => entry?.status === "error").length,
          obsolete: attemptedEntries.filter((entry) => entry?.status === "obsolete").length + skipped,
          cancelled: skipped,
          superseded: generation !== this.#warmGeneration,
          cacheSize: this.#cache.size,
          concurrency: Math.min(concurrency, results.length),
          durationMs: Date.now() - startedAt,
          generation
        });

        if (generation === this.#warmGeneration) this.#lastWarmSummary = summary;
        return summary;
      } finally {
        if (this.#warmInfo?.promise === promise) this.#warmInfo = null;
      }
    })();

    this.#warmInfo = { promise, generation, startedAt, reason, strategy };
    return promise;
  }

  static async warmSelectedCassette({ includeNext = getSetting(SETTINGS.preloadNextTrack), reason = "selected-cassette" } = {}) {
    const deckState = getDeckState();
    const cassette = deckState.cassetteId ? getVisibleCassetteById(deckState.cassetteId, game.user) : null;
    if (!cassette) return [];

    const tracks = includeNext ? getCurrentAndNextTracks(cassette, deckState.trackId) : [getCurrentTrack(cassette, deckState.trackId)];
    return this.preloadTracks(tracks.filter(Boolean), { strategy: "selected", reason, max: this.#getMaxEntries(), concurrency: this.#getConcurrency() });
  }

  static getCached(path) {
    const key = String(path || "").trim();
    if (!key) return null;
    const cached = this.#cache.get(key) ?? null;
    if (cached) cached.lastAccessed = Date.now();
    return cached;
  }

  static recordDuration(path, value) {
    const duration = normalizeDuration(value);
    const key = String(path ?? "").trim();
    if (!key || !duration) return { updated: false, duration: null };
    const cached = this.#cache.get(key);
    const updated = cached?.duration !== duration;
    if (!cached) this.#enforceCacheLimit({ reserve: 1 });
    const entry = cached ?? { path: key, timestamp: Date.now(), kind: "metadata" };
    entry.cancel?.();
    Object.assign(entry, { duration, lastAccessed: Date.now(), ok: true, status: "ready", error: null, reason: null });
    this.#cache.set(key, entry);
    return { updated, duration };
  }

  static getCachedDuration(path) {
    const cached = this.getCached(path);
    return normalizeDuration(cached?.duration);
  }

  static peekCachedDuration(path) {
    const key = String(path || "").trim();
    if (!key) return null;
    return normalizeDuration(this.#cache.get(key)?.duration);
  }

  static getState() {
    return Array.from(this.#cache.values()).map((entry) => ({
      ok: entry.ok,
      path: entry.path,
      status: entry.status,
      duration: normalizeDuration(entry.duration),
      error: entry.error ?? null,
      timestamp: entry.timestamp,
      lastAccessed: entry.lastAccessed,
      kind: entry.kind ?? "metadata",
      reason: entry.reason ?? null,
      warmGeneration: entry.warmGeneration ?? null
    }));
  }

  static getSummary() {
    const entries = this.getState();
    return {
      strategy: String(getSetting(SETTINGS.preloadStrategy) || "cassette"),
      preloadNextTrack: Boolean(getSetting(SETTINGS.preloadNextTrack)),
      maxEntries: this.#getMaxEntries(),
      cacheSize: entries.length,
      ready: entries.filter((entry) => entry.status === "ready").length,
      loading: entries.filter((entry) => entry.status === "loading").length,
      timeout: entries.filter((entry) => entry.status === "timeout").length,
      errors: entries.filter((entry) => entry.status === "error").length,
      warming: Boolean(this.#warmInfo),
      warmReason: this.#warmInfo?.reason ?? null,
      warmAgeMs: this.#warmInfo ? Date.now() - this.#warmInfo.startedAt : null,
      warmGeneration: this.#warmGeneration,
      concurrency: this.#getConcurrency(),
      stats: { ...this.#stats },
      lastWarmSummary: this.#lastWarmSummary,
      entries
    };
  }

  static clear() {
    this.#cacheClearGeneration += 1;
    for (const entry of this.#cache.values()) this.#releaseEntry(entry, { countEvicted: false });

    this.#cache.clear();
    this.#lastWarmSummary = null;
    this.#warmInfo = null;
    this.#warmGeneration += 1;
  }

  static #resolveTracksForStrategy(strategy, { max = this.#getMaxEntries() } = {}) {
    const deckState = getDeckState();
    const cassette = deckState.cassetteId ? getVisibleCassetteById(deckState.cassetteId, game.user) : null;
    const includeNext = Boolean(getSetting(SETTINGS.preloadNextTrack));

    if (strategy === "current") {
      return [getCurrentTrack(cassette, deckState.trackId)].filter(Boolean);
    }

    if (strategy === "cassette") {
      if (!cassette) return [];
      const allTracks = Array.isArray(cassette.tracks) ? [...cassette.tracks] : [];
      const priority = includeNext
        ? getCurrentAndNextTracks(cassette, deckState.trackId)
        : [getCurrentTrack(cassette, deckState.trackId)].filter(Boolean);
      const priorityIds = new Set(priority.map((track) => track.id));
      return [...priority, ...allTracks.filter((track) => !priorityIds.has(track.id))];
    }

    if (strategy === "visible") {
      return getVisibleTrackSummaries({ visibleTo: game.user, limit: max });
    }

    return [];
  }

  static #getMaxEntries() {
    const value = Number(getSetting(SETTINGS.preloadMaxEntries));
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_ENTRIES;
  }

  static #getConcurrency() {
    const value = Number(getSetting(SETTINGS.preloadConcurrency));
    return Number.isFinite(value) && value > 0 ? Math.min(8, Math.max(1, Math.floor(value))) : DEFAULT_PRELOAD_CONCURRENCY;
  }

  static #enforceCacheLimit({ reserve = 0 } = {}) {
    const max = this.#getMaxEntries();
    if (!Number.isFinite(max) || max <= 0) return;

    while (this.#cache.size + reserve > max) {
      let oldestKey = null;
      let oldestEntry = null;
      let oldestTime = Infinity;

      for (const [key, entry] of this.#cache.entries()) {
        const time = Number(entry.lastAccessed ?? entry.timestamp ?? 0);
        if (time >= oldestTime) continue;
        oldestTime = time;
        oldestKey = key;
        oldestEntry = entry;
      }

      if (!oldestKey || !oldestEntry) break;
      this.#releaseEntry(oldestEntry, { countEvicted: true });
      this.#cache.delete(oldestKey);
    }
  }

  static invalidateWarm(reason = "invalidated") {
    const previousGeneration = this.#warmGeneration;
    this.#warmGeneration += 1;
    const cancelled = this.#cancelLoadingWarmEntries(previousGeneration);
    this.#lastWarmSummary = this.#makeWarmSummary({
      reason,
      invalidated: true,
      generation: this.#warmGeneration,
      previousGeneration,
      cancelled
    });
  }

  static #cancelLoadingWarmEntries(generation = null) {
    let count = 0;
    for (const entry of this.#cache.values()) {
      if (entry?.status !== "loading") continue;
      if (generation !== null && entry.warmGeneration !== generation) continue;
      try {
        entry.cancel?.();
        count += 1;
      } catch (_error) {
        // Cancellation is best effort.
      }
    }
    return count;
  }

  static #releaseEntry(entry, { countEvicted = false } = {}) {
    try {
      entry?.cancel?.();
      if (countEvicted) this.#stats.evicted += 1;
    } catch (_error) {
      // Cancellation is best effort.
    }
    this.#releaseMediaReference(entry);
    if (entry) {
      entry.promise = null;
      entry.cancel = null;
    }
  }

  static #releaseMediaReference(entry) {
    const audio = entry?.nativeAudio;
    if (!audio) return;
    try {
      audio.removeAttribute("src");
      audio.load?.();
    } catch (_error) {
      // Browser cleanup is best effort.
    }
    entry.nativeAudio = null;
  }
}

function loadAudioMetadata(audio, result, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timeout = null;

    const finish = (status = "ready", error = null) => {
      if (settled) return;
      settled = true;
      audio.removeEventListener("loadedmetadata", onReady);
      audio.removeEventListener("durationchange", onReady);
      audio.removeEventListener("canplay", onReady);
      audio.removeEventListener("error", onError);
      if (timeout !== null) window.clearTimeout(timeout);

      const duration = normalizeDuration(audio.duration);
      if (duration !== null) result.duration = duration;
      result.status = duration !== null ? "ready" : status;
      if (error) {
        result.ok = false;
        result.error = error;
        result.reason = error;
      }
      try {
        audio.removeAttribute("src");
        audio.load?.();
      } catch (_error) {
        // Browser cleanup is best effort.
      }
      result.nativeAudio = null;
      result.cancel = null;
      resolve(result);
    };

    const onReady = () => {
      const duration = normalizeDuration(audio.duration);
      if (duration === null) return;
      result.duration = duration;
      finish("ready");
    };

    const onError = () => {
      const code = audio.error?.code ? `HTMLMediaError ${audio.error.code}` : "audio metadata error";
      finish("error", code);
    };

    result.cancel = () => finish("cancelled");

    audio.addEventListener("loadedmetadata", onReady);
    audio.addEventListener("durationchange", onReady);
    audio.addEventListener("canplay", onReady);
    audio.addEventListener("error", onError);

    timeout = window.setTimeout(() => finish("timeout"), Math.max(1000, Number(timeoutMs) || DEFAULT_METADATA_TIMEOUT_MS));

    // Metadata may already be available from the browser cache.
    onReady();
  });
}

function uniqueTracks(tracks = [], limit = Infinity) {
  const seen = new Set();
  const result = [];
  const max = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : Infinity;
  if (max === 0) return result;

  for (const track of tracks) {
    const path = String(track?.path || "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    result.push(track);
    if (result.length >= max) break;
  }

  return result;
}

function getCurrentTrack(cassette, trackId = null) {
  if (!cassette) return null;
  if (trackId) return cassette.tracks?.find((track) => track.id === trackId) ?? null;
  return cassette.tracks?.[0] ?? null;
}

function getCurrentAndNextTracks(cassette, trackId = null) {
  const tracks = Array.isArray(cassette?.tracks) ? cassette.tracks.filter((track) => track?.path) : [];
  if (!tracks.length) return [];

  const foundIndex = trackId ? tracks.findIndex((track) => track.id === trackId) : 0;
  if (foundIndex < 0) return [];
  const currentIndex = foundIndex;
  const current = tracks[currentIndex] ?? null;
  const next = tracks.length > 1 ? tracks[(currentIndex + 1) % tracks.length] : null;
  return [current, next].filter(Boolean);
}
