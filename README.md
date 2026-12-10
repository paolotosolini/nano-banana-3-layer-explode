# Layer Explode for Nano Banana 3

**Turn any photo or 360° panorama into explorable 3D layers with Nano Banana 3.**

[![Demo: a photo split into layers, explored in 3D](docs/demo.webp)](docs/demo.mp4)

*14-second demo. Click it for the full video ([docs/demo.mp4](docs/demo.mp4)).*

Upload an image. Google's Nano Banana 3 (`gemini-nano-banana-3`) separates it into depth layers: a cleaned-up background with the removed objects filled in, plus one transparent layer per object. The layers then appear in a Three.js scene you can take apart, rearrange and look around in.

## What it does

- **Exploded view:** the layers spread apart in depth like a deck of cards. Orbit, zoom and pan around them.
- **Front view with parallax:** the stack looks exactly like your photo. Move the mouse (or use the arrow keys / WASD, or tilt your phone) and nearer layers shift more than farther ones, giving the photo depth.
- **360° panoramas:** 2:1 equirectangular photos become nested spheres. Look around from inside with parallax, or back out to see the layers as bowls inside each other.
- **Edit the stack:** change each layer's depth, hide layers, drag to reorder. Your edits are saved per image.
- **Export:** download every layer as a full-resolution PNG in a ZIP, with a `layers.json` describing them.
- **Pay once per image:** results are cached on disk by image hash. Reopening an image from **Recent** is free.
- **Your key stays on your machine:** a small local server makes the API calls. The browser never sees the key.

![Exploded view: six layers of a desert gas station, with the layer panel on the right](docs/screenshot-exploded.webp)

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer and a Gemini API key on a **paid tier** (free-tier keys are refused for this model).

```bash
npm install
cp .env.example .env      # then put your key after GEMINI_API_KEY=
npm start                 # open http://localhost:8787
```

Drop an image on the page. Layers take about a minute for a photo and about 4 minutes for a 360° panorama.

## Using it

1. Drop an image on the page, or click **Upload** (JPEG, PNG or WebP; export HEIC as JPEG first). If the page reloads while layers are being made, it reconnects to the running job.
2. The result opens in front view, then explodes.
   - **Front / Exploded** in the top bar switch views. The keys **F**, **E** and **Space** do the same.
   - **Layer Explode** (top left) goes back to the start screen. **Recent** reopens earlier results without uploading again. Each result also has its own URL (`#<hash>`).
3. Side panel:
   - **Spread:** how far apart the layers are in the exploded view.
   - **Parallax:** strength of the front-view effect. Double-click either slider to reset it.
   - **Layers**, nearest first: depth slider, show/hide, and drag the ⠿ handle to reorder. Hovering a row highlights its layer.
   - **Reset depths:** restores the original order and spacing.
   - **Download layers (ZIP):** full-resolution PNGs plus `layers.json` with names, depths and visibility.
   - **»** hides the panel; **Layers** brings it back.

## 360° panoramas

Upload a 2:1 equirectangular photo (most 360 cameras export these) and it is handled as a panorama automatically.

- **Front view:** you stand at the center. Drag to look around, scroll to zoom. The mouse, arrow keys or WASD move you slightly off center for parallax, while the background straight ahead stays still.
- **Exploded view:** the camera backs out of the spheres. Each layer shows as an open bowl (the half facing away from you), nested inside the background. Orbit to see the other side.

How the pipeline handles panoramas (`server/pipeline/panorama.ts`):

- Nano Banana 3 has no 2:1 output, so the panorama is sent "wrapped" to 21:9: the full 360° plus a strip that repeats its beginning. The model sees the scene continue across the left/right edge.
- That repeated strip is placed where no element is (the analysis step returns a box per element) and there is little detail.
- Afterwards the two copies of the strip are crossfaded and the rotation undone, giving seamless 2:1 layers.
- Panoramas use the 4K tier (5248×2624 layers). Set `PANO_SIZE=2K` in `.env` for faster, smaller (2624×1312) results.

## Limitations

