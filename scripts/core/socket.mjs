import { HOOKS, MODULE_ID, SOCKETS } from "./constants.mjs";
import { logger } from "./logger.mjs";
import { formatErrorResult, codedError, getSharedNow } from "./utils.mjs";
import { AuthorityService } from "./authority.mjs";
import { getDeckState } from "./settings.mjs";
import { compareCommandOrder } from "../models/deck-state.mjs";
import { buildCommandFromDeckState, gmBuildSyncCommand, gmHandleTransportRequest, gmSelectCassette } from "../services/deck-service.mjs";
import { AudioEngine } from "../services/audio-engine.mjs";
import { writeLibraryAsAuthority } from "../services/library-service.mjs";

class CassetteSocketService {
  socket = null;
  ready = false;
  initialized = false;
  unavailableReason = "socket service is not ready";
  #registeredChannel = null;
  #seenCommandIds = new Set();
  #seenCommandOrder = [];
  #lastBroadcastAt = null;
  #lastAppliedCommand = null;
  #rejectedCount = 0;

  getStatus() {
    return {
      ready: Boolean(this.ready && this.socket),
      initialized: this.initialized,
      unavailableReason: this.unavailableReason,
      socketlibActive: Boolean(game.modules.get("socketlib")?.active),
      socketlibApiAvailable: Boolean(globalThis.socketlib?.registerModule),
      authority: AuthorityService.getStatus(getDeckState()),
      seenCommandCount: this.#seenCommandIds.size,
      rejectedCount: this.#rejectedCount,
      lastBroadcastAt: this.#lastBroadcastAt,
      lastAppliedCommand: this.#lastAppliedCommand ? foundry.utils.deepClone(this.#lastAppliedCommand) : null
    };
  }

  init({ quiet = false } = {}) {
    if (this.ready && this.socket) return true;
    const socketlibModule = game.modules.get("socketlib");
    const socketlibApi = globalThis.socketlib;
    if (!socketlibModule?.active || !socketlibApi?.registerModule) {
      this.ready = false;
      this.initialized = true;
      this.unavailableReason = !socketlibModule?.active ? "socketlib module is not active" : "socketlib API is not available yet";
      if (!quiet) logger.warn(this.unavailableReason);
      return false;
    }

    try {
      const channel = this.#registeredChannel ?? socketlibApi.registerModule(MODULE_ID);
      if (!channel?.register) throw new Error("socketlib did not return a valid module channel");
      if (!this.#registeredChannel) {
        // Do not bind these callbacks. socketlib deliberately supplies the real
        // sender as `this.socketdata.userId`; binding would discard that context.
        // This identity comes from Foundry/socketlib transport and works on normal
        // LAN HTTP sessions without WebCrypto or an HTTPS secure context.
        const service = this;
        for (const handler of [SOCKETS.gmPing, SOCKETS.gmSelectCassette, SOCKETS.gmTransportRequest, SOCKETS.gmSyncRequest, SOCKETS.gmWriteLibrary]) {
          channel.register(handler, function(payload) {
            return service.#dispatchAuthority(handler, payload, this?.socketdata?.userId);
          });
        }
        for (const handler of [SOCKETS.clientApplyTransport, SOCKETS.clientApplySyncPulse]) {
          channel.register(handler, async function(command) {
            try {
              const sender = game.users.get(this?.socketdata?.userId);
              if (!sender?.active || !sender.isGM || sender.id !== AuthorityService.authorityUserId || command?.authorityUserId !== sender.id) {
                return service.#reject("Transport sender is not the active authority.");
              }
              if (handler === SOCKETS.clientApplySyncPulse && (command.action !== "sync" || command.status !== "playing" || compareCommandOrder(command, getDeckState()) < 0)) {
                return service.#reject("Invalid or outdated sync pulse.");
              }
              return await service.#apply(command);
            } catch (error) {
              logger.error("Transport receiver failed.", error);
              return formatErrorResult(error);
            }
          });
        }
        this.#registeredChannel = channel;
      }
      this.socket = channel;
      this.ready = true;
      this.initialized = true;
      this.unavailableReason = null;
      return true;
    } catch (error) {
      this.ready = false;
      this.initialized = true;
      this.unavailableReason = error?.message ?? "socketlib registration failed";
      logger.error("socketlib channel registration failed.", error);
      return false;
    }
  }

  async ensureReady({ timeoutMs = 2000 } = {}) {
    if (this.ready && this.socket) return true;
    if (this.init({ quiet: true })) return true;
    const started = performance.now();
    while (performance.now() - started < timeoutMs) {
      await wait(100);
      if (this.init({ quiet: true })) return true;
    }
    return false;
  }

  async pingGM() {
    try {
      return await this.#callAuthority(SOCKETS.gmPing, {});
    } catch (error) {
      return formatErrorResult(error, "GM socket call failed", "SOCKET_ERROR");
    }
  }

  async selectCassette(cassetteId, trackId = null) {
    try {
      return await this.#callAuthority(SOCKETS.gmSelectCassette, { cassetteId, trackId });
    } catch (error) {
      return formatErrorResult(error, "GM cassette selection failed", "SOCKET_ERROR");
    }
  }

  async transport(action, options = {}) {
    try {
      return await this.#callAuthority(SOCKETS.gmTransportRequest, { ...options, action });
    } catch (error) {
      return formatErrorResult(error, "GM transport request failed", "SOCKET_ERROR");
    }
  }

  async writeLibrary(library, { expectedRevision = null } = {}) {
    const result = await this.#callAuthority(SOCKETS.gmWriteLibrary, { library, expectedRevision });
    if (result?.ok === false) throw codedError(result.reason, result.code, result.details ?? {});
    return result;
  }

