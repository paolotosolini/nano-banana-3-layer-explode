/** Types shared by the API server and the browser. */

/** "flat" = ordinary photo (phase 1). "equirect" = 2:1 360° panorama (phase 2). */
export type Projection = "flat" | "equirect";

export interface LayerInfo {
  id: string;
  name: string;
  /** Full-canvas PNG with alpha, same size as the source (used for export). */
  imageUrl: string;
  /** Lighter WebP copy of imageUrl for the 3D view. */
  textureUrl?: string;
  thumbUrl: string;
  /** 0 = farthest back (the filled-in background). */
  order: number;
  /** Bounds of the visible pixels, normalized 0..1 from the top-left. */
  bbox?: { x: number; y: number; w: number; h: number };
  /** 0 = far, 1 = near, as estimated by the analysis step. */
  suggestedDepth?: number;
}

export interface LayerSet {
  hash: string;
  width: number;
  height: number;
  projection: Projection;
  provider: string;
  createdAt: string;
  /** Small preview of the source photo (for the recent list). */
  thumbUrl?: string;
  layers: LayerInfo[];
}

/** One entry of GET /api/layers (recent results, newest first). */
export interface RecentEntry {
  hash: string;
  createdAt: string;
  width: number;
  height: number;
  thumbUrl?: string;
  layerNames: string[];
}

export type ErrorKind =
  | "no_key"
  | "bad_key"
  | "quota"
  | "refused"
  | "timeout"
  | "bad_input"
  | "model_unavailable"
  | "upstream";

export interface ApiError {
  kind: ErrorKind;
  message: string;
  /** Raw upstream message, for the details line. */
  detail?: string;
}

/** GET /api/layers/:hash answers 202 with this while the layers are still being made. */
export interface PendingJob {
  pending: true;
  stage: Stage;
  message: string;
  startedAt: number;
}

export type Stage = "cached" | "preparing" | "analyzing" | "separating" | "saving";

/** Lines of the NDJSON stream returned by POST /api/layers with Accept: application/x-ndjson. */
export type ProgressEvent =
  | { type: "accepted"; hash: string }
  | { type: "stage"; stage: Stage; message: string }
  | { type: "result"; result: LayerSet }
  | { type: "error"; error: ApiError };
