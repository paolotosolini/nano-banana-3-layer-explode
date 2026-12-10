import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { stream } from "hono/streaming";
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { ProgressEvent } from "../shared/layers";
import { HASH_RE, listRecent, readLayerSet } from "./cache";
import { env } from "./env";
import { PipelineError, asPipelineError } from "./errors";
import { buildLayers, jobState } from "./pipeline";

const MAX_UPLOAD = 40 * 1024 * 1024;
const ACCEPTED = /^image\/(jpeg|png|webp)$/;

const app = new Hono();

app.get("/api/health", (c) => c.json({ keyConfigured: env.key.length > 0 }));

/** Recent results in the cache, newest first. */
app.get("/api/layers", async (c) => c.json(await listRecent()));

/**
 * A layer set by hash, so a reload doesn't need the upload again.
 * 200 = LayerSet, 202 = PendingJob (still running), 4xx/5xx = { error }.
 */
app.get("/api/layers/:hash", async (c) => {
  const hash = c.req.param("hash");
  const set = await readLayerSet(hash);
  if (set) return c.json(set);
  const state = jobState(hash);
  if (state instanceof PipelineError) return c.json({ error: state.toJSON() }, state.status as 400);
  if (state) return c.json(state, 202);
  return c.json({ error: { kind: "bad_input", message: "These layers aren't in the cache. Upload the image again." } }, 404);
});

app.use(
  "/api/cache/*",
  async (c, next) => {
    const [hash] = c.req.path.replace("/api/cache/", "").split("/");
    if (!HASH_RE.test(hash)) return c.notFound();
    await next();
    c.header("Cache-Control", "public, max-age=31536000, immutable");
  },
  serveStatic({
    root: relative(process.cwd(), env.cacheDir) || ".",
    rewriteRequestPath: (p) => p.replace(/^\/api\/cache/, ""),
  }),
);

/**
 * POST /api/layers (multipart, field "image").
 * Returns the LayerSet as JSON, or with Accept: application/x-ndjson a stream of
 * ProgressEvent lines ending in a "result" or "error" line.
 */
app.post(
  "/api/layers",
  bodyLimit({
    maxSize: MAX_UPLOAD,
    onError: (c) => c.json({ error: { kind: "bad_input", message: "The image is larger than 40 MB." } }, 413),
  }),
  async (c) => {
    if (!env.key) {
      const e = new PipelineError("no_key", "GEMINI_API_KEY is missing from .env on the server.", 500);
      return c.json({ error: e.toJSON() }, 500);
    }
    const form = await c.req.parseBody();
    const file = form.image;
    if (!(file instanceof File)) {
      return c.json({ error: { kind: "bad_input", message: "No image in the upload." } }, 400);
    }
    if (!ACCEPTED.test(file.type)) {
      return c.json(
        { error: { kind: "bad_input", message: `Unsupported file type ${file.type || "(unknown)"}. Use JPEG, PNG or WebP.` } },
        415,
      );
    }
    const upload = Buffer.from(await file.arrayBuffer());
    console.log(`[api] upload ${file.name} ${(upload.length / 1e6).toFixed(1)} MB`);

    if (!c.req.header("accept")?.includes("application/x-ndjson")) {
      try {
        return c.json(await buildLayers(upload, () => {}).done);
      } catch (err) {
        const e = asPipelineError(err);
        return c.json({ error: e.toJSON() }, e.status as 400);
      }
    }

    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Cache-Control", "no-cache");
    return stream(c, async (s) => {
      // The page may reload or close mid-job: writes then fail, the job carries on.
      const send = async (ev: ProgressEvent) => {
        if (s.aborted || s.closed) return;
        try {
          await s.write(JSON.stringify(ev) + "\n");
        } catch {
          /* browser went away */
        }
      };
      const job = buildLayers(upload, (stage, message) => void send({ type: "stage", stage, message }));
      await send({ type: "accepted", hash: job.hash });
      try {
        await send({ type: "result", result: await job.done });
      } catch (err) {
        const e = asPipelineError(err);
        console.warn(`[api] ${e.kind}: ${e.message}${e.detail ? ` (${e.detail})` : ""}`);
        await send({ type: "error", error: e.toJSON() });
      }
    });
  },
);

// `npm start`: serve the built page from dist/ (in dev, Vite serves it instead).
const DIST = resolve("dist");
const servesPage = existsSync(DIST);
if (servesPage) {
  const root = relative(process.cwd(), DIST);
  app.use("*", async (c, next) => (c.req.path.startsWith("/api/") ? c.notFound() : next()));
  app.use("*", serveStatic({ root }));
  app.get("*", serveStatic({ path: `${root}/index.html` }));
}

// Never let a stray rejection take the server (and any running paid call) down.
process.on("unhandledRejection", (err) => console.error("[api] unhandled rejection:", err));

serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`[api] listening on http://localhost:${info.port}  key configured: ${env.key ? "yes" : "NO"}`);
  if (servesPage && process.env.npm_lifecycle_event === "start") console.log(`[api] open http://localhost:${info.port}`);
});
