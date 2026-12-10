import sharp from "sharp";
import { PipelineError } from "../errors";
import type { SourceImage } from "./types";

const MAX_EDGE = 2048;

/**
 * Apply EXIF rotation (phone photos are stored sideways), cap the long edge and
 * re-encode as JPEG. Without the rotation the model gets the wrong aspect ratio
 * and returns reframed layers that don't line up with the original.
 */
export async function normalize(upload: Buffer): Promise<SourceImage> {
  try {
    const { data, info } = await sharp(upload)
      .rotate()
      .resize(MAX_EDGE, MAX_EDGE, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });
    return { data, mime: "image/jpeg", width: info.width, height: info.height };
  } catch (err) {
    throw new PipelineError(
      "bad_input",
      "Couldn't read this image. Use a JPEG, PNG or WebP (export HEIC photos as JPEG first).",
      400,
      String(err),
    );
  }
}

const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];

/** Closest aspect ratio the image model accepts. (Phase 2: check whether 2:1 is supported.) */
export function closestRatio(w: number, h: number): string {
  const target = Math.log(w / h);
  const score = (r: string) => {
    const [a, b] = r.split(":").map(Number);
    return Math.abs(Math.log(a / b) - target);
  };
  return RATIOS.reduce((best, r) => (score(r) < score(best) ? r : best));
}
