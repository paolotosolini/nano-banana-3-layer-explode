import type { LayerSet, PendingJob, Stage } from "../../shared/layers";
import { hashUpload, readLayerSet, saveLayerSet } from "../cache";
import { PipelineError, asPipelineError } from "../errors";
import { GENERIC_ELEMENTS, analyzeElements } from "./analyze";
import { nativeProvider } from "./nanoBanana";
import { normalize } from "./normalize";
import type { Span } from "./analyze";
import { PANO_ANALYSIS_NOTES, PANO_NOTES, isEquirect, readPanorama, unwrapLayer, uprightSize, wrapPanorama } from "./panorama";
import { env } from "../env";
import type { ElementSpec, LayerProvider } from "./types";

export type StageListener = (stage: Stage, message: string) => void;

interface Job {
  promise: Promise<LayerSet>;
  status: PendingJob;
  listeners: Set<StageListener>;
}

/** Jobs still running, by hash. A job keeps running if its browser goes away. */
const jobs = new Map<string, Job>();
/** Recent failures, so a page that reloaded mid-job can still show the error. */
const failures = new Map<string, PipelineError>();
const FAILURE_TTL_MS = 10 * 60_000;

/**
 * Upload -> ordered layers. Results are cached by the upload's hash, and two
 * requests for the same image share one Gemini call.
 */
export function buildLayers(
  upload: Buffer,
  onStage: StageListener,
  provider: LayerProvider = nativeProvider,
): { hash: string; done: Promise<LayerSet> } {
  const hash = hashUpload(upload);
  const existing = jobs.get(hash);
  if (existing) {
    existing.listeners.add(onStage);
    onStage(existing.status.stage, existing.status.message);
    return { hash, done: existing.promise };
  }
  failures.delete(hash);
  const job: Job = {
    promise: Promise.resolve(null as unknown as LayerSet),
    status: { pending: true, stage: "preparing", message: "Starting…", startedAt: Date.now() },
    listeners: new Set([onStage]),
  };
  const report: StageListener = (stage, message) => {
    job.status = { ...job.status, stage, message };
    for (const l of job.listeners) l(stage, message);
  };
  job.promise = run(hash, upload, report, provider)
    .catch((err) => {
      const e = asPipelineError(err);
      failures.set(hash, e);
      setTimeout(() => failures.delete(hash), FAILURE_TTL_MS).unref();
      throw e;
    })
    .finally(() => jobs.delete(hash));
  jobs.set(hash, job);
  return { hash, done: job.promise };
}

/** What a reconnecting page should know about a hash that isn't cached yet. */
export function jobState(hash: string): PendingJob | PipelineError | null {
  return jobs.get(hash)?.status ?? failures.get(hash) ?? null;
}

async function run(hash: string, upload: Buffer, onStage: StageListener, provider: LayerProvider) {
  const cached = await readLayerSet(hash);
  if (cached) {
    onStage("cached", "Loaded from cache");
    return cached;
  }

  const { width, height } = await uprightSize(upload).catch(() => ({ width: 0, height: 0 }));
  if (isEquirect(width, height)) return runPanorama(hash, upload, onStage, provider);

  // Keep going if the browser disconnects: the result still lands in the cache.
  const signal = AbortSignal.timeout(300_000);

  onStage("preparing", "Preparing image…");
  const image = await normalize(upload);

  onStage("analyzing", "Finding the elements…");
  let elements: ElementSpec[];
  try {
    ({ elements } = await analyzeElements(image, signal));
  } catch (err) {
    if (err instanceof PipelineError && ["bad_key", "quota", "timeout"].includes(err.kind)) throw err;
    console.warn("[pipeline] analysis failed, using generic elements:", err instanceof Error ? err.message : err);
    elements = GENERIC_ELEMENTS;
  }
  console.log(`[pipeline] ${hash}: ${elements.map((e) => (e.kind === "ground" ? `${e.name} [ground]` : e.name)).join(", ")}`);

  onStage("separating", `Separating ${elements.length + 1} layers (about a minute)…`);
  const started = Date.now();
  const pngs = await provider.decompose(image, elements, signal);
  console.log(`[pipeline] ${hash}: ${pngs.length} layers in ${((Date.now() - started) / 1000).toFixed(0)} s`);

  onStage("saving", "Saving layers…");
  return saveLayerSet(
    hash,
    image,
    pngs.map((png, i) => ({
      png,
      name: i === 0 ? "Background" : (elements[i - 1]?.name ?? `Layer ${i}`),
      suggestedDepth: i === 0 ? 0 : elements[i - 1]?.depth,
    })),
    provider.id,
  );
}

/**
 * 360° panorama: wrap to 21:9 (see panorama.ts), analyze and decompose the
 * wrapped image, then unwrap every layer back to 2:1 with a blended seam.
 */
async function runPanorama(hash: string, upload: Buffer, onStage: StageListener, provider: LayerProvider) {
  // 4K with high thinking can take several minutes.
  const signal = AbortSignal.timeout(600_000);

  onStage("preparing", "Preparing 360° panorama…");
  const pano = await readPanorama(upload, env.panoSize);

  onStage("analyzing", "Finding the elements…");
  let elements: ElementSpec[];
  let spans: Span[] = [];
  try {
    ({ elements, spans = [] } = await analyzeElements(pano.pano, signal, { notes: PANO_ANALYSIS_NOTES, panorama: true }));
  } catch (err) {
    if (err instanceof PipelineError && ["bad_key", "quota", "timeout"].includes(err.kind)) throw err;
    console.warn("[pipeline] analysis failed, using generic elements:", err instanceof Error ? err.message : err);
    elements = GENERIC_ELEMENTS;
  }
  console.log(`[pipeline] ${hash}: ${elements.map((e) => (e.kind === "ground" ? `${e.name} [ground]` : e.name)).join(", ")}`);

  const canvas = await wrapPanorama(pano, spans);
  console.log(
    `[pipeline] ${hash}: panorama ${canvas.panoW}x${canvas.panoH}, ${spans.length} element boxes, strip at column ${canvas.start} (+${canvas.overlap})`,
  );

  onStage("separating", `Separating ${elements.length + 1} layers (360° at ${env.panoSize}: a few minutes)…`);
  const started = Date.now();
  const wrapped = await provider.decompose(canvas.image, elements, signal, { notes: PANO_NOTES, imageSize: env.panoSize });
  console.log(`[pipeline] ${hash}: ${wrapped.length} layers in ${((Date.now() - started) / 1000).toFixed(0)} s`);

  onStage("saving", "Joining the seam and saving…");
  const pngs: Buffer[] = [];
  for (const png of wrapped) pngs.push(await unwrapLayer(png, canvas));
  return saveLayerSet(
    hash,
    canvas.pano,
    pngs.map((png, i) => ({
      png,
      name: i === 0 ? "Background" : (elements[i - 1]?.name ?? `Layer ${i}`),
      suggestedDepth: i === 0 ? 0 : elements[i - 1]?.depth,
    })),
    `${provider.id}/equirect`,
    "equirect",
  );
}
