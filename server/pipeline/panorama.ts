import sharp from "sharp";
import { PipelineError } from "../errors";
import type { SourceImage } from "./types";
import type { Span } from "./analyze";

/**
 * 360° equirectangular panoramas (2:1).
 *
 * Nano Banana 3 has no 2:1 output; the closest wider ratio is 21:9. So the
 * panorama is sent "wrapped": the full 360° plus a strip that repeats its
 * beginning, filling 21:9 exactly. The model then sees content continuing
 * across the seam. Afterwards the repeated strip, which comes back twice, is
 * crossfaded between its two versions, and the result is rotated back.
 *
 * Before wrapping, the panorama is rotated so the repeated strip (where the
 * seam ends up) falls on the least detailed part of the image.
 */

export type PanoSize = "2K" | "4K";

/** Nano Banana 3 output sizes for 21:9. */
const CANVAS: Record<PanoSize, { w: number; h: number }> = {
  "2K": { w: 3061, h: 1312 },
  "4K": { w: 6122, h: 2624 },
};

export function isEquirect(width: number, height: number) {
  return Math.abs(width / height - 2) < 0.03;
}

/** Upright size of an upload (EXIF orientations 5 to 8 swap width and height). */
export async function uprightSize(upload: Buffer) {
  const m = await sharp(upload).metadata();
  const w = m.width ?? 0, h = m.height ?? 0;
  return (m.orientation ?? 1) >= 5 ? { width: h, height: w } : { width: w, height: h };
}

/** The panorama at working size, before wrapping. */
export interface Panorama {
  rgb: Buffer;
  /** As sent to the analysis step (unrotated, 2:1). */
  pano: SourceImage;
  panoW: number;
  panoH: number;
  canvasW: number;
  overlap: number;
}

export interface PanoCanvas {
  /** The 21:9 image sent to the model. */
  image: SourceImage;
  /** The panorama at the size layers come back in (2:1), unrotated. */
  pano: SourceImage;
  panoW: number;
  panoH: number;
  canvasW: number;
  /** Panorama column shown at canvas x = 0. */
  start: number;
  /** Width of the repeated strip: canvas [0, overlap) and [panoW, canvasW) show the same columns. */
  overlap: number;
}

