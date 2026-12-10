import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import type { LayerInfo, LayerSet, Projection, RecentEntry } from "../shared/layers";
import { env } from "./env";

/** Bump when the prompt or processing changes, so old cache entries are not reused. */
export const PIPELINE_VERSION = "v3"; // v2: near-ground layer; v3: strict depth order, panorama seam from analysis

export const HASH_RE = /^[a-f0-9]{16}$/;

export function hashUpload(upload: Buffer): string {
  return createHash("sha256").update(PIPELINE_VERSION).update(upload).digest("hex").slice(0, 16);
}

const dirFor = (hash: string) => join(env.cacheDir, hash);

async function readManifest(hash: string): Promise<LayerSet | null> {
  if (!HASH_RE.test(hash)) return null;
  try {
    return JSON.parse(await readFile(join(dirFor(hash), "manifest.json"), "utf8")) as LayerSet;
  } catch {
    return null;
  }
}

export async function readLayerSet(hash: string): Promise<LayerSet | null> {
  const set = await readManifest(hash);
  return set ? ensureDerivatives(set) : null;
}

/** Newest first. */
export async function listRecent(limit = 24): Promise<RecentEntry[]> {
  const names = await readdir(env.cacheDir).catch(() => [] as string[]);
  const sets = (await Promise.all(names.filter((n) => HASH_RE.test(n)).map(readLayerSet))).filter(
    (s): s is LayerSet => s !== null,
  );
  return sets
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit)
    .map((s) => ({
      hash: s.hash,
      createdAt: s.createdAt,
      width: s.width,
      height: s.height,
      thumbUrl: s.thumbUrl,
      layerNames: [...s.layers].sort((a, b) => a.order - b.order).map((l) => l.name),
    }));
}

/** WebP texture for the 3D view: a fraction of the PNG's size, alpha kept lossless. */
const writeTexture = (png: Buffer | string, out: string) =>
  sharp(png).webp({ quality: 90, alphaQuality: 100, effort: 4, smartSubsample: true }).toFile(out);
const writeSourceThumb = (jpg: Buffer | string, out: string) =>
  sharp(jpg).resize(320, 320, { fit: "inside" }).webp({ quality: 80 }).toFile(out);

const upgrading = new Map<string, Promise<LayerSet>>();

/** Add files newer versions expect (WebP textures, source thumbnail) to older cache entries. */
function ensureDerivatives(set: LayerSet): Promise<LayerSet> {
  if (set.thumbUrl && set.layers.every((l) => l.textureUrl)) return Promise.resolve(set);
  const running = upgrading.get(set.hash);
  if (running) return running;
  const job = (async () => {
    const dir = dirFor(set.hash);
    for (const l of set.layers) {
      if (l.textureUrl) continue;
      await writeTexture(join(dir, `layer_${l.order}.png`), join(dir, `tex_${l.order}.webp`));
      l.textureUrl = `/api/cache/${set.hash}/tex_${l.order}.webp`;
    }
    if (!set.thumbUrl) {
      await writeSourceThumb(join(dir, "source.jpg"), join(dir, "source_thumb.webp"));
      set.thumbUrl = `/api/cache/${set.hash}/source_thumb.webp`;
    }
    await writeFile(join(dir, "manifest.json"), JSON.stringify(set, null, 2));
    return set;
  })().finally(() => upgrading.delete(set.hash));
  upgrading.set(set.hash, job);
  return job;
}

/** Bounding box of pixels with alpha > 8, normalized 0..1. */
async function alphaBBox(png: Buffer): Promise<LayerInfo["bbox"]> {
  const { data, info } = await sharp(png).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (data[row + x] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX / w, y: minY / h, w: (maxX - minX + 1) / w, h: (maxY - minY + 1) / h };
}

export interface LayerInput {
  name: string;
  png: Buffer;
  suggestedDepth?: number;
}

/** Write a finished layer set to cache/<hash>/ and return its manifest. */
export async function saveLayerSet(
  hash: string,
  source: { data: Buffer; width: number; height: number },
  layers: LayerInput[],
  provider: string,
  projection: Projection = "flat",
): Promise<LayerSet> {
  const final = dirFor(hash);
  const tmp = `${final}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(tmp, { recursive: true });
  await writeFile(join(tmp, "source.jpg"), source.data);
  await writeSourceThumb(source.data, join(tmp, "source_thumb.webp"));

  const infos: LayerInfo[] = [];
  for (const [i, layer] of layers.entries()) {
    // Re-encode as RGBA PNG so every layer has an alpha channel, even layer 0.
    const png = await sharp(layer.png).ensureAlpha().png({ compressionLevel: 6 }).toBuffer();
    await writeFile(join(tmp, `layer_${i}.png`), png);
    await sharp(png).resize(160, 160, { fit: "inside" }).webp({ quality: 80, alphaQuality: 90 }).toFile(join(tmp, `thumb_${i}.webp`));
    await writeTexture(png, join(tmp, `tex_${i}.webp`));
    infos.push({
      id: `${hash}-${i}`,
      name: layer.name,
      imageUrl: `/api/cache/${hash}/layer_${i}.png`,
      textureUrl: `/api/cache/${hash}/tex_${i}.webp`,
      thumbUrl: `/api/cache/${hash}/thumb_${i}.webp`,
      order: i,
      bbox: i === 0 ? { x: 0, y: 0, w: 1, h: 1 } : await alphaBBox(png),
      suggestedDepth: layer.suggestedDepth,
    });
  }

  const set: LayerSet = {
    hash,
    width: source.width,
    height: source.height,
    projection,
    provider,
    createdAt: new Date().toISOString(),
    thumbUrl: `/api/cache/${hash}/source_thumb.webp`,
    layers: infos,
  };
  await writeFile(join(tmp, "manifest.json"), JSON.stringify(set, null, 2));
  await rm(final, { recursive: true, force: true });
  await rename(tmp, final);
  return set;
}
