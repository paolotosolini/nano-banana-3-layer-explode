import type { ApiError, LayerSet } from "../shared/layers";
import { ApiFailure, fetchHealth, fetchLayerSet, fetchRecent, requestLayers } from "./api";
import { type EditState, defaultState, loadState, reorder, saveState } from "./layerState";
import { LayerPanel } from "./ui/LayerPanel";
import { ParallaxInput } from "./viewer/ParallaxInput";
import { Viewer, type ViewMode } from "./viewer/Viewer";
import { makeZip } from "./zip";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const viewer = new Viewer($("stage"));
if (import.meta.env.DEV) Object.assign(window, { viewer }); // for console debugging
const panel = $<HTMLElement>("panel");
const fileInput = $<HTMLInputElement>("file-input");
const frontBtn = $<HTMLButtonElement>("view-front");
const explodedBtn = $<HTMLButtonElement>("view-exploded");
const empty = $<HTMLElement>("empty");

const ACCEPTED = ["image/jpeg", "image/png", "image/webp"];
const PANEL_INSET = 312;

// ---------- status & errors ----------

let timer = 0;
/** startedAt: epoch ms the job began (lets a reloaded page keep counting from the real start). */
function showStatus(text: string, withTimer = false, startedAt = Date.now()) {
  $("status").hidden = false;
  $("status-text").textContent = text;
  if (withTimer && !timer) {
    const tick = () => ($("status-time").textContent = `${Math.round((Date.now() - startedAt) / 1000)} s`);
    tick();
    timer = window.setInterval(tick, 1000);
  }
}
function hideStatus() {
  $("status").hidden = true;
  window.clearInterval(timer);
  timer = 0;
  $("status-time").textContent = "";
}

const ERROR_TITLES: Record<ApiError["kind"], string> = {
  no_key: "No API key",
  bad_key: "API key rejected",
  quota: "Quota exceeded",
  refused: "The model refused",
  timeout: "Timed out",
  bad_input: "Can't use this image",
  model_unavailable: "Model unavailable",
  upstream: "Something went wrong",
};
function showError(e: ApiError) {
  $("error").hidden = false;
  $("error-title").textContent = ERROR_TITLES[e.kind] ?? "Error";
  $("error-message").textContent = e.message;
  $("error-detail").textContent = e.detail ?? "";
}
$("error-close").addEventListener("click", () => ($("error").hidden = true));

// ---------- view toggle ----------

function reflectMode(mode: ViewMode) {
  frontBtn.classList.toggle("active", mode === "front");
  explodedBtn.classList.toggle("active", mode === "exploded");
  document.body.dataset.mode = mode;
}
viewer.onModeChange = reflectMode;
frontBtn.addEventListener("click", () => viewer.setMode("front"));
explodedBtn.addEventListener("click", () => viewer.setMode("exploded"));
window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (e.key === "f" || e.key === "F") viewer.setMode("front");
  if (e.key === "e" || e.key === "E") viewer.setMode("exploded");
  if (e.key === " ") {
    e.preventDefault();
    viewer.setMode(viewer.getMode() === "front" ? "exploded" : "front");
  }
});

// ---------- parallax ----------

const parallaxInput = new ParallaxInput(
  (x, y) => viewer.setParallaxTarget(x, y),
  () => {
    const inset = panel.hidden ? 0 : PANEL_INSET;
    return new DOMRect(0, 0, Math.max(200, window.innerWidth - inset), window.innerHeight);
  },
);

const PARALLAX_KEY = "layer-explode:parallax";
const parallaxSlider = $<HTMLInputElement>("parallax");
const parallaxValue = $<HTMLOutputElement>("parallax-value");
function setParallaxStrength(v: number, save = true) {
  parallaxSlider.value = String(v);
  parallaxValue.textContent = `${v.toFixed(2)}×`;
  viewer.setParallaxStrength(v);
  if (save) localStorage.setItem(PARALLAX_KEY, String(v));
}
setParallaxStrength(Number(localStorage.getItem(PARALLAX_KEY) ?? 1) || 0, false);
parallaxSlider.addEventListener("input", () => setParallaxStrength(Number(parallaxSlider.value)));
parallaxSlider.addEventListener("dblclick", () => setParallaxStrength(1));

const tiltBtn = $<HTMLButtonElement>("tilt-btn");
let tiltOn = false;
tiltBtn.hidden = !ParallaxInput.tiltAvailable();
tiltBtn.addEventListener("click", async () => {
  if (tiltOn) {
    parallaxInput.disableTilt();
    tiltOn = false;
  } else {
    tiltOn = await parallaxInput.enableTilt();
    if (!tiltOn) showError({ kind: "bad_input", message: "Motion access was not allowed, so tilt can't be used." });
  }
  tiltBtn.textContent = tiltOn ? "Stop phone tilt" : "Use phone tilt";
});

// ---------- layer controls ----------

const layerPanel = new LayerPanel(panel);
let current: { set: LayerSet; state: EditState } | null = null;

