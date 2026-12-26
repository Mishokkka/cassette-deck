import { AudioEngine } from "./audio-engine.mjs";
import { getSharedNow, normalizeDuration, normalizeTimestamp } from "../core/utils.mjs";
import { compareCommandOrder, expectedEndAt as computeEnd, normalizePlaybackRate, normalizeTrackPath } from "../models/deck-state.mjs";
import { PreloadService } from "./preload-service.mjs";
import { MODULE_ID, SETTINGS } from "../core/constants.mjs";
import { logger } from "../core/logger.mjs";
import { AuthorityService } from "../core/authority.mjs";
import { CassetteSocket } from "../core/socket.mjs";
import { ensureAuthorityState, gmHandleNaturalEnd } from "./deck-service.mjs";
import { getDeckState } from "../core/settings.mjs";

export class SyncService {
  static #lastAuthorityUserId = null;
  static #claimGeneration = 0;
  static #authorityReady = false;
  static #endDeferrals = 0;
  static #lastObservedRuntimeTime = null;
  static #gmPulseTimer = null;
  static #endTimer = null;
  static #started = false;
  static #claimRetryTimer = null;
  static #claimRetryAttempt = 0;
  static #reclaimPending = false;
  static #lastPulseAt = null;
  static #lastRequestAt = null;
  static #lastPulseResult = null;
  static #scheduledEnd = null;
  static #initialSyncTimer = null;

  static start() {
    this.stop();
    this.#started = true;
    this.refreshAuthority({ reason: "start" });
    this.#requestInitialSync();
    logger.log("Sync service started.", this.getStatus());
  }

