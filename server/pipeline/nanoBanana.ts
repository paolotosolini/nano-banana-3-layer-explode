import { PipelineError } from "../errors";
import { geminiPost } from "./gemini";
import { closestRatio } from "./normalize";
import type { LayerProvider } from "./types";

export const MODEL = "gemini-nano-banana-3";
const API_REVISION = "2026-05-20";

interface Block {
  type: string;
  data?: string;
  text?: string;
  mime_type?: string;
}
interface Interaction {
  status?: string;
  steps?: { type: string; content?: Block[] }[];
}

/** Native layer decomposition: one Interactions call returns every layer. */
export const nativeProvider: LayerProvider = {
  id: `${MODEL}/native`,

  async decompose(image, elements, signal, options = {}) {
    const n = elements.length + 1;
    const prompt = [
      ...(options.notes ?? []),
      `Decompose this image into ${n} separate full-canvas registered layers,`,
      `keeping every element at its EXACT original pixel coordinates and scale.`,
      `Layer 0: the background only, with every element listed below removed and the gaps filled in naturally.`,
      `Keep the shadows that elements cast on the ground in Layer 0, exactly where they are.`,
      `Everything not listed below, including small distant people and passers-by, stays in Layer 0 unchanged.`,
      `The layers are stacked in order, each on top of the ones before it. A layer must never contain anything that is`,
      `behind an element of an earlier layer: put such parts (for example chairs behind a person) in Layer 0 instead.`,
      ...elements.map((e, i) =>
        e.kind === "ground"
          ? `Layer ${i + 1}: only the near ground: ${e.description}, on a fully transparent background. ` +
            `Follow the natural outline of the rocks and plants along its far edge instead of a straight cut. ` +
            `In Layer 0, rebuild the ground under this area so it continues naturally.`
          : `Layer ${i + 1}: only ${e.description}, on a fully transparent background.`,
      ),
    ].join("\n");

    // The response also carries tens of MB of "thought" signatures: never pass it to the browser.
    const res = await geminiPost<Interaction>(
      "interactions",
      {
        model: MODEL,
        input: [
          { type: "image", mime_type: image.mime, data: image.data.toString("base64") },
          { type: "text", text: prompt },
        ],
        generation_config: { thinking_level: "high" },
        // Don't set background: "transparent": it would make Layer 0 transparent too.
        response_format: {
          type: "image",
          aspect_ratio: closestRatio(image.width, image.height),
          mime_type: "image/png",
          image_size: options.imageSize ?? "2K",
        },
      },
      signal,
      { "Api-Revision": API_REVISION },
    );

    const blocks = (res.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []);
    const images = blocks.filter((b) => b.type === "image" && b.data).map((b) => Buffer.from(b.data!, "base64"));
    if (images.length < 2) {
      const text = blocks.map((b) => b.text ?? "").join(" ").trim();
      throw new PipelineError(
        "refused",
        images.length === 0 ? "The model didn't return any layers for this image." : "The model returned only one layer.",
        422,
        text || `status: ${res.status ?? "unknown"}`,
      );
    }
    return images;
  },
};
