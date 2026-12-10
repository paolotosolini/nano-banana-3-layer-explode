import type { LayerSet } from "../shared/layers";

export interface EditableLayer {
  id: string;
  name: string;
  thumbUrl: string;
  imageUrl: string;
  depth: number;
  visible: boolean;
}

/** What the user has changed for one image; saved in localStorage by hash. */
export interface EditState {
  spread: number;
  /** Farthest first. */
  layers: EditableLayer[];
}

const key = (hash: string) => `layer-explode:${hash}`;

export function defaultState(set: LayerSet): EditState {
  const sorted = [...set.layers].sort((a, b) => a.order - b.order);
  const n = sorted.length;
  return {
    spread: 1,
    layers: sorted.map((l, i) => ({
      id: l.id,
      name: l.name,
      thumbUrl: l.thumbUrl,
      imageUrl: l.imageUrl,
      depth: n > 1 ? i / (n - 1) : 0,
      visible: true,
    })),
  };
}

/** Saved edits merged onto the defaults (ignores layers that no longer exist). */
export function loadState(set: LayerSet): EditState {
  const base = defaultState(set);
  try {
    const raw = localStorage.getItem(key(set.hash));
    if (!raw) return base;
    const saved = JSON.parse(raw) as { spread?: number; layers?: { id: string; depth: number; visible: boolean }[] };
    const byId = new Map(base.layers.map((l) => [l.id, l]));
    const ordered = (saved.layers ?? []).flatMap((s) => {
      const l = byId.get(s.id);
      if (!l) return [];
      byId.delete(s.id);
      return [{ ...l, depth: clamp01(s.depth), visible: s.visible !== false }];
    });
    return {
      spread: typeof saved.spread === "number" ? saved.spread : 1,
      layers: [...ordered, ...byId.values()],
    };
  } catch {
    return base;
  }
}

export function saveState(hash: string, s: EditState) {
  try {
    localStorage.setItem(
      key(hash),
      JSON.stringify({ spread: s.spread, layers: s.layers.map(({ id, depth, visible }) => ({ id, depth, visible })) }),
    );
  } catch {
    /* storage full or disabled: edits just won't persist */
  }
}

/**
 * Apply a new order (farthest first). The existing depth values are kept as a
 * sorted set and handed out in the new order, so custom spacing survives.
 */
export function reorder(s: EditState, idsFarToNear: string[]): EditState {
  const byId = new Map(s.layers.map((l) => [l.id, l]));
  const depths = s.layers.map((l) => l.depth).sort((a, b) => a - b);
  const layers = idsFarToNear.flatMap((id, i) => {
    const l = byId.get(id);
    return l ? [{ ...l, depth: depths[i] }] : [];
  });
  return { ...s, layers };
}

const clamp01 = (v: unknown) => (typeof v === "number" && isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