  static stop() {
    AudioEngine.cancelStateRecovery();
    this.#lastAuthorityUserId = null;
    this.#claimGeneration++;
    this.#authorityReady = false;
    this.#claimRetryAttempt = 0;
    this.#reclaimPending = false;
    this.#endDeferrals = 0;
    this.#lastObservedRuntimeTime = null;
    if (this.#gmPulseTimer) window.clearInterval(this.#gmPulseTimer);
    if (this.#endTimer) window.clearTimeout(this.#endTimer);
    if (this.#initialSyncTimer) window.clearTimeout(this.#initialSyncTimer);
    if (this.#claimRetryTimer) window.clearTimeout(this.#claimRetryTimer);
    this.#claimRetryTimer = null;
    this.#initialSyncTimer = null;
    this.#gmPulseTimer = null;
    this.#endTimer = null;
    this.#scheduledEnd = null;
    this.#started = false;
  }

  static async refreshAuthority({ reason = "user-activity" } = {}) {
    if (!this.#started) return;
    const id = AuthorityService.authorityUserId;
    if (id === this.#lastAuthorityUserId && (!AuthorityService.isLocalAuthority || !this.#authorityReady
      || getDeckState().authorityUserId === id)) return;
    this.#lastAuthorityUserId = id;
    const generation = ++this.#claimGeneration;
    this.#authorityReady = false;
    if (this.#claimRetryTimer !== null) {
      window.clearTimeout(this.#claimRetryTimer);
      this.#claimRetryTimer = null;
    }
    this.restartPulseTimer();
    this.#scheduleNaturalEnd({});
    if (reason === "authority-reclaim") this.#reclaimPending = true;
    else if (reason !== "claim-retry") this.#reclaimPending = false;
    if (!AuthorityService.isLocalAuthority) {
      this.#claimRetryAttempt = 0;
      this.#reclaimPending = false;
      return;
    }
    const preserveLocal = this.#reclaimPending;
    try {
      const result = await ensureAuthorityState({ reason, preserveLocal });
      if (!this.#started || generation !== this.#claimGeneration || !AuthorityService.isLocalAuthority) return;
      this.#authorityReady = true;
      this.#claimRetryAttempt = 0;
      this.#reclaimPending = false;
      this.#scheduleNaturalEndWithCache(getDeckState());
      this.#startGmPulse();
      if (result?.command && compareCommandOrder(result.command, getDeckState()) >= 0) {
        await CassetteSocket.broadcastTransportCommand(result.command);
      }
    } catch (error) {
      if (generation === this.#claimGeneration) {
        this.#lastAuthorityUserId = null;
        if (this.#started && AuthorityService.isLocalAuthority) {
          const delay = Math.min(15_000, 1500 * (2 ** this.#claimRetryAttempt));
          this.#claimRetryAttempt = Math.min(4, this.#claimRetryAttempt + 1);
          this.#claimRetryTimer = window.setTimeout(() => {
            this.#claimRetryTimer = null;
            if (!this.#started || generation !== this.#claimGeneration || !AuthorityService.isLocalAuthority) return;
            void this.refreshAuthority({ reason: "claim-retry" });
          }, delay);
        }
      }
      logger.warn("Authority claim failed.", error);
    }
  }

  static restartPulseTimer() {
    if (this.#gmPulseTimer !== null) window.clearInterval(this.#gmPulseTimer);
    this.#gmPulseTimer = null;
    if (this.#started && this.#authorityReady && AuthorityService.isLocalAuthority) this.#startGmPulse();
  }

  static handleDeckStateChanged(deckState = {}) {
    if (!AuthorityService.isLocalAuthority) return;
    if (!this.#authorityReady) {
      if (this.#started && this.#claimRetryTimer !== null && deckState?.authorityUserId === AuthorityService.authorityUserId) {
        void this.refreshAuthority({ reason: "deck-state-recovery" });
      }
      return;
    }
    if (deckState?.authorityUserId && deckState.authorityUserId !== AuthorityService.authorityUserId) {
      void this.refreshAuthority({ reason: "authority-reclaim" });
      return;
    }
    this.#scheduleNaturalEndWithCache(deckState);
  }

  static handleTrackDurationKnown({ path, duration }) {
    duration = normalizeDuration(duration);
    if (!this.#authorityReady || !duration || !path || !AuthorityService.isLocalAuthority) return;
    const state = getDeckState();
    if (state.status !== "playing" || normalizeTrackPath(state.trackPath) !== normalizeTrackPath(path)) return;
    PreloadService.recordDuration(state.trackPath, duration);
    this.#scheduleNaturalEnd({ ...state, duration, expectedEndAt: computeEnd(state, duration) });
  }

  static #scheduleNaturalEndWithCache(deckState = {}) {
    if (deckState.status === "playing") {
      const cachedDuration = PreloadService.getCachedDuration(deckState.trackPath);
      if (cachedDuration) {
        this.#scheduleNaturalEnd({ ...deckState, duration: cachedDuration, expectedEndAt: computeEnd(deckState, cachedDuration) });
        return;
      }
    }
    this.#scheduleNaturalEnd(deckState);
  }

  static getStatus() {
    return {
      started: this.#started,
      active: this.#started,
      authority: AuthorityService.getStatus(),
      gmPulseActive: Boolean(this.#gmPulseTimer),
      endTimerActive: Boolean(this.#endTimer),
      scheduledEnd: this.#scheduledEnd,
      intervalSeconds: this.#getPulseIntervalSeconds(),
      lastPulseAt: this.#lastPulseAt,
      lastRequestAt: this.#lastRequestAt,
      lastPulseResult: this.#lastPulseResult
    };
  }

  static async requestSync({ reason = "manual", notify = false } = {}) {
    this.#lastRequestAt = getSharedNow();
    const result = await CassetteSocket.requestSync({ reason });
    if (notify) {
      if (result?.ok) ui.notifications?.info?.("Cassette Deck: синхронизация выполнена.");
      else ui.notifications?.warn?.(`Cassette Deck: синхронизация не выполнена (${result?.reason ?? "unknown"}).`);
    }
    return result;
  }

  static async broadcastPulse({ reason = "pulse" } = {}) {
    if (!AuthorityService.isLocalAuthority) return null;
    this.#lastPulseAt = getSharedNow();
    this.#lastPulseResult = await CassetteSocket.broadcastCurrentSync({ reason });
    return this.#lastPulseResult;
  }

  static #requestInitialSync() {
    let enabled = true;
    try { enabled = game.settings.get(MODULE_ID, SETTINGS.autoSyncOnReady) !== false; } catch (_error) {}
    if (!enabled || this.#initialSyncTimer) return;
    this.#initialSyncTimer = window.setTimeout(() => {
      this.#initialSyncTimer = null;
      this.requestSync({ reason: "ready" }).catch((error) => logger.warn("Initial sync request failed.", error));
    }, 1000);
  }

  static #startGmPulse() {
    const intervalSeconds = this.#getPulseIntervalSeconds();
    if (!intervalSeconds) return;
    this.#gmPulseTimer = window.setInterval(() => {
      this.broadcastPulse({ reason: "pulse" }).catch((error) => logger.warn("Sync pulse failed.", error));
    }, intervalSeconds * 1000);
  }

  static #scheduleNaturalEnd(deckState = {}) {
    if (deckState.status !== "playing" || normalizeTimestamp(deckState.expectedEndAt) === null) {
      if (this.#endTimer) window.clearTimeout(this.#endTimer);
      this.#endTimer = null;
      this.#scheduledEnd = null;
      return;
    }

    const expectedEndAt = Number(deckState.expectedEndAt);
    const playbackSeq = Number(deckState.playbackSeq ?? 0);
    const nextSchedule = {
      expectedEndAt,
      playbackSeq,
      authorityEpoch: Number(deckState.authorityEpoch ?? 0),
      cassetteId: deckState.cassetteId,
      trackId: deckState.trackId,
      path: deckState.trackPath ?? null
    };
    const current = this.#scheduledEnd;
    if (this.#endTimer
      && current
      && Math.round(Number(current.expectedEndAt)) === Math.round(expectedEndAt)
      && Number(current.playbackSeq) === playbackSeq
      && Number(current.authorityEpoch ?? 0) === nextSchedule.authorityEpoch
      && current.cassetteId === nextSchedule.cassetteId
      && current.trackId === nextSchedule.trackId
      && (current.path ?? null) === nextSchedule.path) return;

    if (this.#endTimer) window.clearTimeout(this.#endTimer);
    this.#endTimer = null;
    const delay = Math.max(0, expectedEndAt - getSharedNow() + 120);
    this.#scheduledEnd = nextSchedule;
    this.#endDeferrals = 0;
    this.#lastObservedRuntimeTime = null;
    const finish = async () => {
      if (this.#scheduledEnd !== nextSchedule || !this.#started || !AuthorityService.isLocalAuthority) return;
      this.#endTimer = null;
      const runtime = AudioEngine.getRuntimeState();
      const duration = normalizeDuration(runtime.duration) ?? normalizeDuration(deckState.duration);
      const remaining = duration !== null && Number.isFinite(runtime.currentTime) ? duration - runtime.currentTime : 0;
      if (runtime.playing && duration !== null && normalizeTrackPath(runtime.path) === normalizeTrackPath(deckState.trackPath)
        && remaining > 0 && remaining < 15 && this.#endDeferrals < 2
        && (!this.#endDeferrals || runtime.currentTime > this.#lastObservedRuntimeTime + 0.05)) {
        this.#endDeferrals++;
        this.#lastObservedRuntimeTime = runtime.currentTime;
        this.#endTimer = window.setTimeout(finish, remaining / normalizePlaybackRate(deckState.playbackRate) * 1000 + 300);
        return;
      }
      try {
        const result = await gmHandleNaturalEnd({
          authoritativeTimer: true,
          playbackSeq,
          authorityEpoch: deckState.authorityEpoch,
          cassetteId: deckState.cassetteId,
          trackId: deckState.trackId,
          path: deckState.trackPath,
          duration: deckState.duration,
          endedAt: getSharedNow()
        });
        if (result?.command && AuthorityService.isLocalAuthority) await CassetteSocket.broadcastTransportCommand(result.command);
      } catch (error) {
        logger.warn("Authoritative natural-end timer failed.", error);
      }
    };
    this.#endTimer = window.setTimeout(finish, Math.min(delay, 2_147_000_000));
  }

  static #getPulseIntervalSeconds() {
    try {
      const value = Number(game.settings.get(MODULE_ID, SETTINGS.syncPulseInterval) ?? 10);
      if (!Number.isFinite(value) || value <= 0) return 0;
      return Math.max(5, Math.min(60, value));
    } catch (_error) {
      return 10;
    }
  }
}
