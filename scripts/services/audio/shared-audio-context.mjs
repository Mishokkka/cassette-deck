let sharedContext = null;

export function getSharedAudioContext() {
  const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!Context) return null;
  try {
    if (!sharedContext || sharedContext.state === "closed") sharedContext = new Context();
    return sharedContext;
  } catch {
    return null;
  }
}

export function getSharedAudioContextState() {
  return sharedContext?.state ?? "unavailable";
}

export function resumeSharedAudioContextSync() {
  const context = getSharedAudioContext();
  try {
    return Promise.resolve(context && context.state !== "running" ? context.resume() : undefined);
  } catch (error) {
    return Promise.reject(error);
  }
}

export async function ensureRunningAudioContext() {
  await resumeSharedAudioContextSync();
  return sharedContext?.state === "running" ? sharedContext : null;
}

export async function closeSharedAudioContext() {
  const context = sharedContext;
  sharedContext = null;
  if (!context || context.state === "closed") return;
  try { await context.close(); } catch {}
}
