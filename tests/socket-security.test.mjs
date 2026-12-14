import test from "node:test";
import assert from "node:assert/strict";

function mergeObject(base, source, { inplace = true } = {}) {
  const target = inplace ? base : structuredClone(base);
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      target[key] = mergeObject(target[key] && typeof target[key] === "object" ? target[key] : {}, value, { inplace: false });
    } else {
      target[key] = structuredClone(value);
    }
  }
  return target;
}

test("socket RPCs use only socketlib identity and target the elected GM", async () => {
  globalThis.window = globalThis;
  globalThis.Hooks = { callAll: () => {} };
  globalThis.ui = { notifications: { warn: () => {}, error: () => {}, info: () => {} } };
  let randomCounter = 0;
  globalThis.foundry = {
    utils: {
      deepClone: structuredClone,
      mergeObject,
      randomID: () => `rid-${++randomCounter}`,
      getRoute: (value) => value
    }
  };

  const gm = { id: "gm", name: "GM", isGM: true, active: true, role: 4 };
  const player = { id: "player", name: "Player", isGM: false, active: true, role: 1 };
  const attacker = { id: "attacker", name: "Attacker", isGM: false, active: true, role: 1 };
  const users = [gm, player, attacker];
  const handlers = new Map();
  const deliveries = [];
  const channel = {
    register: (name, fn) => handlers.set(name, fn),
    executeAsUser: async (name, userId, payload) => {
      deliveries.push({ name, userId, payload });
      return { ok: true };
    },
    executeForOthers: async () => ({ ok: true })
  };

  globalThis.game = {
    user: gm,
    users: { contents: users, get: (id) => users.find((user) => user.id === id) ?? null },
    modules: { get: (id) => id === "socketlib" ? { active: true } : { active: false } },
    settings: { get: () => ({}) }
  };
  globalThis.socketlib = { registerModule: () => channel };

  const { CassetteSocket } = await import(`../scripts/core/socket.mjs?security=${Date.now()}`);
  assert.equal(CassetteSocket.init(), true);

  assert.equal(handlers.has("gmIssueSession"), false);
  assert.equal(handlers.has("clientReceiveSession"), false);
  const context = { socketdata: { userId: attacker.id } };
  assert.equal((await handlers.get("gmPing").call(context, { requesterId: gm.id })).requesterId, attacker.id);
  assert.equal((await handlers.get("gmPing")({ requesterId: gm.id })).code, "PERMISSION_DENIED");
  assert.equal((await handlers.get("gmWriteLibrary").call(context, { requesterId: gm.id })).code, "GM_ONLY");
  for (const handler of ["clientApplyTransport", "clientApplySyncPulse"]) {
    assert.equal((await handlers.get(handler).call(context, { authorityUserId: gm.id })).ok, false);
  }
  game.user = player;
  await CassetteSocket.pingGM();
  assert.deepEqual(deliveries, [{ name: "gmPing", userId: gm.id, payload: {} }]);
});
