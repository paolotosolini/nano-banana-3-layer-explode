/**
 * Step 0: probe Nano Banana 3 layer decomposition.
 *
 * Usage:
 *   npm run test-layers -- <image> [--layers 4] [--elements "the dog, the bench, the tree"] [--size 2K]
 *
 * Sends one image to the Interactions API (v1beta) and saves everything that
 * comes back to scratch/<timestamp>/: each image block as layer_N.<ext>, plus
 * the raw JSON response with base64 payloads truncated so it stays readable.
 */
import "dotenv/config";
import { writeFile, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import sharp from "sharp";

const MODEL = "gemini-nano-banana-3";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
const API_REVISION = "2026-05-20";
const TIMEOUT_MS = 300_000;

// Aspect ratios we try to match; the closest one to the input is sent.
const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];

function arg(name: string, fallback?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const MAX_EDGE = 2048;

/**
 * Apply the EXIF rotation (phone photos are stored sideways), cap the long
 * edge, and re-encode as JPEG, so the model sees the image upright and we
 * request the right aspect ratio.
 */
async function normalize(file: string) {
  const { data, info } = await sharp(file)
    .rotate()
    .resize(MAX_EDGE, MAX_EDGE, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

/** Read width/height from PNG or JPEG headers without extra dependencies. */
function imageSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o < buf.length) {
      const marker = buf[o + 1];
      const len = buf.readUInt16BE(o + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { h: buf.readUInt16BE(o + 5), w: buf.readUInt16BE(o + 7) };
      }
      o += 2 + len;
    }
  }
  return null;
}

function closestRatio(w: number, h: number) {
  const target = w / h;
  return RATIOS.reduce((best, r) => {
    const [a, b] = r.split(":").map(Number);
    const [ba, bb] = best.split(":").map(Number);
    return Math.abs(Math.log(a / b / target)) < Math.abs(Math.log(ba / bb / target)) ? r : best;
  });
}

/** Replace long base64 strings so the saved JSON is readable. */
function truncate(value: unknown): unknown {
  if (typeof value === "string" && value.length > 200) return `<${value.length} chars>`;
  if (Array.isArray(value)) return value.map(truncate);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v)]));
  }
  return value;
}

/** Walk the response and collect every image block, in order. */
function collectImages(node: unknown, out: { data: string; mime?: string; path: string }[] = [], path = "$") {
  if (Array.isArray(node)) node.forEach((n, i) => collectImages(n, out, `${path}[${i}]`));
  else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (o.type === "image" && typeof o.data === "string") {
      out.push({ data: o.data, mime: (o.mime_type ?? o.mimeType) as string | undefined, path });
    } else {
      for (const [k, v] of Object.entries(o)) collectImages(v, out, `${path}.${k}`);
    }
  }
  return out;
}

async function main() {
  const file = process.argv[2];
  if (!file || file.startsWith("--")) {
    console.error("Usage: npm run test-layers -- <image> [--layers 4] [--elements \"a, b, c\"] [--size 2K]");
    process.exit(1);
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set (copy .env.example to .env)");

  const input = await normalize(file);
  const size = { w: input.w, h: input.h };
  const ratio = closestRatio(size.w, size.h);
  const layers = Number(arg("layers", "4"));
  const elements = arg("elements");

  const prompt = [
    `Decompose this image into ${layers} separate full-canvas registered layers,`,
    `keeping every element at its EXACT original pixel coordinates and scale.`,
    `Layer 0 is the background only, with all foreground elements removed and the gaps filled in naturally.`,
    elements
      ? `Layers 1 to ${layers - 1} each contain one of these elements on a transparent background, ordered from farthest to nearest: ${elements}.`
      : `Layers 1 to ${layers - 1} each contain one distinct foreground element on a transparent background, ordered from farthest to nearest.`,
    `After the images, list each layer's index and a short name as text.`,
  ].join(" ");

  const body = {
    model: MODEL,
    input: [
      { type: "image", mime_type: "image/jpeg", data: input.data.toString("base64") },
      { type: "text", text: prompt },
    ],
    generation_config: { thinking_level: "high" },
    response_format: { type: "image", aspect_ratio: ratio, mime_type: "image/png", image_size: arg("size", "2K") },
  };

  console.log(`Input ${basename(file)} sent as ${size.w}x${size.h} JPEG (${(input.data.length / 1e6).toFixed(1)} MB) -> aspect ${ratio}, ${layers} layers`);
  console.log("Prompt:", prompt);

  const started = Date.now();
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json", "Api-Revision": API_REVISION },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const text = await res.text();

  const outDir = join("scratch", new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "request.json"), JSON.stringify(truncate(body), null, 2));
  await writeFile(join(outDir, "input.jpg"), input.data);

  console.log(`HTTP ${res.status} in ${seconds}s`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    await writeFile(join(outDir, "response.txt"), text);
    console.log(`Non-JSON response saved to ${outDir}/response.txt`);
    return;
  }
  await writeFile(join(outDir, "response.json"), JSON.stringify(truncate(json), null, 2));
  if (!res.ok) {
    console.log("Error body:", JSON.stringify(json, null, 2));
    return;
  }

  const images = collectImages(json);
  for (const [i, img] of images.entries()) {
    const ext = img.mime?.split("/")[1] ?? "png";
    const p = join(outDir, `layer_${i}.${ext}`);
    const data = Buffer.from(img.data, "base64");
    await writeFile(p, data);
    const s = imageSize(data);
    const alpha = data.readUInt32BE(0) === 0x89504e47 ? [4, 6].includes(data[25]) : false; // PNG color type
    console.log(`  ${p}  ${img.mime ?? "?"}  ${s ? `${s.w}x${s.h}` : "?"}  alpha=${alpha}  from ${img.path}`);
  }
  console.log(`${images.length} image(s) saved to ${outDir}/`);
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exit(1);
});
