import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { LayerSet } from "../../shared/layers";
import { FlatRenderer } from "./FlatRenderer";
import type { LayerRenderer } from "./LayerRenderer";
import { PANO_RADIUS, SphereRenderer } from "./SphereRenderer";

export type ViewMode = "front" | "exploded";

const FOV = 35;
const TRANSITION_MS = 700;
const EXPLODED_AZIMUTH = THREE.MathUtils.degToRad(-32);
const EXPLODED_ELEVATION = THREE.MathUtils.degToRad(13);
/** How much farther the exploded camera sits per unit of stack depth. */
const EXPLODED_DEPTH_FACTOR = 0.6;
/** Largest sideways camera move in the front view at strength 1 (image height = 2). */
const PARALLAX_RANGE = 0.45;
/** How quickly the camera follows the input (per second). */
const PARALLAX_SMOOTHING = 7;

// 360° panoramas: the front view is from inside the shells.
/** Field of view inside a panorama, and its scroll-zoom limits. */
const PANO_FOV = 75;
const PANO_FOV_MIN = 30;
const PANO_FOV_MAX = 100;
/** Largest camera move off center at strength 1, as a fraction of the background radius. */
const PANO_PARALLAX_RANGE = 0.09;
/** Distance of the camera from the center in the inside view (OrbitControls needs one). */
const PANO_EYE = 0.001;
const PANO_EXPLODED_ELEVATION = THREE.MathUtils.degToRad(24);

interface Pose {
  target: THREE.Vector3;
  radius: number;
  theta: number; // azimuth around Y, 0 = straight on
  phi: number; // polar angle from +Y, PI/2 = level
}

