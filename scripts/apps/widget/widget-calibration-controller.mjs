import { capturePointer } from "./widget-pointer.mjs";
import { areaStyle, roundedArea } from "./widget-layout.mjs";

export class WidgetCalibrationController {
  #getElement;
  #canEdit;
  #getCanvas;
  #saveArea;
  #canStart;
  #state = null;

  #bound = [];
  #release = null;
  #onInteractionEnd;
  #ending = false;

  get active() { return Boolean(this.#state || this.#ending); }

  constructor({ getElement, onInteractionEnd, canEdit, getCanvas, saveArea, canStart } = {}) {
    this.#getElement = getElement;
    this.#onInteractionEnd = onInteractionEnd;
    this.#canEdit = canEdit;
    this.#getCanvas = getCanvas;
    this.#saveArea = saveArea;
    this.#canStart = canStart;
  }

  attach() {
    this.detach();
    if (!this.#canEdit?.()) return;
    const root = this.#getElement?.();
    this.#bound = Array.from(root?.querySelectorAll?.("[data-cd-cal-zone]") ?? []);
    for (const element of this.#bound) {
      element.addEventListener("pointerdown", this.#onStart);
    }
  }

  detach() {
    for (const element of this.#bound) {
      element.removeEventListener("pointerdown", this.#onStart);
    }
    this.#bound = [];
    if (!this.#state) return;
    this.#release?.();
    this.#release = null;
    this.#state.zone.classList.remove("is-editing");
    this.#state.zone.style.cssText = this.#state.initialCssText;
    this.#state = null;
  }

  #onStart = (event) => {
    if (this.active || event.button !== 0 || this.#canStart?.() === false) return;
    const zone = event.currentTarget;
    const shell = this.#getElement?.()?.querySelector?.(".cd-player-shell");
    const canvas = this.#getCanvas?.();
    if (!zone || !shell || !canvas?.width || !canvas?.height) return;

    event.preventDefault();
    event.stopPropagation();

    const shellRect = shell.getBoundingClientRect();
    const zoneRect = zone.getBoundingClientRect();
    const scaleX = canvas.width / shellRect.width;
    const scaleY = canvas.height / shellRect.height;
    const startArea = {
      x: (zoneRect.left - shellRect.left) * scaleX,
      y: (zoneRect.top - shellRect.top) * scaleY,
      w: zoneRect.width * scaleX,
      h: zoneRect.height * scaleY
    };

    this.#state = {
      pointerId: event.pointerId,
      zone,
      id: zone.dataset.cdCalZone,
      mode: event.target?.closest?.("[data-cd-cal-resize]") ? "resize" : "move",
      startX: event.clientX,
      startY: event.clientY,
      shellRect,
      canvas,
      startArea,
      initialCssText: zone.style.cssText
    };

    zone.classList.add("is-editing");
    this.#release = capturePointer(event, this.#onMove, this.#onEnd);
  };

  #onMove = (event) => {
    const state = this.#state;
    if (!state || event.pointerId !== state.pointerId) return;
    event.preventDefault();

    const scaleX = state.canvas.width / state.shellRect.width;
    const scaleY = state.canvas.height / state.shellRect.height;
    const dx = (event.clientX - state.startX) * scaleX;
    const dy = (event.clientY - state.startY) * scaleY;
    const area = { ...state.startArea };

    if (state.mode === "resize") {
      area.w = Math.max(8, state.startArea.w + dx);
      area.h = Math.max(8, state.startArea.h + dy);
    } else {
      area.x = state.startArea.x + dx;
      area.y = state.startArea.y + dy;
    }

    area.x = Math.max(0, Math.min(state.canvas.width - area.w, area.x));
    area.y = Math.max(0, Math.min(state.canvas.height - area.h, area.y));
    area.w = Math.min(state.canvas.width - area.x, area.w);
    area.h = Math.min(state.canvas.height - area.y, area.h);
    state.zone.style.cssText = `${areaStyle(area, state.canvas)} ${state.zone.dataset.baseStyle ?? ""}`;
  };

  #onEnd = async (event) => {
    const state = this.#state;
    if (!state) return;
    const cancelled = event?.type !== "pointerup";
    this.#release = null;
    this.#state = null;
    this.#ending = true;
    try {
      state.zone.classList.remove("is-editing");
      if (cancelled) {
        state.zone.style.cssText = state.initialCssText;
        return;
      }

      const shell = this.#getElement?.()?.querySelector?.(".cd-player-shell");
      if (shell && state.id) {
        const shellRect = shell.getBoundingClientRect();
        const zoneRect = state.zone.getBoundingClientRect();
        const area = roundedArea({
          x: ((zoneRect.left - shellRect.left) / shellRect.width) * state.canvas.width,
          y: ((zoneRect.top - shellRect.top) / shellRect.height) * state.canvas.height,
          w: (zoneRect.width / shellRect.width) * state.canvas.width,
          h: (zoneRect.height / shellRect.height) * state.canvas.height
        });
        await this.#saveArea?.(state.id, area);
      }
    } finally {
      this.#ending = false;
      this.#onInteractionEnd?.();
    }
  };
}