let saveTimer = 0;
function persist() {
  if (!current) return;
  const { set, state } = current;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => saveState(set.hash, state), 250);
}

/** Push the whole edit state to the viewer and the panel. */
function applyState(renderList = true) {
  if (!current) return;
  const { set, state } = current;
  viewer.setSpread(state.spread);
  for (const l of state.layers) {
    viewer.setLayerDepth(l.id, l.depth);
    viewer.setLayerVisible(l.id, l.visible);
  }
  layerPanel.setSpread(state.spread);
  if (renderList) layerPanel.render(state.layers, set.width / set.height);
}

layerPanel.onSpread = (spread) => {
  if (!current) return;
  current.state.spread = spread;
  viewer.setSpread(spread);
  persist();
};
layerPanel.onDepth = (id, depth) => {
  const layer = current?.state.layers.find((l) => l.id === id);
  if (!layer) return;
  layer.depth = depth;
  viewer.setLayerDepth(id, depth);
  persist();
};
layerPanel.onVisible = (id, visible) => {
  const layer = current?.state.layers.find((l) => l.id === id);
  if (!layer) return;
  layer.visible = visible;
  viewer.setLayerVisible(id, visible);
  persist();
};
layerPanel.onReorder = (ids) => {
  if (!current) return;
  current.state = reorder(current.state, ids);
  applyState();
  persist();
};
layerPanel.onReset = () => {
  if (!current) return;
  const fresh = defaultState(current.set);
  // Keep visibility and spread; reset order and depths.
  const visible = new Map(current.state.layers.map((l) => [l.id, l.visible]));
  current.state = {
    spread: current.state.spread,
    layers: fresh.layers.map((l) => ({ ...l, visible: visible.get(l.id) ?? true })),
  };
  applyState();
  persist();
};
layerPanel.onExport = () => void exportZip();
layerPanel.onHighlight = (id) => viewer.setHighlight(id);

async function exportZip() {
  if (!current) return;
  const { set, state } = current;
  layerPanel.setExporting(true);
  try {
    const pad = String(state.layers.length).length < 2 ? 2 : String(state.layers.length).length;
    const files = await Promise.all(
      state.layers.map(async (l, i) => {
        const res = await fetch(l.imageUrl);
        if (!res.ok) throw new Error(`Couldn't fetch ${l.name} (HTTP ${res.status})`);
        const slug = l.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "layer";
        return { name: `${String(i).padStart(pad, "0")}-${slug}.png`, data: new Uint8Array(await res.arrayBuffer()) };
      }),
    );
    const meta = {
      source: { width: set.width, height: set.height, hash: set.hash },
      note: "Layers are listed farthest first. depth: 0 = back of the stack, 1 = front.",
      spread: state.spread,
      layers: state.layers.map((l, i) => ({ file: files[i].name, name: l.name, depth: l.depth, visible: l.visible })),
    };
    files.push({ name: "layers.json", data: new TextEncoder().encode(JSON.stringify(meta, null, 2)) });
    const url = URL.createObjectURL(makeZip(files));
    const a = Object.assign(document.createElement("a"), { href: url, download: `layers-${set.hash}.zip` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    showError({ kind: "upstream", message: "Couldn't build the ZIP.", detail: String(err) });
  } finally {
    layerPanel.setExporting(false);
  }
}

// ---------- loading ----------

let busy = false;

async function show(set: LayerSet) {
  showStatus("Loading layers…");
  await viewer.load(set, (n, total) => showStatus(`Loading layers ${n}/${total}…`));
  hideStatus();
  empty.hidden = true;
  frontBtn.disabled = explodedBtn.disabled = false;
  document.body.dataset.projection = set.projection;
  current = { set, state: loadState(set) };
  syncPanel();
  applyState();
  shownHash = set.hash;
  history.replaceState(null, "", `#${set.hash}`);
}

async function handleFile(file: File) {
  if (busy) return;
  $("error").hidden = true;
  if (!ACCEPTED.includes(file.type)) {
    showError({
      kind: "bad_input",
      message: `${file.name} isn't a JPEG, PNG or WebP. Export HEIC photos as JPEG first.`,
    });
    return;
  }
  busy = true;
  try {
    showStatus("Uploading…", true);
    const set = await requestLayers(
      file,
      (_stage, message) => showStatus(message, true),
      // Put the hash in the URL right away: if the page reloads mid-job it reconnects.
      (hash) => history.replaceState(null, "", `#${hash}`),
    );
    hideStatus();
    await show(set);
  } catch (err) {
    hideStatus();
    showError(err instanceof ApiFailure ? err.error : { kind: "upstream", message: String(err) });
  } finally {
    busy = false;
  }
}

$("upload-btn").addEventListener("click", () => fileInput.click());
$("empty-drop").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (file) void handleFile(file);
});

// Drag and drop anywhere on the page.
let dragDepth = 0;
const overlay = $("drop-overlay");
window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  dragDepth++;
  overlay.hidden = false;
});
window.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    overlay.hidden = true;
  }
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  const file = e.dataTransfer?.files[0];
  if (file) void handleFile(file);
});

