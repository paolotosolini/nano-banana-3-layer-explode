# Layer Explode Viewer

[![Demo: a photo split into layers, explored in 3D](docs/demo.webp)](docs/demo.mp4)

*14-second demo. Click it for the full video ([docs/demo.mp4](docs/demo.mp4)).*

Upload a photo. Nano Banana 3 (`gemini-nano-banana-3`) splits it into layers. You then explore those layers in 3D:

- **Exploded view:** layers spread apart in depth. Drag to orbit, scroll to zoom, right-drag to pan.
- **Front view:** the stack looks exactly like the original. Moving the mouse (or arrow keys / WASD, or phone tilt) moves the camera a little, and nearer layers shift more than farther ones.

It handles flat photos and 360° equirectangular panoramas (see below).

![Exploded view: six layers of a desert gas station, with the layer panel on the right](docs/screenshot-exploded.webp)

## Setup

You need Node 20 or newer and a Gemini API key on a **paid tier**. A free-tier key is refused for this model with "limit: 0 requests per day".

```bash
npm install
cp .env.example .env      # then put your key after GEMINI_API_KEY=
```

The key lives only in `.env`, which only the local server reads. The browser never sees it, and `.env` is git-ignored.

## Run

| Command | What it does |
| --- | --- |
| `npm start` | Builds the page and serves everything from one server: open http://localhost:8787 |
| `npm run dev` | Development: Vite on http://localhost:5173 (hot reload) plus the API server on 8787 |
| `npm run dev:server:watch` | API server that restarts when server files change (see the note below) |
| `npm run typecheck` | TypeScript check |
| `npm run analyze -- <image>` | Only the cheap analysis step: prints the elements it would separate, no layer call |
| `npm run test-layers -- <image> [--layers 4] [--elements "a, b"]` | One raw API call; saves everything to `scratch/` |
| `npm run seed -- <image> <scratch run dir> "Name 1, Name 2"` | Puts a `test-layers` run into the cache |

## Using it

1. Drop an image on the page, or click **Upload** (JPEG, PNG or WebP; export HEIC as JPEG first). Making the layers takes about a minute. If the page reloads meanwhile, it reconnects to the running job.
2. The result opens in front view, then explodes.
   - **Front / Exploded** in the top bar switch views. The keys **F**, **E** and **Space** do the same.
   - **Recent** reopens earlier results without uploading again. Each result also has its own URL (`#<hash>`).
3. Side panel:
   - **Spread:** how far apart the layers are in the exploded view.
   - **Parallax:** front-view effect strength. Double-click either slider to reset it.
   - **Layers**, nearest first: depth slider, show/hide, and drag the ⠿ handle to reorder. Hovering a row highlights its frame.
   - **Reset depths:** restores the original order and spacing.
   - **Download layers (ZIP):** full-resolution PNGs plus `layers.json` with names, depths and visibility.
   - **»** hides the panel; **Layers** brings it back.

Your edits (spread, order, depths, visibility) are saved in the browser, per image.

## How it works

```
upload ─▶ normalize ─▶ analyze ─▶ decompose ─▶ cache/<hash>/ ─▶ FlatRenderer
          (sharp)      (text model) (Nano Banana 3)
```

- **Normalize** (`server/pipeline/normalize.ts`): applies the EXIF rotation, caps the long edge at 2048 px and re-encodes as JPEG. Phone photos are stored sideways; without this the model gets the wrong aspect ratio and the layers don't line up.
- **Analyze** (`server/pipeline/analyze.ts`): a fast text model (`GEMINI_TEXT_MODEL`, default `gemini-flash-latest`) lists 2 to 5 foreground elements, far to near. The layer call returns images only, with no names, so this step supplies both the names and the precise prompt wording.
  - Each element is an `object` or `ground`.
  - When the lower part of the photo has textured ground clearly closer than the middle distance (rocks, shrubs, grass), the analysis adds one **Near Ground** element. It then moves with the parallax instead of staying stuck to the background.
  - Plain near ground (bare sand, a smooth floor) gets no ground layer.
- **Decompose** (`server/pipeline/nanoBanana.ts`): one call to the Interactions API (`POST v1beta/interactions`) returns every layer in order:
  - Layer 0 is the background, with the removed elements filled in.
  - The other layers are full-canvas transparent PNGs at their original positions.
  - Any other way of producing layers (for example one call per element) can implement the same `LayerProvider` interface.
- **Cache** (`server/cache.ts`): results are stored by the upload's hash in `cache/`, so the same image is never paid for twice. Each result holds:
  - PNGs for export,
  - WebP copies for the 3D view (about 20 times smaller),
  - thumbnails,
  - a `manifest.json`.
- **API** (`server/index.ts`):
  - `POST /api/layers` takes multipart field `image` and returns the layer set. With `Accept: application/x-ndjson` it streams progress first.
  - `GET /api/layers/:hash` returns a layer set, or 202 while it's still being made.
  - `GET /api/layers` lists recent results.
- **Viewer** (`src/viewer/`): `Viewer` owns the camera, the view transitions and the parallax. It draws through the `LayerRenderer` interface. `FlatRenderer` uses textured planes for photos; `SphereRenderer` uses nested spheres for 360° panoramas.

### Errors

The UI tells these apart: missing key, rejected key, quota (including "this model needs a paid tier"), model refused, timeout (5 minutes), unusable image, and network or server problems. The server log shows Gemini's raw message.

### Cost

Each new image costs one Nano Banana 3 call (about 70 seconds for a photo, about 4 minutes for a 4K panorama) plus one small text-model call. Anything in `cache/` is free to reopen.

## Notes

- **Why the API server doesn't auto-restart by default:** on this Mac, something occasionally updates file metadata across the project folder. A file watcher treats that as an edit and restarts the server, which cuts off an in-progress (paid) call. `npm run dev` therefore runs the server without watching.
- **Ground shadows:** the model tends to drop them. The prompt asks it to keep cast shadows in the background layer.
- **Near Ground** layers cut across continuous surfaces (a path running into the distance) with a nearly straight edge. Layer 0 continues the surface underneath, so the cut doesn't open a gap at normal parallax strength. With very large depth or spread changes, the cut can show.
- Changing a prompt bumps `PIPELINE_VERSION` in `server/cache.ts`. Uploading an older image then counts as new (and costs a call); earlier results stay reachable from **Recent**.

## 360° panoramas

Upload a 2:1 equirectangular photo (most 360 cameras export these) and it is handled as a panorama.

**Pipeline** (`server/pipeline/panorama.ts`):
- Nano Banana 3 has no 2:1 output, so the panorama is sent "wrapped" to 21:9: the full 360° plus a strip that repeats its beginning. The model sees the scene continue across the edge.
- That repeated strip is placed where no element is (the naming step returns a box per element) and there is little detail.
- Afterwards the two copies of the strip are crossfaded and the rotation undone, giving 2:1 layers.
- Panoramas use the 4K tier (5248×2624 layers) and take about 4 minutes. Set `PANO_SIZE=2K` in `.env` for faster, smaller (2624×1312) results.

**Viewer** (`src/viewer/SphereRenderer.ts`):
- Each layer is a sphere around the camera; nearer layers are smaller spheres.
- Front view: you are at the center. Drag to look around, scroll to zoom. The mouse, arrow keys or WASD move you slightly off center for parallax, with the background straight ahead kept still.
- Exploded view: the camera backs out of the spheres. Only their inside faces are drawn, so each shows as an open bowl (the half facing away from you), nested inside the background. Orbit to see the other side: things on the near half of a shell are hidden until you do.
