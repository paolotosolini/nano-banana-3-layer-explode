type Source = "mouse" | "keys" | "tilt";

const KEY_DIRS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], a: [-1, 0],
  ArrowRight: [1, 0], d: [1, 0],
  ArrowUp: [0, 1], w: [0, 1],
  ArrowDown: [0, -1], s: [0, -1],
};
/** Letters lowercased (Shift / Caps Lock), arrow names kept. */
const norm = (key: string) => (key.length === 1 ? key.toLowerCase() : key);

/** Degrees of phone tilt that reach the edge of the parallax range. */
const TILT_RANGE = 15;

const clamp1 = (v: number) => Math.max(-1, Math.min(1, v));

interface OrientationPermission {
  requestPermission?: () => Promise<"granted" | "denied">;
}

/**
 * Turns the mouse, arrow keys / WASD and (optionally) phone tilt into a
 * "where to look from" point in -1..1 on each axis. Whichever was used last wins.
 */
export class ParallaxInput {
  private mouse = { x: 0, y: 0 };
  private keys = new Set<string>();
  private tilt = { x: 0, y: 0 };
  private tiltBase: { beta: number; gamma: number } | null = null;
  private source: Source = "mouse";

  constructor(
    private apply: (x: number, y: number) => void,
    /** The part of the window the frame is centered in (excludes the side panel). */
    private area: () => DOMRect,
  ) {
    window.addEventListener("pointermove", (e) => {
      const a = this.area();
      this.mouse.x = clamp1((e.clientX - (a.left + a.width / 2)) / (a.width / 2));
      this.mouse.y = clamp1(-(e.clientY - (a.top + a.height / 2)) / (a.height / 2));
      if (this.source !== "tilt" && this.keys.size === 0) this.source = "mouse";
      this.push();
    });
    // Pointer left the window: drift back to center.
    document.documentElement.addEventListener("pointerleave", () => {
      this.mouse.x = this.mouse.y = 0;
      this.push();
    });

    window.addEventListener("keydown", (e) => {
      const key = norm(e.key);
      if (!(key in KEY_DIRS) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key.startsWith("Arrow")) e.preventDefault();
      this.keys.add(key);
      this.source = "keys";
      this.push();
    });
    window.addEventListener("keyup", (e) => {
      if (this.keys.delete(norm(e.key))) this.push();
    });
    window.addEventListener("blur", () => {
      this.keys.clear();
      this.push();
    });
  }

  /** True where phone tilt can be offered (touch screen with orientation events). */
  static tiltAvailable() {
    return "DeviceOrientationEvent" in window && matchMedia("(pointer: coarse)").matches;
  }

  /** Start following phone tilt. iOS asks the user first, so call this from a tap. */
  async enableTilt(): Promise<boolean> {
    const DOE = window.DeviceOrientationEvent as unknown as OrientationPermission;
    if (typeof DOE.requestPermission === "function") {
      const answer = await DOE.requestPermission().catch(() => "denied" as const);
      if (answer !== "granted") return false;
    }
    this.tiltBase = null; // the way the phone is held right now becomes "center"
    window.addEventListener("deviceorientation", this.onOrientation);
    this.source = "tilt";
    return true;
  }

  disableTilt() {
    window.removeEventListener("deviceorientation", this.onOrientation);
    this.source = "mouse";
    this.tilt = { x: 0, y: 0 };
    this.push();
  }

  private onOrientation = (e: DeviceOrientationEvent) => {
    if (e.beta == null || e.gamma == null) return;
    this.tiltBase ??= { beta: e.beta, gamma: e.gamma };
    this.tilt.x = clamp1((e.gamma - this.tiltBase.gamma) / TILT_RANGE);
    this.tilt.y = clamp1((e.beta - this.tiltBase.beta) / TILT_RANGE);
    if (this.source === "tilt") this.push();
  };

  private push() {
    if (this.source === "keys" && this.keys.size > 0) {
      let x = 0, y = 0;
      for (const k of this.keys) {
        x += KEY_DIRS[k][0];
        y += KEY_DIRS[k][1];
      }
      const len = Math.hypot(x, y) || 1;
      this.apply(x / len, y / len);
    } else if (this.source === "keys") {
      this.apply(0, 0); // keys released: back to center
    } else if (this.source === "tilt") {
      this.apply(this.tilt.x, this.tilt.y);
    } else {
      this.apply(this.mouse.x, this.mouse.y);
    }
  }
}