// ---------- recent images ----------

const recentBtn = $<HTMLButtonElement>("recent-btn");
const recentPop = $<HTMLElement>("recent-pop");

async function renderRecent(container: HTMLElement): Promise<number> {
  const entries = await fetchRecent();
  const list = container.querySelector("ul")!;
  list.replaceChildren(
    ...entries.map((e) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "recent-item";
      btn.classList.toggle("current", e.hash === shownHash);
      const img = document.createElement("img");
      img.src = e.thumbUrl ?? "";
      img.alt = "";
      img.style.aspectRatio = `${e.width} / ${e.height}`;
      const text = document.createElement("span");
      text.className = "recent-text";
      const title = document.createElement("span");
      title.textContent = e.layerNames.filter((n) => n !== "Background").join(", ") || "Layers";
      const meta = document.createElement("span");
      meta.className = "muted small";
      meta.textContent = `${e.layerNames.length} layers · ${new Date(e.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;
      text.append(title, meta);
      btn.append(img, text);
      btn.addEventListener("click", () => {
        recentPop.hidden = true;
        recentBtn.setAttribute("aria-expanded", "false");
        location.hash = e.hash;
      });
      li.append(btn);
      return li;
    }),
  );
  if (entries.length === 0) {
    const li = document.createElement("li");
    li.className = "muted small recent-empty";
    li.textContent = "Nothing yet: upload an image to get started.";
    list.append(li);
  }
  return entries.length;
}

recentBtn.addEventListener("click", async (e) => {
  e.stopPropagation();
  if (!recentPop.hidden) {
    recentPop.hidden = true;
    recentBtn.setAttribute("aria-expanded", "false");
    return;
  }
  await renderRecent(recentPop);
  recentPop.hidden = false;
  recentBtn.setAttribute("aria-expanded", "true");
});
document.addEventListener("click", (e) => {
  if (!recentPop.hidden && !recentPop.contains(e.target as Node)) {
    recentPop.hidden = true;
    recentBtn.setAttribute("aria-expanded", "false");
  }
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !recentPop.hidden) {
    recentPop.hidden = true;
    recentBtn.setAttribute("aria-expanded", "false");
  }
});

// ---------- panel collapse ----------

const panelShow = $<HTMLButtonElement>("panel-show");
const PANEL_KEY = "layer-explode:panel-collapsed";
let panelCollapsed = localStorage.getItem(PANEL_KEY) === "1" || window.innerWidth < 760;
function syncPanel() {
  const hasLayers = current !== null;
  panel.hidden = !hasLayers || panelCollapsed;
  panelShow.hidden = !hasLayers || !panelCollapsed;
  viewer.setRightInset(panel.hidden ? 0 : PANEL_INSET);
}
function setPanelCollapsed(collapsed: boolean) {
  panelCollapsed = collapsed;
  localStorage.setItem(PANEL_KEY, collapsed ? "1" : "0");
  syncPanel();
}
$("panel-hide").addEventListener("click", () => setPanelCollapsed(true));
panelShow.addEventListener("click", () => setPanelCollapsed(false));

// ---------- startup ----------

void (async () => {
  const health = await fetchHealth();
  if (!health) showError({ kind: "upstream", message: "Can't reach the local API server. Is `npm run dev` running?" });
  else if (!health.keyConfigured) showError({ kind: "no_key", message: "Add GEMINI_API_KEY to .env and restart the server." });

  await loadFromHash();
  if (!current && (await renderRecent($("empty-recent"))) > 0) $("empty-recent").hidden = false;
})();

/**
 * #<hash> in the URL reopens a cached layer set without uploading again, or
 * reconnects to a job that is still running.
 */
let shownHash = "";
async function loadFromHash() {
  const hash = location.hash.slice(1);
  if (!/^[a-f0-9]{16}$/.test(hash) || hash === shownHash || busy) return;
  busy = true;
  try {
    const set = await fetchLayerSet(hash, (job) => showStatus(job.message, true, job.startedAt));
    hideStatus();
    await show(set);
  } catch (err) {
    hideStatus();
    showError(err instanceof ApiFailure ? err.error : { kind: "upstream", message: String(err) });
  } finally {
    busy = false;
  }
}
window.addEventListener("hashchange", () => {
  // Back/forward to the bare URL returns to the start screen.
  if (!location.hash && current) goHome(false);
  else void loadFromHash();
});

// ---------- home ----------

/** Back to the start screen. Cached layer sets stay in Recent. */
function goHome(addHistory = true) {
  if (busy) return; // an upload is running: its result is on the way
  viewer.unload();
  current = null;
  shownHash = "";
  delete document.body.dataset.projection;
  frontBtn.disabled = explodedBtn.disabled = true;
  syncPanel();
  $("error").hidden = true;
  empty.hidden = false;
  if (addHistory) history.pushState(null, "", location.pathname + location.search);
  void renderRecent($("empty-recent")).then((n) => ($("empty-recent").hidden = n === 0));
}
$("home").addEventListener("click", () => goHome());