/** Upright, resized to the working size (5248x2624 at 4K). */
export async function readPanorama(upload: Buffer, size: PanoSize): Promise<Panorama> {
  const { w: canvasW, h: panoH } = CANVAS[size];
  const panoW = panoH * 2;
  const overlap = canvasW - panoW;

  let rgb: Buffer;
  try {
    rgb = await sharp(upload)
      .rotate()
      .resize(panoW, panoH, { fit: "fill" })
      .flatten({ background: "#000000" })
      .removeAlpha()
      .raw()
      .toBuffer();
  } catch (err) {
    throw new PipelineError("bad_input", "Couldn't read this panorama.", 400, String(err));
  }

  const pano = await sharp(rgb, { raw: { width: panoW, height: panoH, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
  return { rgb, pano: { data: pano, mime: "image/jpeg", width: panoW, height: panoH }, panoW, panoH, canvasW, overlap };
}

/**
 * Wrap to 21:9 with the repeated strip on the least detailed area that no
 * element (spans from the analysis step) reaches.
 */
export async function wrapPanorama(p: Panorama, spans: Span[] = []): Promise<PanoCanvas> {
  const { rgb, panoW, panoH, canvasW, overlap } = p;
  const seam = await quietestColumn(rgb, panoW, panoH, overlap, spans);
  const start = mod(seam - Math.round(overlap / 2), panoW);

  // Wrapped canvas: canvas column j shows panorama column (start + j) mod panoW.
  const canvas = Buffer.alloc(canvasW * panoH * 3);
  for (let y = 0; y < panoH; y++) {
    const src = y * panoW * 3;
    const dst = y * canvasW * 3;
    let j = 0;
    while (j < canvasW) {
      const p = (start + j) % panoW;
      const run = Math.min(canvasW - j, panoW - p);
      rgb.copy(canvas, dst + j * 3, src + p * 3, src + (p + run) * 3);
      j += run;
    }
  }

  const canvasJpeg = await sharp(canvas, { raw: { width: canvasW, height: panoH, channels: 3 } })
    .jpeg({ quality: 92 })
    .toBuffer();
  return {
    image: { data: canvasJpeg, mime: "image/jpeg", width: canvasW, height: panoH },
    pano: p.pano,
    panoW,
    panoH,
    canvasW,
    start,
    overlap,
  };
}

/**
 * Turn one 21:9 layer back into a 2:1 panorama layer: crossfade the two copies
 * of the repeated strip (each weighted away from the canvas edge it touches),
 * then undo the rotation. Blending is done on premultiplied colour so
 * transparent pixels don't darken the edges.
 */
export async function unwrapLayer(png: Buffer, c: PanoCanvas): Promise<Buffer> {
  const { canvasW, panoW, panoH, overlap, start } = c;
  const src = await sharp(png).ensureAlpha().resize(canvasW, panoH, { fit: "fill" }).raw().toBuffer();
  const out = Buffer.alloc(panoW * panoH * 4);

  for (let y = 0; y < panoH; y++) {
    const srow = y * canvasW * 4;
    const orow = y * panoW * 4;
    for (let j = 0; j < panoW; j++) {
      const o = orow + ((start + j) % panoW) * 4;
      const a = srow + j * 4;
      if (j >= overlap) {
        out[o] = src[a];
        out[o + 1] = src[a + 1];
        out[o + 2] = src[a + 2];
        out[o + 3] = src[a + 3];
        continue;
      }
      // j = 0 sits on the canvas's left edge (no context), its twin j + panoW is
      // well inside; at j = overlap it's the other way round.
      const b = srow + (j + panoW) * 4;
      const wa = j / overlap;
      const wb = 1 - wa;
      const aa = (src[a + 3] / 255) * wa;
      const ab = (src[b + 3] / 255) * wb;
      const alpha = aa + ab;
      if (alpha <= 0) continue; // stays transparent black
      out[o] = Math.round((src[a] * aa + src[b] * ab) / alpha);
      out[o + 1] = Math.round((src[a + 1] * aa + src[b + 1] * ab) / alpha);
      out[o + 2] = Math.round((src[a + 2] * aa + src[b + 2] * ab) / alpha);
      out[o + 3] = Math.round(alpha * 255);
    }
  }
  return sharp(out, { raw: { width: panoW, height: panoH, channels: 4 } }).png({ compressionLevel: 6 }).toBuffer();
}

/**
 * Center of the vertical strip (overlap wide) where the seam is least likely
 * to show. Columns that any element reaches (spans, widened by 2%) cost far
 * more than detail, and the strip's center column more still. Detail is
 * horizontal and vertical gradients on a small grey copy, skipping the top
 * and bottom fifths: near the poles equirect pixels are stretched and say
 * little about where a seam would show.
 */
export async function quietestColumn(
  rgb: Buffer,
  panoW: number,
  panoH: number,
  overlap: number,
  spans: Span[] = [],
): Promise<number> {
  const W = 1024, H = 512;
  const grey = await sharp(rgb, { raw: { width: panoW, height: panoH, channels: 3 } })
    .resize(W, H, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer();
  const energy = new Float64Array(W);
  for (let y = Math.floor(H * 0.2); y < Math.floor(H * 0.8); y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      energy[x] += Math.abs(grey[i] - grey[y * W + ((x + 1) % W)]) + Math.abs(grey[i] - grey[i + W]);
    }
  }
  // How much of the middle band (the rows used for detail) element boxes cover, per column, 0..1.
  // People standing fill it; a counter or floor along the bottom barely does.
  const covered = new Float64Array(W);
  const pad = Math.round(W * 0.02);
  for (const { x0, x1, y0, y1 } of spans) {
    const a = Math.floor(x0 * W) - pad;
    let b = Math.ceil(x1 * W) + pad;
    if (b < a) b += W; // wraps past the right edge
    if (b - a >= W) continue; // a box spanning everything says nothing
    const band = Math.max(0, Math.min(y1, 0.8) - Math.max(y0, 0.2)) / 0.6;
    for (let x = a; x <= b; x++) covered[mod(x, W)] = Math.max(covered[mod(x, W)], band);
  }

  const win = Math.max(1, Math.round((overlap / panoW) * W));
  const half = Math.floor(win / 2);
  let mean = 0;
  for (let x = 0; x < W; x++) mean += energy[x];
  mean /= W;
  // Per column, in units of "one average column of detail".
  const cost = Array.from(energy, (e, x) => e / (mean || 1) + covered[x] * 20);
  let sum = 0;
  for (let x = 0; x < win; x++) sum += cost[x];
  let best = Infinity, bestStart = 0;
  for (let x = 0; x < W; x++) {
    if (x > 0) sum += cost[(x + win - 1) % W] - cost[x - 1];
    const total = sum + covered[(x + half) % W] * 20 * win;
    if (total < best) {
      best = total;
      bestStart = x;
    }
  }
  return Math.round(((bestStart + half) / W) * panoW) % panoW;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** For the analysis step, which sees the panorama as shot (2:1, not wrapped). */
export const PANO_ANALYSIS_NOTES = [
  "This image is a 360° equirectangular panorama: the left and right edges connect, the top edge is straight up",
  "and the bottom edge straight down.",
  "The image will be rotated horizontally before it is split, so describe each element by what it looks like,",
  "never by where it is in the frame (no 'on the left', 'at the right edge').",
  "For each element also return boxes: one or more [ymin, xmin, ymax, xmax] boxes on a 0 to 1000 scale that together",
  "cover all of it. For an element that runs off one side and continues on the other, give one box on each side.",
];

/** For the layer call, which sees the wrapped 21:9 image. */
export const PANO_NOTES = [
  "This image is a 360° equirectangular panorama: the top edge is straight up, the bottom edge straight down,",
  "and it has been wrapped so the strip at the far right repeats the strip at the far left.",
  "Treat repeated content identically in both places, and treat things that run off the left or right edge as continuing.",
];
