/** A source image ready to send: upright (EXIF applied), capped in size, JPEG. */
export interface SourceImage {
  data: Buffer;
  mime: "image/jpeg";
  width: number;
  height: number;
}

/** One element the analysis step found, far (0) to near (1). */
export interface ElementSpec {
  name: string;
  /** Precise wording for the image model, e.g. "the man in sunglasses holding a camera". */
  description: string;
  depth: number;
  /**
   * "object": a separate thing (person, tree, vehicle).
   * "ground": the near part of the ground with what lies on it (rocks, shrubs, grass);
   * the farther ground stays in the background layer.
   */
  kind: "object" | "ground";
}

/**
 * Turns an image into ordered full-canvas PNG layers.
 * Index 0 must be the background with every element removed and filled in;
 * index i (1..n) holds elements[i-1] on transparency.
 * The native Nano Banana 3 decomposition implements this today; a per-layer
 * fallback (one call per element) can implement the same interface.
 */
export interface DecomposeOptions {
  /** Extra sentences for the prompt (e.g. how a wrapped panorama is laid out). */
  notes?: string[];
  /** Output size tier; default "2K". */
  imageSize?: "2K" | "4K";
}

export interface LayerProvider {
  readonly id: string;
  decompose(image: SourceImage, elements: ElementSpec[], signal: AbortSignal, options?: DecomposeOptions): Promise<Buffer[]>;
}
