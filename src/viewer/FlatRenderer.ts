import * as THREE from "three";
import type { Line2 } from "three/examples/jsm/lines/Line2.js";
import type { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { LayerInfo, LayerSet } from "../../shared/layers";
import type { LayerRenderer } from "./LayerRenderer";
import { frameOutline, roundedPlane } from "./outline";
import { disposeTexture, loadLayerTextures } from "./textures";

/** World units: the image is 2 units tall. */
const HEIGHT = 2;
/**
 * Front-view stack depth as a fraction of the camera distance. Constant
 * relative to the distance, so the parallax looks the same at any window size.
 */
const FRONT_DEPTH_RATIO = 0.15;
/**
 * In the front view each plane is drawn this much bigger, with its edge pixels
 * stretched (clamp-to-edge), so a layer cut by the frame (a person at the
 * bottom edge) never shows a gap when the parallax moves it. The Viewer clips
 * to the frame, so the stretched margin is only seen where a layer moved.
 */
const FRONT_OVERSCAN = 0.12;
/** Overscan and clipping fade out over this first part of the explode animation. */
const FRONT_CLIP_UNTIL = 0.15;
/** Gap between layers in the exploded view, at spread = 1. */
const EXPLODE_GAP = 0.75;
const CORNER = 0.025;

interface LayerNode {
  info: LayerInfo;
  group: THREE.Group;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  outline: Line2;
  texture: THREE.Texture;
  /** 0..1 along the stack. */
  depth: number;
}

/** Phase 1 renderer: each layer is a textured plane, stacked along +Z (background at z = 0). */
export class FlatRenderer implements LayerRenderer {
  readonly object = new THREE.Group();
  readonly frontClip = FRONT_CLIP_UNTIL;
  private nodes: LayerNode[] = [];
  private width = HEIGHT;
  private t = 1;
  private spread = 1;
  private frontDistance = 6;
  private highlight: string | null = null;

  constructor(
    private maxAnisotropy = 8,
    /** Upload a texture to the GPU now, so the first frame doesn't stall. */
    private upload: (tex: THREE.Texture) => void = () => {},
  ) {}

  async load(set: LayerSet, onProgress?: (loaded: number, total: number) => void) {
    this.clear();
    this.width = (HEIGHT * set.width) / set.height;
    const radius = CORNER * HEIGHT;
    const geometry = roundedPlane(this.width, HEIGHT, radius);
    const layers = [...set.layers].sort((a, b) => a.order - b.order);

    const textures = await loadLayerTextures(layers, this.maxAnisotropy, this.upload, onProgress);

    layers.forEach((info, i) => {
      const isBackground = i === 0;
      const material = new THREE.MeshBasicMaterial({
        map: textures[i],
        transparent: !isBackground,
        premultipliedAlpha: true,
        alphaTest: isBackground ? 0 : 0.02,
        depthWrite: isBackground,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geometry, material);
      const outline = frameOutline(this.width, HEIGHT, radius, isBackground);
      outline.position.z = 0.002; // just in front of its own plane, so it sorts after it
      const group = new THREE.Group();
      group.name = info.name;
      group.add(mesh, outline);
      this.object.add(group);
      const depth = layers.length > 1 ? i / (layers.length - 1) : 0;
      this.nodes.push({ info, group, mesh, outline, texture: textures[i], depth });
    });
    this.layout();
  }

  setExplode(t: number) {
    this.t = t;
    this.layout();
  }

  setSpread(spread: number) {
    this.spread = spread;
    this.layout();
  }

  setLayerDepth(id: string, depth: number) {
    const node = this.nodes.find((n) => n.info.id === id);
    if (!node) return;
    node.depth = THREE.MathUtils.clamp(depth, 0, 1);
    this.layout();
  }

  setHighlight(id: string | null) {
    this.highlight = id;
    this.layout();
  }

  setLayerVisible(id: string, visible: boolean) {
    const node = this.nodes.find((n) => n.info.id === id);
    if (node) node.group.visible = visible;
  }

  setFrontDistance(d: number) {
    this.frontDistance = d;
    this.layout();
  }

  setResolution(width: number, height: number) {
    for (const n of this.nodes) (n.outline.material as LineMaterial).resolution.set(width, height);
  }

  bounds() {
    return { width: this.width, height: HEIGHT, explodedDepth: this.slots() * EXPLODE_GAP * this.spread };
  }

  /** The stack is (n - 1) gaps deep; depth 0..1 maps onto it. */
  private slots() {
    return Math.max(1, this.nodes.length - 1);
  }

  /**
   * Front view: the stack is FRONT_DEPTH_RATIO * D deep and each layer is
   * scaled by (D - z) / D, so from the front camera every layer projects
   * exactly onto the original frame. Exploded: layers spread out at full size.
   * Both blend with t.
   */
  private layout() {
    const t = this.t;
    const D = this.frontDistance;
    const slots = this.slots();
    for (const n of this.nodes) {
      const zFront = n.depth * D * FRONT_DEPTH_RATIO;
      const zExploded = n.depth * slots * EXPLODE_GAP * this.spread;
      const sFront = (D - zFront) / D;
      n.group.position.z = THREE.MathUtils.lerp(zFront, zExploded, t);
      n.group.scale.setScalar(THREE.MathUtils.lerp(sFront, 1, t));
      // Bigger plane, same image size: UVs widen around the center and clamp at the edges.
      const m = 1 + FRONT_OVERSCAN * Math.max(0, 1 - t / FRONT_CLIP_UNTIL);
      n.mesh.scale.set(m, m, 1);
      n.texture.repeat.set(m, m);
      n.texture.offset.set((1 - m) / 2, (1 - m) / 2);
      const lineMat = n.outline.material as LineMaterial;
      const lit = this.highlight === n.info.id;
      const dimmed = this.highlight !== null && !lit;
      lineMat.opacity = (lit ? 1 : dimmed ? 0.25 : 0.85) * t;
      lineMat.linewidth = lit ? 2.6 : 1.4;
      n.outline.visible = t > 0.01;
    }
  }

  private clear() {
    for (const n of this.nodes) {
      disposeTexture(n.texture);
      n.mesh.material.dispose();
      n.outline.geometry.dispose();
      (n.outline.material as LineMaterial).dispose();
      this.object.remove(n.group);
    }
    this.nodes[0]?.mesh.geometry.dispose();
    this.nodes = [];
  }

  dispose() {
    this.clear();
  }
}