const easeInOutCubic = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 200);
  readonly controls: OrbitControls;
  private layers: LayerRenderer;
  private flat: FlatRenderer;
  private sphere: SphereRenderer | null = null;
  /** True while showing a 360° panorama (SphereRenderer). */
  private pano = false;
  private panoFov = PANO_FOV;
  private mode: ViewMode = "exploded";
  private explode = 1;
  private loaded = false;
  private savedExplodedPose: Pose | null = null;
  private tween: {
    from: Pose;
    to: Pose;
    e0: number;
    e1: number;
    fov0: number;
    fov1: number;
    start: number;
    done: () => void;
  } | null = null;
  /**
   * Parallax offset, on the camera only while a frame is drawn. It comes off
   * again right after rendering, because OrbitControls also moves the camera
   * from its own event handlers (during a drag) and must never see the offset,
   * or it folds it into the orbit and the view drifts away.
   */
  private appliedOffset = new THREE.Vector3();
  private savedQuaternion = new THREE.Quaternion();
  /** Pixels on the right covered by the side panel; the frame is centered in the rest. */
  private rightInset = 0;
  private size = { w: 1, h: 1 };
  /** Parallax input in -1..1 (where the user wants to look from) and its smoothed value. */
  private parallaxTarget = new THREE.Vector2();
  private parallax = new THREE.Vector2();
  private parallaxStrength = 1;
  private lastFrame = performance.now();
  private corner = new THREE.Vector3();
  onModeChange?: (mode: ViewMode) => void;

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x1f2228);
    this.renderer.autoClear = false; // cleared by hand so the front view can clip to the frame
    container.appendChild(this.renderer.domElement);

    this.flat = new FlatRenderer(this.renderer.capabilities.getMaxAnisotropy(), (tex) => this.renderer.initTexture(tex));
    this.layers = this.flat;
    this.scene.add(this.layers.object);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.minAzimuthAngle = -1.35;
    this.controls.maxAzimuthAngle = 1.35;
    this.controls.minPolarAngle = 0.35;
    this.controls.maxPolarAngle = Math.PI - 0.35;
    this.controls.enabled = false;

    // Inside a panorama the wheel zooms the lens; the camera stays at the center.
    this.renderer.domElement.addEventListener(
      "wheel",
      (e) => {
        if (!this.pano || this.mode !== "front" || this.tween) return;
        e.preventDefault();
        this.panoFov = THREE.MathUtils.clamp(this.panoFov * Math.exp(e.deltaY * 0.001), PANO_FOV_MIN, PANO_FOV_MAX);
        this.camera.fov = this.panoFov;
        this.configureControls();
      },
      { passive: false },
    );

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop((now) => this.frame(now));
  }

  async load(set: LayerSet, onProgress?: (loaded: number, total: number) => void) {
    this.tween = null;
    const pano = set.projection === "equirect";
    const next = pano
      ? (this.sphere ??= new SphereRenderer(this.renderer.capabilities.getMaxAnisotropy(), (tex) =>
          this.renderer.initTexture(tex),
        ))
      : this.flat;
    if (next !== this.layers) {
      this.scene.remove(this.layers.object);
      this.layers.dispose();
      this.layers = next;
      this.scene.add(next.object);
    }
    this.pano = pano;
    this.panoFov = PANO_FOV;
    this.camera.fov = pano ? PANO_FOV : FOV;
    await this.layers.load(set, onProgress);
    this.loaded = true;
    this.savedExplodedPose = null;
    this.resize();
    // Open on the front view so it reads as the original photo, then explode it.
    this.mode = "front";
    this.explode = 0;
    this.layers.setExplode(0);
    this.applyPose(this.frontPose());
    this.configureControls();
    this.renderer.compile(this.scene, this.camera); // compile shaders now, not on the first visible frame
    this.onModeChange?.("front");
    window.setTimeout(() => this.setMode("exploded"), 450);
  }

  /** Drop the current layer set (back to the empty start screen). */
  unload() {
    this.tween = null;
    this.loaded = false;
    this.controls.enabled = false;
    this.layers.dispose();
  }

  getMode() {
    return this.mode;
  }

  setMode(mode: ViewMode) {
    if (!this.loaded) return;
    if (this.mode === "exploded" && !this.tween && !this.pano) this.savedExplodedPose = this.currentPose();
    const from = this.currentPose();
    this.mode = mode;
    this.onModeChange?.(mode);
    this.controls.enabled = false;
    // Panoramas keep the direction you were facing: front looks where the
    // exploded camera looked, and exploded backs out behind where you looked.
    const to =
      mode === "front"
        ? this.frontPose(this.pano ? from.theta - EXPLODED_AZIMUTH : 0)
        : this.pano
          ? this.explodedPose(from.theta)
          : (this.savedExplodedPose ?? this.explodedPose());
    this.tween = {
      from,
      to,
      e0: this.explode,
      e1: mode === "front" ? 0 : 1,
      fov0: this.camera.fov,
      fov1: this.pano && mode === "front" ? this.panoFov : FOV,
      start: performance.now(),
      done: () => {
        this.controls.target.copy(to.target);
        this.configureControls();
        this.controls.update();
      },
    };
  }

  /** OrbitControls per view: off in the flat front view, look-around inside a panorama, orbit when exploded. */
  private configureControls() {
    const c = this.controls;
    if (this.tween) {
      c.enabled = false;
      return;
    }
    if (!this.pano) {
      c.enabled = this.mode === "exploded";
      c.minAzimuthAngle = -1.35;
      c.maxAzimuthAngle = 1.35;
      c.minPolarAngle = 0.35;
      c.maxPolarAngle = Math.PI - 0.35;
      c.rotateSpeed = 1;
      c.enableZoom = c.enablePan = true;
      return;
    }
    c.enabled = true;
    c.minAzimuthAngle = -Infinity;
    c.maxAzimuthAngle = Infinity;
    if (this.mode === "front") {
      // The scene follows the pointer: OrbitControls turns 2π per screen height at
      // speed 1, and a screen height shows fov, so |speed| = fov / 2π keeps them in
      // step. Negative, because the camera looks away from its orbit position.
      c.minPolarAngle = 0.05;
      c.maxPolarAngle = Math.PI - 0.05;
      c.rotateSpeed = -THREE.MathUtils.degToRad(this.camera.fov) / (2 * Math.PI);
      c.enableZoom = c.enablePan = false;
    } else {
      c.minPolarAngle = 0.05;
      c.maxPolarAngle = Math.PI - 0.05;
      c.rotateSpeed = 1;
      c.enableZoom = c.enablePan = true;
    }
  }

  /**
   * Change the exploded spread. The camera keeps looking at the middle of the
   * stack and backs off as the stack gets deeper, so it stays in view.
   */
  setSpread(spread: number) {
    const before = this.layers.bounds().explodedDepth;
    this.layers.setSpread(spread);
    if (this.pano) return; // shells grow inward: the outer one, and so the framing, never changes
    const delta = this.layers.bounds().explodedDepth - before;
    if (this.mode !== "exploded" || this.tween || delta === 0) return;
    const pose = this.currentPose();
    pose.target.z += delta / 2;
    pose.radius = Math.max(this.controls.minDistance, pose.radius + delta * EXPLODED_DEPTH_FACTOR);
    this.applyPose(pose);
  }

  setLayerDepth(id: string, depth: number) {
    this.layers.setLayerDepth(id, depth);
  }

  setLayerVisible(id: string, visible: boolean) {
    this.layers.setLayerVisible(id, visible);
  }

  /** Emphasize one layer's frame (e.g. while its row is hovered); null clears. */
  setHighlight(id: string | null) {
    this.layers.setHighlight(id);
  }

  /** Where to look from, each axis -1..1 (mouse, keys or tilt). Smoothed per frame. */
  setParallaxTarget(x: number, y: number) {
    this.parallaxTarget.set(THREE.MathUtils.clamp(x, -1, 1), THREE.MathUtils.clamp(y, -1, 1));
  }

  setParallaxStrength(strength: number) {
    this.parallaxStrength = Math.max(0, strength);
  }

  setRightInset(px: number) {
    this.rightInset = px;
    this.resize();
  }

  /** Distance at which the whole frame fits the free part of the viewport. */
  private fitDistance() {
    const { width, height } = this.layers.bounds();
    const usableW = Math.max(200, this.size.w - this.rightInset);
    const aspect = usableW / this.size.h;
    const tan = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
    return Math.max(height / 2 / tan, width / 2 / (tan * aspect)) * 1.12;
  }

  /** Distance at which the whole outer shell fits the free part of the viewport. */
  private panoFitDistance() {
    const usableW = Math.max(200, this.size.w - this.rightInset);
    const vHalf = THREE.MathUtils.degToRad(FOV / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * (usableW / this.size.h));
    return (PANO_RADIUS / Math.sin(Math.min(vHalf, hHalf))) * 1.02;
  }

  /** theta: for panoramas, the camera's side of the center (it looks the other way). */
  private frontPose(theta = 0): Pose {
    if (this.pano) return { target: new THREE.Vector3(), radius: PANO_EYE, theta, phi: Math.PI / 2 };
    return { target: new THREE.Vector3(0, 0, 0), radius: this.fitDistance(), theta: 0, phi: Math.PI / 2 };
  }

  private explodedPose(theta = 0): Pose {
    if (this.pano) {
      return {
        target: new THREE.Vector3(),
        radius: this.panoFitDistance(),
        theta: theta + EXPLODED_AZIMUTH,
        phi: Math.PI / 2 - PANO_EXPLODED_ELEVATION,
      };
    }
    const { explodedDepth } = this.layers.bounds();
    return {
      target: new THREE.Vector3(0, 0, explodedDepth / 2),
      radius: this.fitDistance() * 1.2 + explodedDepth * EXPLODED_DEPTH_FACTOR,
      theta: EXPLODED_AZIMUTH,
      phi: Math.PI / 2 - EXPLODED_ELEVATION,
    };
  }

  private currentPose(): Pose {
    const target = this.controls.target.clone();
    const s = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(target));
    return { target, radius: s.radius, theta: s.theta, phi: s.phi };
  }

  private applyPose(p: Pose) {
    const offset = new THREE.Vector3().setFromSpherical(new THREE.Spherical(p.radius, p.phi, p.theta));
    this.camera.position.copy(p.target).add(offset);
    this.controls.target.copy(p.target);
    this.camera.lookAt(p.target);
  }

  private frame(now: number) {
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    this.parallax.lerp(this.parallaxTarget, 1 - Math.exp(-dt * PARALLAX_SMOOTHING));

    if (this.tween) {
      const { from, to, e0, e1, fov0, fov1, start } = this.tween;
      const k = Math.min(1, (now - start) / TRANSITION_MS);
      const e = easeInOutCubic(k);
      let dTheta = to.theta - from.theta;
      dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta)); // shortest way round
      this.applyPose({
        target: from.target.clone().lerp(to.target, e),
        radius: THREE.MathUtils.lerp(from.radius, to.radius, e),
        theta: from.theta + dTheta * e,
        phi: THREE.MathUtils.lerp(from.phi, to.phi, e),
      });
      this.explode = THREE.MathUtils.lerp(e0, e1, e);
      this.layers.setExplode(this.explode);
      this.camera.fov = THREE.MathUtils.lerp(fov0, fov1, e);
      if (k >= 1) {
        const done = this.tween.done;
        this.tween = null;
        done();
      }
    } else if (this.loaded && this.mode === "front" && !this.pano) {
      this.applyPose(this.frontPose());
    } else if (this.controls.enabled) {
      this.controls.update();
    }

    // Front-view parallax: slide the camera without turning it, and shift the
    // lens so the back plane (z = 0) stays exactly framed. Nearer layers then
    // move against it, more the nearer they are. Fades out as the stack explodes.
    const k = this.loaded ? 1 - this.explode : 0;
    this.savedQuaternion.copy(this.camera.quaternion);
    this.appliedOffset.set(0, 0, 0);
    if (this.pano) {
      // Inside a panorama: step off center along the camera's own right/up axes.
      // Nearer (smaller) shells then shift more than the background.
      // The camera then turns to keep the background point straight ahead fixed on
      // screen, like the flat view's fixed frame.
      const r = PANO_PARALLAX_RANGE * PANO_RADIUS * this.parallaxStrength * k;
      if (r > 0) {
        this.camera.getWorldDirection(this.corner);
        const anchor = this.corner.multiplyScalar(PANO_RADIUS).add(this.camera.position);
        this.appliedOffset
          .set(this.parallax.x * r, this.parallax.y * r, 0)
          .applyQuaternion(this.camera.quaternion);
        this.camera.position.add(this.appliedOffset);
        this.camera.lookAt(anchor);
      }
      this.camera.updateMatrixWorld();
      this.updateProjection(0, 0);
    } else {
      const ox = this.parallax.x * PARALLAX_RANGE * this.parallaxStrength * k;
      const oy = this.parallax.y * PARALLAX_RANGE * this.parallaxStrength * k;
      this.appliedOffset.set(ox, oy, 0);
      this.camera.position.add(this.appliedOffset);
      // lookAt() left the world matrix at the un-offset position: refresh it before frameRect() projects.
      this.camera.updateMatrixWorld();
      this.updateProjection(ox, oy);
    }

    const r = this.renderer;
    r.setScissorTest(false);
    r.clear();
    if (this.loaded && this.explode < this.layers.frontClip) {
      const rect = this.frameRect();
      r.setScissor(rect.x, rect.y, rect.w, rect.h);
      r.setScissorTest(true);
    }
    r.render(this.scene, this.camera);

    // Back to the clean pose (see appliedOffset).
    this.camera.position.sub(this.appliedOffset);
    this.camera.quaternion.copy(this.savedQuaternion);
    this.camera.updateMatrixWorld();
  }

  /** Lens shift that keeps the z = 0 plane fixed on screen while the camera is offset by (ox, oy). */
  private updateProjection(ox: number, oy: number) {
    const { w, h } = this.size;
    const f = h / 2 / Math.tan(THREE.MathUtils.degToRad(FOV / 2));
    const D = Math.max(0.01, this.camera.position.z);
    this.camera.setViewOffset(w, h, this.rightInset / 2 - (ox * f) / D, (oy * f) / D, w, h);
    this.camera.updateProjectionMatrix();
  }

  /** Screen rectangle of the original frame (the z = 0 plane), for the scissor (bottom-left origin). */
  private frameRect() {
    const { width, height } = this.layers.bounds();
    const { w, h } = this.size;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        this.corner.set((sx * width) / 2, (sy * height) / 2, 0).project(this.camera);
        const px = ((this.corner.x + 1) / 2) * w;
        const py = ((1 - this.corner.y) / 2) * h;
        x0 = Math.min(x0, px);
        x1 = Math.max(x1, px);
        y0 = Math.min(y0, py);
        y1 = Math.max(y1, py);
      }
    }
    x0 = Math.floor(x0);
    y0 = Math.floor(y0);
    x1 = Math.ceil(x1);
    y1 = Math.ceil(y1);
    return { x: x0, y: h - y1, w: x1 - x0, h: y1 - y0 };
  }

  private resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.size = { w, h };
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // Shift the optical center left so the frame is centered in the area the panel doesn't cover.
    this.updateProjection(0, 0);
    this.layers.setResolution(w, h);
    this.layers.setFrontDistance(this.fitDistance());
    if (this.loaded && this.mode === "front" && !this.tween && !this.pano) this.applyPose(this.frontPose());
  }
}
