import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { LayerInfo, LayerSet } from "../../shared/layers";
import type { LayerRenderer } from "./LayerRenderer";
import { disposeTexture, loadLayerTextures } from "./textures";

/** Radius of the background shell. */
export const PANO_RADIUS = 10;
/**
 * Front (inside) view: the nearest layer's shell is this fraction of the
 * background radius. From the exact center every shell projects onto the same
 * directions, so the view matches the panorama whatever the radii; they only
 * matter once the camera moves off center (parallax).
 */
const FRONT_NEAREST = 0.45;
/** Exploded: shell radius = R * exp(-depth * EXPLODE_FALLOFF * spread). Never reaches zero. */
const EXPLODE_FALLOFF = 1;

interface ShellNode {
  info: LayerInfo;
  group: THREE.Group;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  ring: Line2;
  texture: THREE.Texture;
  /** 0 = background (outermost), 1 = nearest. */
  depth: number;
}

/**
 * Phase 2 renderer for 360° equirectangular layer sets: each layer is a sphere
 * around the origin, seen from inside. Only the inside faces are drawn, so
 * from outside (exploded view) each shell reads as an open bowl: the half
 * facing away from the camera, with the nearer layers nested inside it.
 */
export class SphereRenderer implements LayerRenderer {
  readonly object = new THREE.Group();
  readonly frontClip = 0;
  private nodes: ShellNode[] = [];
  private geometry: THREE.SphereGeometry | null = null;
  private t = 1;
  private spread = 1;
  private highlight: string | null = null;

  constructor(
    private maxAnisotropy = 8,
    private upload: (tex: THREE.Texture) => void = () => {},
  ) {
    // SphereGeometry puts u = 0.5 (the panorama's center) on -X; turn it to -Z,
    // where the camera looks first.
    this.object.rotation.y = -Math.PI / 2;
  }

  async load(set: LayerSet, onProgress?: (loaded: number, total: number) => void) {
    this.clear();
    // Mirrored so the inside faces are front faces and the image reads the right way round from inside.
    this.geometry = new THREE.SphereGeometry(1, 192, 96);
    this.geometry.scale(-1, 1, 1);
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
        side: THREE.FrontSide,
      });
      const mesh = new THREE.Mesh(this.geometry!, material);
      const ring = equatorRing(isBackground);
      const group = new THREE.Group();
      group.name = info.name;
      group.add(mesh, ring);
      this.object.add(group);
      const depth = layers.length > 1 ? i / (layers.length - 1) : 0;
      this.nodes.push({ info, group, mesh, ring, texture: textures[i], depth });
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

  setLayerVisible(id: string, visible: boolean) {
    const node = this.nodes.find((n) => n.info.id === id);
    if (node) node.group.visible = visible;
  }

  setHighlight(id: string | null) {
    this.highlight = id;
    this.layout();
  }

  setFrontDistance() {}

  setResolution(width: number, height: number) {
    for (const n of this.nodes) (n.ring.material as LineMaterial).resolution.set(width, height);
  }

  bounds() {
    return { width: PANO_RADIUS * 2, height: PANO_RADIUS * 2, explodedDepth: 0 };
  }

  private layout() {
    const t = this.t;
    for (const n of this.nodes) {
      const front = 1 - n.depth * (1 - FRONT_NEAREST);
      const exploded = Math.exp(-n.depth * EXPLODE_FALLOFF * this.spread);
      const k = THREE.MathUtils.lerp(front, exploded, t);
      n.group.scale.setScalar(PANO_RADIUS * k);
      // Shells share a center, so sort by size: outer ones first, nearer (smaller) ones on top.
      n.mesh.renderOrder = Math.round((1 - k) * 1000);
      const lineMat = n.ring.material as LineMaterial;
      const lit = this.highlight === n.info.id;
      const dimmed = this.highlight !== null && !lit;
      lineMat.opacity = (lit ? 1 : dimmed ? 0.25 : 0.7) * t;
      lineMat.linewidth = lit ? 2.6 : 1.2;
      n.ring.visible = t > 0.01;
    }
  }

  private clear() {
    for (const n of this.nodes) {
      disposeTexture(n.texture);
      n.mesh.material.dispose();
      n.ring.geometry.dispose();
      (n.ring.material as LineMaterial).dispose();
      this.object.remove(n.group);
    }
    this.geometry?.dispose();
    this.geometry = null;
    this.nodes = [];
  }

  dispose() {
    this.clear();
  }
}

/** The shell's horizon, as a thin screen-space line on a unit circle (dashed for the background). */
function equatorRing(dashed: boolean): Line2 {
  const positions: number[] = [];
  const steps = 192;
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    positions.push(Math.cos(a), 0, Math.sin(a));
  }
  const geometry = new LineGeometry();
  geometry.setPositions(positions);
  const material = new LineMaterial({
    color: 0xffffff,
    linewidth: 1.2,
    transparent: true,
    depthWrite: false,
    dashed,
    dashSize: 0.04,
    gapSize: 0.03,
  });
  const line = new Line2(geometry, material);
  line.computeLineDistances();
  return line;
}
