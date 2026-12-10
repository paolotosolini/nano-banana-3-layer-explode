import type * as THREE from "three";
import type { LayerSet } from "../../shared/layers";

/**
 * Draws one LayerSet. FlatRenderer (phase 1) uses textured planes; a
 * SphereRenderer (phase 2, equirectangular panoramas) will use nested shells.
 * The Viewer owns the camera and only talks to this interface.
 */
export interface LayerRenderer {
  readonly object: THREE.Object3D;
  load(set: LayerSet, onProgress?: (loaded: number, total: number) => void): Promise<void>;
  /** 0 = front view (the stack looks exactly like the original), 1 = fully exploded. */
  setExplode(t: number): void;
  /** Multiplier for how far apart layers are in the exploded view. */
  setSpread(spread: number): void;
  /**
   * Position of one layer in the stack: 0 = back of the stack, 1 = front.
   * Defaults to evenly spaced by order. Drawing order follows depth.
   */
  setLayerDepth(id: string, depth: number): void;
  setLayerVisible(id: string, visible: boolean): void;
  /** Emphasize one layer in the exploded view (null = none). */
  setHighlight(id: string | null): void;
  /**
   * While the explode amount is below this, the Viewer clips drawing to the
   * original frame (the front view's parallax may push layers past it).
   * 0 = never clip.
   */
  readonly frontClip: number;
  /** Distance from the front-view camera to the back layer (used to keep the stack's front view exact). */
  setFrontDistance(d: number): void;
  /** Viewport size in pixels, for screen-space line widths. */
  setResolution(width: number, height: number): void;
  /** World-space size of the frame and depth of the exploded stack, for camera framing. */
  bounds(): { width: number; height: number; explodedDepth: number };
  dispose(): void;
}