  async requestSync({ reason = "manual" } = {}) {
    try {
      const authorityId = AuthorityService.authorityUserId;
      const result = await this.#callAuthority(SOCKETS.gmSyncRequest, { reason });
      if (!result?.ok || !result.command) return result;
      if (authorityId !== AuthorityService.authorityUserId) {
        return { ok: false, ignored: true, code: "AUTHORITY_CHANGED", reason: "active GM changed during sync" };
      }
      if (compareCommandOrder(result.command, getDeckState()) < 0) {
        return { ok: false, ignored: true, code: "STALE_SYNC", reason: "sync response is older than current deck state" };
      }
      const applyResult = await this.#apply(result.command);
      if (applyResult?.ok === false) {
        return {
          ...result,
          ok: false,
          code: applyResult.code ?? "APPLY_FAILED",
          reason: applyResult.reason ?? "local sync apply failed",
          applyResult
        };
      }
      return { ...result, applyResult };
    } catch (error) {
      return formatErrorResult(error, "GM sync request failed", "SOCKET_ERROR");
    }
  }

  async broadcastCurrentSync({ reason = "pulse" } = {}) {
    if (!AuthorityService.isLocalAuthority) return { ok: true, ignored: true, reason: "not authority" };
    try {
      const state = getDeckState();
      if (state.status !== "playing") return { ok: true, ignored: true, reason: "playback inactive" };
      if (!this.init({ quiet: true }) || !this.socket?.executeForOthers) {
        return { ok: false, code: "SOCKET_UNAVAILABLE", reason: this.unavailableReason };
      }
      const pulse = buildCommandFromDeckState(state, { now: getSharedNow(), syncReason: reason });
      await this.socket.executeForOthers(SOCKETS.clientApplySyncPulse, pulse);
      this.#lastBroadcastAt = pulse.issuedAt;
      return { ok: true, ephemeral: true };
    } catch (error) {
      logger.warn("Sync pulse failed.", error);
      return formatErrorResult(error);
    }
  }

  async broadcastTransportCommand(command = {}, { awaitLocal = true } = {}) {
    if (!AuthorityService.isLocalAuthority) throw codedError("Only the active authority may broadcast transport commands.", "AUTHORITY_MISMATCH");
    this.init({ quiet: true });
    this.#lastBroadcastAt = getSharedNow();
    const localPromise = this.#apply(command);
    if (this.ready && this.socket) {
      try {
        if (typeof this.socket.executeForOthers === "function") await this.socket.executeForOthers(SOCKETS.clientApplyTransport, command);
        else await this.socket.executeForEveryone(SOCKETS.clientApplyTransport, command);
      } catch (error) {
        logger.warn("Socket transport broadcast failed; world-state hook remains authoritative.", error);
      }
    }
    if (awaitLocal) await localPromise;
    else void localPromise.catch((error) => logger.warn("Local transport apply failed.", error));
    return { ok: true };
  }

  async #callAuthority(handler, payload) {
    const authorityUserId = AuthorityService.authorityUserId;
    if (!authorityUserId) throw codedError("No active GM is available.", "NO_ACTIVE_GM");

    // The authority GM remains able to control and persist the deck locally even
    // when socketlib is unavailable. Remote clients still require socketlib.
    if (AuthorityService.isLocalAuthority) {
      return this.#dispatchAuthority(handler, payload, game.user.id);
    }

    await this.ensureReady();
    if (!this.ready || !this.socket) throw codedError(this.unavailableReason ?? "socket service is not ready", "SOCKET_UNAVAILABLE");
    return this.socket.executeAsUser(handler, authorityUserId, payload);
  }

  async #dispatchAuthority(handler, payload = {}, requesterId) {
    try {
      AuthorityService.assertLocalAuthority();
      const requester = game.users.get(requesterId);
      if (!requester?.active) throw codedError("Missing or inactive sender.", "PERMISSION_DENIED");
      if (handler === SOCKETS.gmPing) return { ok: true, requesterId, authorityUserId: game.user.id, timestamp: getSharedNow() };
      if (handler === SOCKETS.gmSyncRequest) return gmBuildSyncCommand({ requesterId, reason: payload.reason });
      if (handler === SOCKETS.gmWriteLibrary) {
        if (!requester.isGM) throw codedError("Only a GM can edit the cassette library.", "GM_ONLY");
        return await writeLibraryAsAuthority(payload.library, { expectedRevision: payload.expectedRevision ?? null });
      }
      const result = handler === SOCKETS.gmSelectCassette
        ? await gmSelectCassette({ requesterId, cassetteId: payload.cassetteId, trackId: payload.trackId })
        : await gmHandleTransportRequest({ ...payload, requesterId });
      if (result?.command) await this.broadcastTransportCommand(result.command, { awaitLocal: requesterId === game.user.id });
      return result;
    } catch (error) {
      return formatErrorResult(error);
    }
  }

  async #apply(command) {
    if (!command?.commandId || this.#seenCommandIds.has(command.commandId)) return { ok: true, ignored: true };
    this.#rememberCommand(command.commandId);
    Hooks.callAll(HOOKS.transportCommandReceived, foundry.utils.deepClone(command));
    const result = await AudioEngine.applyTransportCommand(command);
    if (result?.ok && !result.ignored) this.#lastAppliedCommand = command;
    return result;
  }

  #reject(reason) {
    this.#rejectedCount += 1;
    logger.warn(reason);
    return { ok: false, ignored: true, reason };
  }

  #rememberCommand(commandId) {
    this.#seenCommandIds.add(commandId);
    this.#seenCommandOrder.push(commandId);
    while (this.#seenCommandOrder.length > 250) {
      const oldest = this.#seenCommandOrder.shift();
      this.#seenCommandIds.delete(oldest);
    }
  }

}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export const CassetteSocket = new CassetteSocketService();
