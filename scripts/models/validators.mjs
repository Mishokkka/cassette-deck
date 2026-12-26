const SAFE_AUDIO_EXTENSIONS = new Set(["ogg", "oga", "mp3", "wav", "flac", "webm", "m4a", "aac"]);

function inspectLocalPath(path) {
  if (typeof path !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(path)) return null;
  const raw = path.split(/[?#]/, 1)[0].trim();
  if (!raw) return null;
  let decoded;
  try {
    decoded = raw.replace(/(?:%[0-9a-fA-F]{2})+/g, decodeURIComponent).replace(/\\/g, "/");
  } catch {
    return null;
  }
  if (/[\x00-\x1f\x7f]/.test(decoded)) return null;
  const leading = decoded.trimStart();
  if (leading.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(leading.replace(/^\/+/, "").trimStart())) return null;
  const segments = decoded.split("/").filter(Boolean);
  if (!segments.length || segments.some(segment => segment === "." || segment === ".." || /^[a-z]:$/i.test(segment))) return null;
  const canonical = raw.replace(/\\/g, "/").split("/").filter(Boolean).join("/");
  return { canonical, audio: SAFE_AUDIO_EXTENSIONS.has(/\.([^./]+)$/.exec(decoded)?.[1].toLowerCase()) };
}

function isSafeRemoteAudioUrl(path) {
  if (typeof path !== "string" || /[\x00-\x1f\x7f]/.test(path)) return false;
  try {
    const url = new URL(path.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const ext = /\.([^./]+)$/.exec(decodeURIComponent(url.pathname))?.[1]?.toLowerCase();
    return SAFE_AUDIO_EXTENSIONS.has(ext);
  } catch {
    return false;
  }
}

export function canonicalizeLocalPath(path) {
  return inspectLocalPath(path)?.canonical ?? null;
}

export function isSafeAudioPath(path, { allowRemote = false } = {}) {
  if (typeof path === "string" && /^https?:\/\//i.test(path.trim())) {
    return Boolean(allowRemote) && isSafeRemoteAudioUrl(path);
  }
  return inspectLocalPath(path)?.audio ?? false;
}

export function normalizeAudioPath(path) {
  const inspected = inspectLocalPath(path);
  return inspected?.audio ? inspected.canonical : "";
}
