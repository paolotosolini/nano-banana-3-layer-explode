import type { ApiError, LayerSet, PendingJob, ProgressEvent, RecentEntry, Stage } from "../shared/layers";

export class ApiFailure extends Error {
  constructor(public error: ApiError) {
    super(error.message);
  }
}

const unreachable = (): ApiError => ({
  kind: "upstream",
  message: "Can't reach the local API server. Is `npm run dev` running?",
});

async function errorFrom(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: ApiError } | null;
  return body?.error ?? { kind: "upstream", message: `Server error (HTTP ${res.status}).` };
}

/** Upload an image and follow the NDJSON progress stream until the layers arrive. */
export async function requestLayers(
  file: File,
  onStage: (stage: Stage, message: string) => void,
  onAccepted: (hash: string) => void,
): Promise<LayerSet> {
  const body = new FormData();
  body.append("image", file);
  let res: Response;
  try {
    res = await fetch("/api/layers", { method: "POST", body, headers: { Accept: "application/x-ndjson" } });
  } catch {
    throw new ApiFailure(unreachable());
  }
  if (!res.ok || !res.body || !res.headers.get("content-type")?.includes("ndjson")) {
    throw new ApiFailure(await errorFrom(res));
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
    if (value) buffer += value;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line) as ProgressEvent;
      if (ev.type === "accepted") onAccepted(ev.hash);
      else if (ev.type === "stage") onStage(ev.stage, ev.message);
      else if (ev.type === "result") return ev.result;
      else throw new ApiFailure(ev.error);
    }
    if (done) break;
  }
  throw new ApiFailure({ kind: "upstream", message: "The server closed the connection before the layers were ready." });
}

/**
 * Get a layer set by hash. If it's still being made (e.g. the page reloaded
 * mid-job), keep polling and report progress until it's ready or fails.
 */
export async function fetchLayerSet(
  hash: string,
  onPending?: (job: PendingJob) => void,
  signal?: AbortSignal,
): Promise<LayerSet> {
  for (;;) {
    const res = await fetch(`/api/layers/${encodeURIComponent(hash)}`, { signal }).catch(() => null);
    if (!res) throw new ApiFailure(unreachable());
    if (res.status === 202) {
      onPending?.((await res.json()) as PendingJob);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (!res.ok) throw new ApiFailure(await errorFrom(res));
    return (await res.json()) as LayerSet;
  }
}

export async function fetchRecent(): Promise<RecentEntry[]> {
  const res = await fetch("/api/layers").catch(() => null);
  return res?.ok ? ((await res.json()) as RecentEntry[]) : [];
}

export async function fetchHealth(): Promise<{ keyConfigured: boolean } | null> {
  const res = await fetch("/api/health").catch(() => null);
  return res?.ok ? ((await res.json()) as { keyConfigured: boolean }) : null;
}
