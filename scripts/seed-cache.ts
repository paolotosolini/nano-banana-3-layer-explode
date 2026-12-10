/**
 * Put an existing test-layers run into the server cache, so uploading the same
 * photo returns those layers without another paid call.
 *
 *   npm run seed -- <original image> <scratch run dir> "Name 1, Name 2, ..."
 *
 * Names are for layers 1..n (layer 0 is always "Background").
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { hashUpload, saveLayerSet } from "../server/cache";
import { normalize } from "../server/pipeline/normalize";

const [file, runDir, namesArg = ""] = process.argv.slice(2);
if (!file || !runDir) {
  console.error('Usage: npm run seed -- <image> <scratch run dir> "Name 1, Name 2"');
  process.exit(1);
}
const upload = await readFile(file);
const hash = hashUpload(upload);
const source = await normalize(upload);
const files = (await readdir(runDir)).filter((f) => /^layer_\d+\.png$/.test(f)).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));
const names = namesArg.split(",").map((s) => s.trim()).filter(Boolean);
const n = files.length;
const set = await saveLayerSet(
  hash,
  source,
  await Promise.all(
    files.map(async (f, i) => ({
      png: await readFile(join(runDir, f)),
      name: i === 0 ? "Background" : (names[i - 1] ?? `Layer ${i}`),
      suggestedDepth: n > 1 ? i / (n - 1) : 0,
    })),
  ),
  "gemini-nano-banana-3/native (seeded)",
);
console.log(`Seeded cache/${hash}/ with ${set.layers.length} layers:`);
for (const l of set.layers) console.log(`  ${l.order} ${l.name.padEnd(22)} bbox ${JSON.stringify(l.bbox)}`);
