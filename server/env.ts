import "dotenv/config";
import { resolve } from "node:path";

export const env = {
  key: process.env.GEMINI_API_KEY?.trim() ?? "",
  textModel: process.env.GEMINI_TEXT_MODEL?.trim() || "gemini-flash-latest",
  port: Number(process.env.API_PORT || 8787),
  cacheDir: resolve(process.env.CACHE_DIR || "cache"),
  /** Output tier for 360° panoramas: 4K gives a 5248x2624 panorama, 2K only 2624x1312. */
  panoSize: (process.env.PANO_SIZE === "2K" ? "2K" : "4K") as "2K" | "4K",
};
