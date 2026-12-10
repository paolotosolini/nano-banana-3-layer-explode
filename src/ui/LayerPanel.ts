/** One row of the layer list. */
export interface PanelLayer {
  id: string;
  name: string;
  thumbUrl: string;
  depth: number;
  visible: boolean;
}

const EYE = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.9 10.9 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a10.6 10.6 0 0 0 5.4-1.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>`;

/**
 * The side panel: spread slider, layer list (nearest first, like an image
 * editor) with per-layer depth, show/hide and drag to reorder, plus reset and
 * export. It only reports changes; main.ts owns the state.
 */
export class LayerPanel {
  onSpread?: (spread: number) => void;
  onDepth?: (id: string, depth: number) => void;
  onVisible?: (id: string, visible: boolean) => void;
  /** New order, farthest first. */
  onReorder?: (idsFarToNear: string[]) => void;
  onReset?: () => void;
  onExport?: () => void;
  /** Row hovered or focused (null when it leaves). */
  onHighlight?: (id: string | null) => void;

  private list: HTMLOListElement;
  private spread: HTMLInputElement;
  private spreadValue: HTMLOutputElement;
  private dragging: HTMLLIElement | null = null;

  constructor(root: HTMLElement) {
    this.list = root.querySelector("#layer-list")!;
    this.spread = root.querySelector("#spread")!;
    this.spreadValue = root.querySelector("#spread-value")!;

    this.spread.addEventListener("input", () => {
      const v = Number(this.spread.value);
      this.showSpread(v);
      this.onSpread?.(v);
    });
    // Double-click resets the spread to 1×.
    this.spread.addEventListener("dblclick", () => {
      this.setSpread(1);
      this.onSpread?.(1);
    });
    root.querySelector("#reset-depths")!.addEventListener("click", () => this.onReset?.());
    root.querySelector("#export-zip")!.addEventListener("click", () => this.onExport?.());
    this.setupDrag();
  }

  setSpread(v: number) {
    this.spread.value = String(v);
    this.showSpread(v);
  }

  setExporting(busy: boolean) {
    const btn = this.list.parentElement!.querySelector<HTMLButtonElement>("#export-zip")!;
    btn.disabled = busy;
    btn.textContent = busy ? "Preparing ZIP…" : "Download layers (ZIP)";
  }

  /** layers: farthest first. */
  render(layers: PanelLayer[], aspect: number) {
    this.list.replaceChildren(...[...layers].reverse().map((l) => this.row(l, aspect)));
  }

  private showSpread(v: number) {
    this.spreadValue.textContent = `${v.toFixed(2)}×`;
  }

  private row(layer: PanelLayer, aspect: number): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "layer";
    li.dataset.id = layer.id;
    li.classList.toggle("is-hidden", !layer.visible);

    const handle = document.createElement("span");
    handle.className = "drag-handle";
    handle.title = "Drag to reorder";
    handle.setAttribute("aria-hidden", "true");
    handle.textContent = "⠿";
    // Only the handle starts a drag, so the slider stays usable.
    handle.addEventListener("pointerdown", () => (li.draggable = true));
    handle.addEventListener("pointerup", () => (li.draggable = false));

    const thumb = document.createElement("img");
    thumb.src = layer.thumbUrl;
    thumb.alt = "";
    thumb.draggable = false;
    thumb.style.aspectRatio = String(aspect);

    const body = document.createElement("div");
    body.className = "layer-body";
    const name = document.createElement("span");
    name.className = "layer-name";
    name.textContent = layer.name;
    name.title = layer.name;
    const depth = document.createElement("input");
    depth.type = "range";
    depth.min = "0";
    depth.max = "1";
    depth.step = "0.001";
    depth.value = String(layer.depth);
    depth.className = "depth";
    depth.setAttribute("aria-label", `Depth of ${layer.name}`);
    depth.title = "Depth: left = farther, right = closer";
    depth.addEventListener("input", () => this.onDepth?.(layer.id, Number(depth.value)));
    body.append(name, depth);

    const eye = document.createElement("button");
    eye.type = "button";
    eye.className = "icon-btn eye";
    const paintEye = (visible: boolean) => {
      eye.innerHTML = visible ? EYE : EYE_OFF;
      eye.setAttribute("aria-pressed", String(!visible));
      eye.setAttribute("aria-label", `${visible ? "Hide" : "Show"} ${layer.name}`);
      li.classList.toggle("is-hidden", !visible);
    };
    paintEye(layer.visible);
    eye.addEventListener("click", () => {
      layer.visible = !layer.visible;
      paintEye(layer.visible);
      this.onVisible?.(layer.id, layer.visible);
    });

    li.append(handle, thumb, body, eye);
    li.addEventListener("pointerenter", () => this.onHighlight?.(layer.id));
    li.addEventListener("pointerleave", () => this.onHighlight?.(null));
    li.addEventListener("focusin", () => this.onHighlight?.(layer.id));
    li.addEventListener("focusout", () => this.onHighlight?.(null));
    return li;
  }

  private setupDrag() {
    this.list.addEventListener("dragstart", (e) => {
      const li = (e.target as HTMLElement).closest<HTMLLIElement>("li.layer");
      if (!li || !li.draggable) return;
      this.dragging = li;
      li.classList.add("dragging");
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("application/x-layer", li.dataset.id!);
    });
    this.list.addEventListener("dragover", (e) => {
      if (!this.dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const over = (e.target as HTMLElement).closest<HTMLLIElement>("li.layer");
      if (!over || over === this.dragging) return;
      const r = over.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      over.parentElement!.insertBefore(this.dragging, after ? over.nextSibling : over);
    });
    this.list.addEventListener("drop", (e) => {
      if (!this.dragging) return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.list.addEventListener("dragend", () => {
      const li = this.dragging;
      if (!li) return;
      this.dragging = null;
      li.draggable = false;
      li.classList.remove("dragging");
      // The list shows nearest first; report farthest first.
      const ids = [...this.list.querySelectorAll<HTMLLIElement>("li.layer")].map((el) => el.dataset.id!).reverse();
      this.onReorder?.(ids);
    });
  }
}
