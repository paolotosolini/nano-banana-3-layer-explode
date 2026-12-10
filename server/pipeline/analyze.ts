import { env } from "../env";
import { geminiPost } from "./gemini";
import type { ElementSpec, SourceImage } from "./types";

const MAX_ELEMENTS = 5; // the model returns at most 6 layers, one is the background

const PROMPT = `You are preparing this photo to be split into depth layers for a parallax effect.
List the distinct foreground elements that should each get their own layer, ordered from farthest to nearest.
Rules:
- Between 2 and ${MAX_ELEMENTS} elements.
- Do NOT include the backdrop itself (sky, distant landscape, ground, floor, walls): that is the background layer.
- Group things at a similar distance into one element (for example "the parked planes and buildings in the distance").
- Leave out tiny or very thin items unless they are clearly separate in depth; merge them with the nearest group instead.
- Depth order must be strict: every element is entirely in front of, or beside, the elements listed before it, and
  never partly behind them. Never put things into one element when some of them sit behind another element and some
  in front of it. Example: a table in front of seated people and the chairs behind those people are NOT one element;
  give the chairs their own element behind the people, or leave them in the background.
- If the photographer's own arm, hand, selfie stick or camera mount is visible (common at the bottom of selfies and
  360° photos), include it in the nearest element.
- Near ground: if the lower part of the photo shows ground-level material that is clearly much closer to the camera
  than the middle distance (rocks, shrubs, grass, gravel, leaves, a kerb), add ONE element of kind "ground" for it.
  Describe exactly which area it covers and where it stops, for example "the rocks and low shrubs along the bottom
  right, up to where the path bends". Do not add it when the near ground is plain and featureless (smooth floor,
  bare sand, water) or when the photo has no visible near ground. Everything farther back stays in the background.
- Every other element is of kind "object".
- name: 1 to 3 words, Title Case (use "Near Ground" for the ground element).
- description: a precise phrase an image editor can follow to isolate exactly that element.
- depth: 0 = farthest, 1 = nearest to the camera.`;

const SCHEMA = {
  type: "OBJECT",
  properties: {
    elements: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          description: { type: "STRING" },
          depth: { type: "NUMBER" },
          kind: { type: "STRING", enum: ["object", "ground"] },
        },
        required: ["name", "description", "depth", "kind"],
      },
    },
  },
  required: ["elements"],
};

/** Panoramas also get boxes per element, so the seam can avoid them (see PANO_ANALYSIS_NOTES). */
const ELEMENT = SCHEMA.properties.elements.items;
const PANO_SCHEMA = {
  ...SCHEMA,
  properties: {
    elements: {
      type: "ARRAY",
      items: {
        ...ELEMENT,
        properties: { ...ELEMENT.properties, boxes: { type: "ARRAY", items: { type: "ARRAY", items: { type: "INTEGER" } } } },
        required: [...ELEMENT.required, "boxes"],
      },
    },
  },
};

/** A box around (part of) an element, 0..1 of the image; x0 > x1 means it wraps past the right edge. */
export type Span = { x0: number; x1: number; y0: number; y1: number };

export interface Analysis {
  elements: ElementSpec[];
  /** Panoramas only: where every element sits horizontally (all elements, including dropped ones). */
  spans?: Span[];
}

interface GenerateContentResponse {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** Ask a fast text model which elements to separate, far to near. */
export async function analyzeElements(
  image: SourceImage,
  signal: AbortSignal,
  options: { notes?: string[]; panorama?: boolean } = {},
): Promise<Analysis> {
  const notes = options.notes ?? [];
  const res = await geminiPost<GenerateContentResponse>(
    `models/${env.textModel}:generateContent`,
    {
      contents: [
        {
          role: "user",
          parts: [
            { inline_data: { mime_type: image.mime, data: image.data.toString("base64") } },
            { text: [...notes, PROMPT].join("\n") },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: options.panorama ? PANO_SCHEMA : SCHEMA,
        temperature: 0.2,
      },
    },
    signal,
  );
  const text = res.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  if (!text) throw new Error(`analysis returned no text (${res.promptFeedback?.blockReason ?? res.candidates?.[0]?.finishReason ?? "unknown"})`);
  const parsed = JSON.parse(text) as { elements?: (Partial<ElementSpec> & { boxes?: unknown })[] };
  const spans: Span[] = [];
  for (const e of parsed.elements ?? []) {
    if (!Array.isArray(e.boxes)) continue;
    for (const b of e.boxes) {
      // Gemini box order: [ymin, xmin, ymax, xmax] on a 0..1000 scale.
      if (Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number" && isFinite(v))) {
        const c = (v: number) => Math.min(1, Math.max(0, v / 1000));
        spans.push({ x0: c(b[1]), x1: c(b[3]), y0: c(Math.min(b[0], b[2])), y1: c(Math.max(b[0], b[2])) });
      }
    }
  }
  let groundSeen = false;
  const elements = (parsed.elements ?? [])
    .filter((e): e is ElementSpec => !!e.name && !!e.description && typeof e.depth === "number")
    .map((e) => {
      // At most one ground element; any extra is treated as an object.
      const kind: ElementSpec["kind"] = e.kind === "ground" && !groundSeen ? "ground" : "object";
      if (kind === "ground") groundSeen = true;
      return { name: e.name.trim(), description: e.description.trim(), depth: Math.min(1, Math.max(0, e.depth)), kind };
    })
    .sort((a, b) => a.depth - b.depth)
    .slice(-MAX_ELEMENTS);
  if (elements.length === 0) throw new Error("analysis found no elements");
  return { elements, spans: options.panorama ? spans : undefined };
}

/** Used when the analysis step fails for a reason other than key/quota/timeout. */
export const GENERIC_ELEMENTS: ElementSpec[] = [
  { name: "Middle Ground", description: "the objects in the middle distance", depth: 0.4, kind: "object" },
  { name: "Main Subject", description: "the main subject nearest to the camera", depth: 1, kind: "object" },
];