- **Paid key only.** Each new image is one Nano Banana 3 call plus one small text-model call.
- **Results vary between runs.** The same photo can be split differently (for example a group of people as one layer, or one layer per person).
- **Small background details can change.** The model sometimes removes small distant people or passers-by from the background, even though the prompt asks it to keep them.
- **Ground shadows** tend to be dropped. The prompt asks to keep cast shadows in the background layer.
- **Near Ground** layers (rocks or shrubs close to the camera) can have a nearly straight cut where the ground continues into the distance. It only shows with very large depth or spread changes.
- **360° exploded view:** things on the half of a sphere facing you are hidden until you orbit around to them.
- **Speed:** about 70 seconds per photo, about 4 minutes per 4K panorama.

## Commands

| Command | What it does |
| --- | --- |
| `npm start` | Builds the page and serves everything from one server: open http://localhost:8787 |
| `npm run dev` | Development: Vite on http://localhost:5173 (hot reload) plus the API server on 8787 |
| `npm run dev:server:watch` | API server that restarts when server files change (see Notes) |
| `npm run typecheck` | TypeScript check |
| `npm run analyze -- <image>` | Only the cheap analysis step: prints the elements it would separate, no layer call |
| `npm run test-layers -- <image> [--layers 4] [--elements "a, b"]` | One raw API call; saves everything to `scratch/` |
| `npm run seed -- <image> <scratch run dir> "Name 1, Name 2"` | Puts a `test-layers` run into the cache |

## How it works

```
upload ─▶ normalize ─▶ analyze ─▶ decompose ─▶ cache/<hash>/ ─▶ FlatRenderer / SphereRenderer
          (sharp)      (text model) (Nano Banana 3)
```

- **Normalize** (`server/pipeline/normalize.ts`): applies the EXIF rotation, caps the long edge at 2048 px and re-encodes as JPEG. Phone photos are stored sideways; without this the model gets the wrong aspect ratio and the layers don't line up.
- **Analyze** (`server/pipeline/analyze.ts`): a fast text model (`GEMINI_TEXT_MODEL`, default `gemini-flash-latest`) lists 2 to 5 foreground elements, far to near. The layer call returns images only, with no names, so this step supplies both the names and the precise prompt wording.
  - Each element is an `object` or `ground`.
  - When the lower part of the photo has textured ground clearly closer than the middle distance (rocks, shrubs, grass), the analysis adds one **Near Ground** element, so it moves with the parallax instead of staying stuck to the background.
- **Decompose** (`server/pipeline/nanoBanana.ts`): one call to the Interactions API (`POST v1beta/interactions`) returns every layer in order:
  - Layer 0 is the background, with the removed elements filled in.
  - The other layers are full-canvas transparent PNGs at their original positions.
  - Any other way of producing layers (for example one call per element) can implement the same `LayerProvider` interface.
- **Cache** (`server/cache.ts`): results are stored by the upload's hash in `cache/`. Each result holds PNGs for export, WebP copies for the 3D view (about 20 times smaller), thumbnails and a `manifest.json`.
- **API** (`server/index.ts`):
  - `POST /api/layers` takes multipart field `image` and returns the layer set. With `Accept: application/x-ndjson` it streams progress first.
  - `GET /api/layers/:hash` returns a layer set, or 202 while it's still being made.
  - `GET /api/layers` lists recent results.
- **Viewer** (`src/viewer/`): `Viewer` owns the camera, the view transitions and the parallax. It draws through the `LayerRenderer` interface: `FlatRenderer` uses textured planes for photos, `SphereRenderer` nested spheres for 360° panoramas.

**Errors:** the UI tells these apart: missing key, rejected key, quota (including "this model needs a paid tier"), model refused, timeout, unusable image, and network or server problems. The server log shows Gemini's raw message.

**Built with:** [Three.js](https://threejs.org), [Vite](https://vite.dev), TypeScript, [Hono](https://hono.dev) and [sharp](https://sharp.pixelplumbing.com).

## Notes

- **The API server doesn't auto-restart by default.** Some systems (cloud sync, backup or indexing tools) touch file metadata across a project folder. A file watcher treats that as an edit and restarts the server, which cuts off a paid call in progress. `npm run dev` therefore runs the server without watching; use `npm run dev:server:watch` if you want restarts.
- Changing a prompt bumps `PIPELINE_VERSION` in `server/cache.ts`. Uploading an older image then counts as new (and costs a call); earlier results stay reachable from **Recent**.

## License

[MIT](LICENSE): free to use, copy, change and share.
