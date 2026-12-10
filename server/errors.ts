import type { ApiError, ErrorKind } from "../shared/layers";

export class PipelineError extends Error {
  constructor(
    public kind: ErrorKind,
    message: string,
    public status = 502,
    public detail?: string,
  ) {
    super(message);
  }
  toJSON(): ApiError {
    return { kind: this.kind, message: this.message, detail: this.detail };
  }
}

export function asPipelineError(err: unknown): PipelineError {
  if (err instanceof PipelineError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new PipelineError("upstream", "Something went wrong while making the layers.", 500, msg);
}

/**
 * Map a Gemini error response to one of our error kinds.
 * The Interactions API uses string codes ({"code": "too_many_requests"}),
 * generateContent uses {"code": 429, "status": "RESOURCE_EXHAUSTED"}: match both.
 */
export function fromGemini(status: number, body: unknown): PipelineError {
  const e = (body as { error?: { message?: string; code?: unknown; status?: string } })?.error;
  const msg = e?.message ?? (typeof body === "string" ? body.slice(0, 500) : `HTTP ${status}`);
  const code = `${e?.code ?? ""} ${e?.status ?? ""}`;

  if (status === 401 || /API[_ ]?KEY|UNAUTHENTICATED/i.test(`${msg} ${code}`)) {
    return new PipelineError("bad_key", "The Gemini API key was rejected. Check GEMINI_API_KEY in .env.", 401, msg);
  }
  if (status === 429 || /too_many_requests|RESOURCE_EXHAUSTED/i.test(code)) {
    const freeTier = /free tier/i.test(msg);
    return new PipelineError(
      "quota",
      freeTier
        ? "This model needs a paid tier. Turn on billing for the key's Google Cloud project."
        : "Quota or rate limit reached. Wait a minute and try again.",
      429,
      msg,
    );
  }
  if (status === 403) {
    return new PipelineError("bad_key", "The API key isn't allowed to use this model.", 403, msg);
  }
  if (status === 404) {
    return new PipelineError("model_unavailable", "The model wasn't found. Check the model ID.", 502, msg);
  }
  if (status === 400 && /safety|blocked|policy/i.test(msg)) {
    return new PipelineError("refused", "The model refused this image.", 422, msg);
  }
  if (status === 400) {
    return new PipelineError("bad_input", "Gemini couldn't use this request.", 400, msg);
  }
  return new PipelineError("upstream", `Gemini returned an error (HTTP ${status}).`, 502, msg);
}
