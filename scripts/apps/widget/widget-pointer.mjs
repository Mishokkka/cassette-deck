export function capturePointer({ currentTarget, pointerId }, move, end) {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", finish);
    document.removeEventListener("pointercancel", finish);
    currentTarget?.removeEventListener?.("lostpointercapture", finish);
    window.removeEventListener?.("blur", finish);
    try { currentTarget?.releasePointerCapture?.(pointerId); } catch {}
  };
  const finish = (event) => {
    if (event?.type !== "blur" && event?.pointerId !== pointerId) return;
    release();
    return end?.(event);
  };
  document.addEventListener("pointermove", move, { passive: false });
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);
  currentTarget?.addEventListener?.("lostpointercapture", finish);
  window.addEventListener?.("blur", finish);
  try { currentTarget?.setPointerCapture?.(pointerId); } catch {}
  return release;
}
