import { env } from "../env";
import { PipelineError, fromGemini } from "../errors";

const BASE = "https://generativelanguage.googleapis.com/v1beta";

/** POST to the Gemini API; maps HTTP errors, timeouts and network failures to PipelineError. */
export async function geminiPost<T>(
  path: string,
  body: unknown,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<T> {
  const timedOut = () =>
    new PipelineError("timeout", "Gemini took too long to answer (over 5 minutes). Try again.", 504);
  let res: Response;
  try {
    res = await fetch(`${BASE}/${path}`, {
      method: "POST",
      headers: { "x-goog-api-key": env.key, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal.aborted) throw timedOut();
    throw new PipelineError("upstream", "Couldn't reach the Gemini API.", 502, String(err));
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    if (signal.aborted) throw timedOut();
    throw err;
  }
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* keep raw text */
  }
  if (!res.ok) throw fromGemini(res.status, json);
  return json as T;
}
