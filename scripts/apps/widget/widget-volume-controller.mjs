import { capturePointer } from "./widget-pointer.mjs";
import { clampPercent, numberOrNull, volumeGainToPercent, volumePercentToGain } from "./widget-volume.mjs";

export class WidgetVolumeController {
  #getElement;
  #getDeckState;
  #transportVolume;
  #previewVolume;
  #isSilentResult;
  #dragState = null;
  #uiPercent = null;
  #commitSeq = 0;

  #bound = [];
  #release = null;
  #onInteractionEnd;
  #ending = false;
  #pendingDeckState = null;

  get active() { return Boolean(this.#dragState || this.#ending); }

  constructor({ getElement, onInteractionEnd, getDeckState, transportVolume, previewVolume, isSilentResult } = {}) {
    this.#getElement = getElement;
    this.#onInteractionEnd = onInteractionEnd;
    this.#getDeckState = getDeckState;
    this.#transportVolume = transportVolume;
    this.#previewVolume = previewVolume;
    this.#isSilentResult = isSilentResult;
  }

  get dragging() {
    return Boolean(this.#dragState);
  }

  getUiPercent(deckState = null) {
    if (Number.isFinite(this.#uiPercent)) return clampPercent(this.#uiPercent);
    this.#uiPercent = this.#percentFromDeckState(deckState ?? this.#getDeckState?.());
    return this.#uiPercent;
  }

  syncFromDeckState(deckState = null) {
    if (this.active) {
      const candidate = deckState ?? this.#getDeckState?.() ?? null;
      if (candidate) {
        const prevSeq = Number(this.#pendingDeckState?.seq ?? 0) || 0;
        const nextSeq = Number(candidate.seq ?? 0) || 0;
        if (!this.#pendingDeckState || nextSeq === 0 || nextSeq >= prevSeq) {
          this.#pendingDeckState = candidate;
        }
      }
      return this.getUiPercent(candidate);
    }
    this.#pendingDeckState = null;
    const percent = this.#percentFromDeckState(deckState ?? this.#getDeckState?.());
    this.#uiPercent = percent;
    this.updateThumb(percent);
    return percent;
  }

  updateThumb(value) {
    const element = this.#getElement?.();
    if (!element) return;
    const track = element.querySelector("[data-cd-volume-track]");
    if (!track) return;

    const fallback = this.getUiPercent(this.#getDeckState?.());
    const explicitValue = numberOrNull(value);
    const datasetValue = numberOrNull(track.dataset.volumeValue);
    const clamped = clampPercent(explicitValue ?? datasetValue ?? fallback, fallback);
    const top = 100 - clamped;

    this.#uiPercent = clamped;
    track.dataset.volumeValue = String(clamped);
    track.setAttribute("aria-valuenow", String(clamped));

    const thumb = track.querySelector("[data-cd-volume-thumb]");
    if (thumb) thumb.style.top = `${top}%`;
  }

  attach() {
    this.detach();
    const root = this.#getElement?.();
    this.#bound = Array.from(root?.querySelectorAll?.("[data-cd-volume-track]") ?? []);
    for (const element of this.#bound) {
      element.addEventListener("pointerdown", this.#onPointerDown);
      element.addEventListener("keydown", this.#onKeyDown);
    }
  }

  detach() {
    for (const element of this.#bound) {
      element.removeEventListener("pointerdown", this.#onPointerDown);
      element.removeEventListener("keydown", this.#onKeyDown);
    }
    this.#bound = [];
    this.#pendingDeckState = null;
    if (!this.#dragState) return;
    this.#release?.();
    this.#release = null;
    this.#dragState.track.classList.remove("is-dragging");
    this.#uiPercent = this.#dragState.startValue;
    this.#previewVolume?.(volumePercentToGain(this.#uiPercent));
    this.#dragState = null;
  }

  async #commit(value, { silent = false, previousValue = null } = {}) {
    const seq = ++this.#commitSeq;
    const rollbackValue = clampPercent(previousValue, this.getUiPercent(this.#getDeckState?.()));
    const clamped = clampPercent(value, rollbackValue);
    const gain = volumePercentToGain(clamped);

    this.updateThumb(clamped);
    this.#previewVolume?.(gain);

    const result = await this.#transportVolume?.(gain);
    if (seq !== this.#commitSeq) return result;
    if (result?.ok) return result;

    this.#uiPercent = rollbackValue;
    this.updateThumb(rollbackValue);
    this.#previewVolume?.(volumePercentToGain(rollbackValue));
    if (!silent && !this.#isSilentResult?.(result)) {
      ui.notifications.warn(`Cassette Deck: громкость нельзя изменить (${result?.reason ?? "unknown"}).`);
    }
    return result;
  }

  #onKeyDown = async (event) => {
    const track = event.currentTarget;
    if (!track || track.dataset.disabled === "true") return;
    const current = this.getUiPercent(this.#getDeckState?.());
    let next = null;
    if (["ArrowUp", "ArrowRight"].includes(event.key)) next = current + (event.shiftKey ? 10 : 5);
    else if (["ArrowDown", "ArrowLeft"].includes(event.key)) next = current - (event.shiftKey ? 10 : 5);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = 100;
    else return;
    event.preventDefault();
    await this.#commit(clampPercent(next), { previousValue: current });
  };

  #onPointerDown = (event) => {
    const track = event.currentTarget;
    if (!track || track.dataset.disabled === "true") return;
    if (this.active || event.button !== 0) return;

    event.preventDefault();
    event.stopPropagation();

    const startValue = this.getUiPercent(this.#getDeckState?.());
    const value = this.#valueFromPointer(event.clientY, track);
    this.#pendingDeckState = null;
    this.#dragState = { pointerId: event.pointerId, track, value, startValue };
    track.classList.add("is-dragging");
    this.updateThumb(value);
    this.#previewVolume?.(volumePercentToGain(value));

    this.#release = capturePointer(event, this.#onPointerMove, this.#onPointerUp);
  };

  #onPointerMove = (event) => {
    const state = this.#dragState;
    if (!state || event.pointerId !== state.pointerId) return;
    event.preventDefault();

    const value = this.#valueFromPointer(event.clientY, state.track);
    state.value = value;
    this.updateThumb(value);
    this.#previewVolume?.(volumePercentToGain(value));
  };

  #onPointerUp = async (event) => {
    const state = this.#dragState;
    if (!state) return;
    const cancelled = event?.type === "pointercancel";
    const startSeq = Number(this.#getDeckState?.()?.seq ?? 0) || 0;
    this.#release = null;
    this.#dragState = null;
    this.#ending = true;
    let commitResult = null;
    if (!cancelled) this.#pendingDeckState = null;
    try {
      state.track?.classList?.remove("is-dragging");
      if (cancelled) {
        if (!this.#pendingDeckState) {
          this.#uiPercent = state.startValue;
          this.updateThumb(state.startValue);
          this.#previewVolume?.(volumePercentToGain(state.startValue));
        }
        return;
      }
      commitResult = await this.#commit(state.value, { silent: false, previousValue: state.startValue });
    } finally {
      this.#ending = false;
      const pending = this.#pendingDeckState;
      this.#pendingDeckState = null;
      if (pending) {
        const pendingSeq = Number(pending.seq ?? 0) || 0;
        const committedSeq = Number(commitResult?.command?.seq ?? commitResult?.deckState?.seq ?? 0) || 0;
        const shouldApply = cancelled
          || (committedSeq > 0 && pendingSeq > 0 ? pendingSeq >= committedSeq
            : (pendingSeq > 0 && startSeq > 0 ? pendingSeq > startSeq : true));
        if (shouldApply) {
          const percent = this.syncFromDeckState(pending);
          if (cancelled) this.#previewVolume?.(volumePercentToGain(percent));
        }
      }
      this.#onInteractionEnd?.();
    }
  };

  #valueFromPointer(clientY, track) {
    const rect = track.getBoundingClientRect();
    if (!rect?.height) return this.getUiPercent(this.#getDeckState?.());
    const ratio = 1 - ((clientY - rect.top) / rect.height);
    return Math.round(Math.min(1, Math.max(0, ratio)) * 100);
  }

  #percentFromDeckState(deckState = null) {
    return volumeGainToPercent(deckState?.volume);
  }
}
