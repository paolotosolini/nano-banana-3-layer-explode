/**
 * Run only the (cheap) analysis step on an image and print the elements it
 * would ask Nano Banana 3 to separate. No layer call is made.
 *
 *   npm run analyze -- <image>
 */
import { readFile } from "node:fs/promises";
import { analyzeElements } from "../server/pipeline/analyze";
import { normalize } from "../server/pipeline/normalize";
import { PANO_ANALYSIS_NOTES, isEquirect, quietestColumn, readPanorama, uprightSize } from "../server/pipeline/panorama";
import { env } from "../server/env";

const file = process.argv[2];
if (!file) {
  console.error("Usage: npm run analyze -- <image>");
  process.exit(1);
}
const upload = await readFile(file);
const { width, height } = await uprightSize(upload);
// Panoramas are analyzed as the pipeline does: unwrapped 2:1, with element boxes.
const pano = isEquirect(width, height) ? await readPanorama(upload, env.panoSize) : null;
const image = pano ? pano.pano : await normalize(upload);
const { elements, spans } = await analyzeElements(image, AbortSignal.timeout(60_000), {
  notes: pano ? PANO_ANALYSIS_NOTES : [],
  panorama: !!pano,
});
const seam = pano ? (await quietestColumn(pano.rgb, pano.panoW, pano.panoH, pano.canvasW - pano.panoW, spans)) / pano.panoW : 0;
console.log(`${file} (${image.width}x${image.height}${pano ? `, 360°, seam at ${seam.toFixed(3)}` : ""}), far to near:`);
if (spans) console.log("  element spans:", spans.map((s) => `x ${s.x0.toFixed(2)}-${s.x1.toFixed(2)} y ${s.y0.toFixed(2)}-${s.y1.toFixed(2)}`).join("  "));
for (const e of elements) console.log(`  ${e.depth.toFixed(2)}  ${e.kind.padEnd(6)}  ${e.name}: ${e.description}`);
