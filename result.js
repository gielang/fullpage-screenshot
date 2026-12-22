// Preview page: stitches captured slices into one image (split into parts if the
// page is taller than Chrome's canvas limits), lets you annotate it
// (blur, text, arrow, circle, box), then saves / copies the result.

const MAX_DIM = 32767;            // Chrome max canvas width/height
const MAX_AREA = 268435456;       // Chrome max canvas area (pixels)
const FOLDER = "FullPage Screenshots";

const $ = (id) => document.getElementById(id);
// Toast message at the bottom of the page.
let toastTimer = 0;
const status = (text, isError = false) => {
  const el = $("status");
  el.textContent = text;
  el.className = `show${isError ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = isError ? "error" : ""), isError ? 6000 : 3000);
};

// parts: [{ base, canvas, ctx, top, wrap }]
//   base   = clean stitched image (never modified, used for redraw / undo)
//   canvas = what you see and what gets saved (base + annotations)
let parts = [];
let pxScale = 1; // image pixels per CSS pixel of the original page
let baseName = "screenshot";

// ======================================================================
// Stitching
// ======================================================================

const loadImage = (src) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });

function makeBaseName(url) {
  let host = "page";
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch (_) {}
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${host}-${stamp}`.replace(/[^a-z0-9.\-_]/gi, "_");
}

// Colour of a pixel in an image (used to fill empty side areas in inner-scroll mode).
function sampleColor(img, x, y) {
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  const ctx = c.getContext("2d");
  ctx.drawImage(img, x, y, 1, 1, 0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r},${g},${b})`;
}

async function stitch({ meta, frames }) {
  const images = await Promise.all(frames.map((f) => loadImage(f.dataUrl)));
  const s = images[0].naturalWidth / meta.viewWidth; // devicePixelRatio × zoom
  const R = meta.region; // scrolling area inside the viewport (CSS px)

  // Fallback when CSS could not hide the captured area's own scrollbar: a strip on the right
  // (vertical bar) and at the bottom (horizontal bar) of every frame is left out. Frames were
  // taken with that much overlap, so no content is lost except what the bar covers on screen too.
  const sbR = Math.max(0, ...frames.map((f) => f.sbRight || 0));
  const sbB = Math.max(0, ...frames.map((f) => f.sbBottom || 0));

  // Size of the scrolled content, then add the non-scrolling parts around it.
  const contentW = Math.max(...frames.map((f) => f.x + R.width));
  const contentH = Math.max(...frames.map((f) => f.y + R.height - sbB));
  const cssW = meta.viewWidth - R.width + contentW;
  const cssH = meta.viewHeight - R.height + contentH;
  const bottomH = meta.viewHeight - R.top - R.height; // fixed area below scroller

  const W = Math.min(MAX_DIM, Math.round(cssW * s));
  const H = Math.round(cssH * s);
  const partH = Math.min(MAX_DIM, Math.floor(MAX_AREA / W));
  const bg = sampleColor(images[0], 1, images[0].naturalHeight - 2);
  const stripColor = sbR > 0 ? sampleColor(images[0], Math.max(0, Math.round((R.left + R.width - sbR) * s) - 3), Math.round((R.top + 2) * s)) : bg;
  const last = images[images.length - 1];

  const out = [];
  for (let top = 0; top < H; top += partH) {
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = Math.min(partH, H - top);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 1. First frame as-is: header, sidebars, and the top of the content.
    ctx.drawImage(images[0], 0, -top);

    // 2. Each frame's scrolling area, placed at its scroll offset. Frames after the first may
    //    have a band cropped at the top/bottom (a header or cookie bar that could not be hidden;
    //    the frames overlap by that much). The last frame keeps its bottom, so a bottom bar
    //    appears once, at the end.
    frames.forEach((f, i) => {
      const ct = i === 0 ? 0 : f.cropTop || 0;
      const cb = (i === 0 || i === frames.length - 1 ? 0 : f.cropBottom || 0) + sbB;
      const sy = Math.round((R.top + ct) * s);
      const h = Math.round((R.height - ct - cb) * s);
      const w = Math.round((R.width - sbR) * s);
      const dy = Math.round((R.top + f.y + ct) * s) - top;
      if (h <= 0 || dy + h <= 0 || dy >= canvas.height) return;
      ctx.drawImage(
        images[i],
        Math.round(R.left * s), sy, w, h,
        Math.round((R.left + f.x) * s), dy, w, h
      );
    });

    // Scrollbar fallback: cover the right strip (frame 0's bar is still there from step 1)
    // with the content's own edge colour.
    if (sbR > 0) {
      ctx.fillStyle = stripColor;
      ctx.fillRect(Math.round((R.left + contentW - sbR) * s), Math.round(R.top * s) - top, Math.ceil(sbR * s), Math.round(contentH * s));
    }

    // 3. Anything fixed below the scroller (e.g. a composer or status bar), from the last frame, in the
    //    scroller's columns only: beside them, frame 0 already shows the sidebars down to the bottom of
    //    the screen, and copying that strip again would repeat their last rows under the content.
    if (bottomH > 0) {
      const sy = Math.round((R.top + R.height) * s);
      const h = Math.round(bottomH * s);
      const sx = Math.round(R.left * s), w = Math.round(R.width * s);
      ctx.drawImage(last, sx, sy, w, h,
        sx, Math.round((R.top + contentH) * s) - top, w, h);
    }
    out.push({ base: canvas, top });
  }
  return { parts: out, W, H, scale: s };
}

// ======================================================================
// Annotations
// ======================================================================
// All coordinates are in image pixels, with y measured from the top of the
// WHOLE screenshot (so a shape can span two parts of a very long page).

let tool = "pointer";
let annotations = [];
let redoStack = [];
let draft = null;       // shape being dragged right now
let textBox = null;     // open text input, if any

const SIZES = {         // CSS px of the original page; multiplied by pxScale
  s: { line: 2, font: 16 },
  m: { line: 4, font: 24 },
  l: { line: 7, font: 36 },
};
const style = () => {
  const sz = SIZES[$("size").value] || SIZES.m;
  return {
    color: $("color").value,
    line: Math.max(1, Math.round(sz.line * pxScale)),
    font: Math.round(sz.font * pxScale),
    fill: $("fill").checked,
  };
};

const norm = (a) => ({
  x: Math.min(a.x1, a.x2), y: Math.min(a.y1, a.y2),
  w: Math.abs(a.x2 - a.x1), h: Math.abs(a.y2 - a.y1),
});

// Vertical extent of an annotation (used to decide which parts to redraw).
function yRange(a) {
  if (a.type === "text") return [a.y, a.y + a.font * 1.3 * (a.text.split("\n").length)];
  const pad = (a.line || 0) * 4 + 4;
  return [Math.min(a.y1, a.y2) - pad, Math.max(a.y1, a.y2) + pad];
}

const tmpCanvas = document.createElement("canvas");
const tmpCtx = tmpCanvas.getContext("2d");

function pixelate(p, x, y, w, h) {
  // Clip the region to this part (y is local to the part here).
  const x0 = Math.max(0, Math.floor(x)), x1 = Math.min(p.canvas.width, Math.ceil(x + w));
  const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(p.canvas.height, Math.ceil(y + h));
  if (x1 - x0 < 1 || y1 - y0 < 1) return;
  const block = Math.max(6, Math.round(9 * pxScale));
  const sw = Math.max(1, Math.ceil((x1 - x0) / block));
  const sh = Math.max(1, Math.ceil((y1 - y0) / block));
  tmpCanvas.width = sw;
  tmpCanvas.height = sh;
  tmpCtx.imageSmoothingEnabled = true;
  tmpCtx.drawImage(p.canvas, x0, y0, x1 - x0, y1 - y0, 0, 0, sw, sh);
  p.ctx.imageSmoothingEnabled = false;
  p.ctx.drawImage(tmpCanvas, 0, 0, sw, sh, x0, y0, x1 - x0, y1 - y0);
  p.ctx.imageSmoothingEnabled = true;
}

function drawArrow(ctx, a) {
  const { x1, y1, x2, y2, line, color } = a;
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const head = line * 4 + 10 * pxScale;
  // Stop the shaft short so it doesn't poke through the arrow tip.
  const sx = x2 - Math.cos(ang) * head * 0.8;
  const sy = y2 - Math.sin(ang) * head * 0.8;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = line;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(sx, sy);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 7), y2 - head * Math.sin(ang - Math.PI / 7));
  ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 7), y2 - head * Math.sin(ang + Math.PI / 7));
  ctx.closePath();
  ctx.fill();
}

function drawAnnotation(p, a) {
  const ctx = p.ctx;
  if (a.type === "blur") {
    const r = norm(a);
    if (a.preview) {
      ctx.save();
      ctx.translate(0, -p.top);
      ctx.setLineDash([8 * pxScale, 5 * pxScale]);
      ctx.lineWidth = Math.max(1, pxScale * 1.5);
      ctx.strokeStyle = "#673ce6";
      ctx.fillStyle = "rgba(103,60,230,.08)";
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.restore();
    } else {
      pixelate(p, r.x, r.y - p.top, r.w, r.h);
    }
    return;
  }

  ctx.save();
  ctx.translate(0, -p.top);
  ctx.strokeStyle = a.color;
  ctx.fillStyle = a.color;
  ctx.lineWidth = a.line;
  ctx.lineJoin = "round";

  if (a.type === "rect") {
    const r = norm(a);
    if (a.fill) ctx.fillRect(r.x, r.y, r.w, r.h);
    else ctx.strokeRect(r.x, r.y, r.w, r.h);
  } else if (a.type === "ellipse") {
    const r = norm(a);
    ctx.beginPath();
    ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(1, r.w / 2), Math.max(1, r.h / 2), 0, 0, Math.PI * 2);
    if (a.fill) ctx.fill();
    else ctx.stroke();
  } else if (a.type === "arrow") {
    drawArrow(ctx, a);
  } else if (a.type === "text") {
    ctx.font = `600 ${a.font}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textBaseline = "top";
    a.text.split("\n").forEach((line, i) => ctx.fillText(line, a.x, a.y + i * a.font * 1.2));
  }
  ctx.restore();
}

function renderPart(p) {
  p.ctx.drawImage(p.base, 0, 0);
  const list = draft ? [...annotations, draft] : annotations;
  for (const a of list) {
    const [y0, y1] = yRange(a);
    if (y1 >= p.top && y0 <= p.top + p.canvas.height) drawAnnotation(p, a);
  }
}

// Batch redraws to one per animation frame; only redraw parts in [y0, y1].
let pendingRange = null;
let rafId = 0;
function scheduleRender(range = [-Infinity, Infinity]) {
  pendingRange = pendingRange
    ? [Math.min(pendingRange[0], range[0]), Math.max(pendingRange[1], range[1])]
    : range;
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    const [y0, y1] = pendingRange;
    pendingRange = null;
    rafId = 0;
    for (const p of parts) {
      if (y1 >= p.top && y0 <= p.top + p.canvas.height) renderPart(p);
    }
  });
}

function updateHistoryButtons() {
  $("undo").disabled = annotations.length === 0;
  $("redo").disabled = redoStack.length === 0;
  $("clear").disabled = annotations.length === 0;
}

function commit(a) {
  annotations.push(a);
  redoStack = [];
  updateHistoryButtons();
  scheduleRender(yRange(a));
}

function undo() {
  closeTextBox(true);
  const a = annotations.pop();
  if (!a) return;
  redoStack.push(a);
  updateHistoryButtons();
  scheduleRender(yRange(a));
}

function redo() {
  const a = redoStack.pop();
  if (!a) return;
  annotations.push(a);
  updateHistoryButtons();
  scheduleRender(yRange(a));
}

function clearAll() {
  closeTextBox(false);
  if (!annotations.length) return;
  redoStack = [...annotations].reverse();
  annotations = [];
  updateHistoryButtons();
  scheduleRender();
}

function setTool(t) {
  closeTextBox(true);
  tool = t;
  document.querySelectorAll(".tool").forEach((b) => b.classList.toggle("active", b.dataset.tool === t));
  document.body.classList.toggle("drawing", t !== "pointer" && t !== "text");
  document.body.classList.toggle("texting", t === "text");
}

// Pointer position -> image pixels (y relative to the whole screenshot).
function toImage(p, e) {
  const r = p.canvas.getBoundingClientRect();
  const k = p.canvas.width / r.width;
  return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k + p.top, k };
}

// ---------- Text tool ----------
function openTextBox(p, e) {
  closeTextBox(true);
  const pt = toImage(p, e);
  const st = style();
  const r = p.canvas.getBoundingClientRect();
  const cssPerPx = r.width / p.canvas.width;

  const input = document.createElement("textarea");
  input.className = "text-input";
  input.rows = 1;
  input.style.left = `${(pt.x) * cssPerPx}px`;
  input.style.top = `${(pt.y - p.top) * cssPerPx}px`;
  input.style.fontSize = `${st.font * cssPerPx}px`;
  input.style.color = st.color;
  input.spellcheck = false;
  const autosize = () => {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    input.style.width = "auto";
    input.style.width = `${Math.max(120, input.scrollWidth + 8)}px`;
  };
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); closeTextBox(true); }  // Shift+Enter = new line
    if (ev.key === "Escape") { ev.preventDefault(); closeTextBox(false); }
  });
  input.addEventListener("blur", () => closeTextBox(true));

  p.wrap.appendChild(input);
  textBox = { input, x: pt.x, y: pt.y, color: st.color, font: st.font };
  autosize();
  setTimeout(() => input.focus(), 0);
}

function closeTextBox(save) {
  if (!textBox) return;
  const tb = textBox;
  textBox = null;
  const text = tb.input.value.replace(/\s+$/, "");
  tb.input.remove();
  if (save && text) commit({ type: "text", x: tb.x, y: tb.y, text, color: tb.color, font: tb.font });
}

// ---------- Drawing with the mouse ----------
function attachDrawing(p) {
  const c = p.canvas;

  c.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || tool === "pointer") return;
    e.preventDefault();
    if (tool === "text") { openTextBox(p, e); return; }
    closeTextBox(true);
    const pt = toImage(p, e);
    const st = style();
    draft = { type: tool, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y, color: st.color, line: st.line, fill: st.fill };
    if (tool === "blur") draft.preview = true;
    c.setPointerCapture(e.pointerId);
  });

  c.addEventListener("pointermove", (e) => {
    if (!draft || !c.hasPointerCapture(e.pointerId)) return;
    const before = yRange(draft);
    const pt = toImage(p, e);
    draft.x2 = Math.max(0, Math.min(c.width, pt.x));
    draft.y2 = pt.y;
    // Shift = perfect circle / square / straight 45° arrow
    if (e.shiftKey) {
      const dx = draft.x2 - draft.x1, dy = draft.y2 - draft.y1;
      if (draft.type === "arrow") {
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(dx, dy);
        draft.x2 = draft.x1 + Math.cos(ang) * len;
        draft.y2 = draft.y1 + Math.sin(ang) * len;
      } else {
        const m = Math.max(Math.abs(dx), Math.abs(dy));
        draft.x2 = draft.x1 + Math.sign(dx || 1) * m;
        draft.y2 = draft.y1 + Math.sign(dy || 1) * m;
      }
    }
    const after = yRange(draft);
    scheduleRender([Math.min(before[0], after[0]), Math.max(before[1], after[1])]);
  });

  const finish = (e) => {
    if (!draft) return;
    if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId);
    const a = draft;
    draft = null;
    const range = yRange(a);
    const tooSmall = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) < 4 * pxScale;
    if (tooSmall) { scheduleRender(range); return; }
    delete a.preview;
    commit(a);
  };
  c.addEventListener("pointerup", finish);
  c.addEventListener("pointercancel", finish);
}

// ======================================================================
// Save location
// ======================================================================
// Three options:
//   1. Default:        Downloads/FullPage Screenshots/
//   2. Custom folder:  any folder picked once with the folder picker (remembered)
//   3. Ask every time: Chrome's "Save as" dialog on each download

// Tiny IndexedDB key/value store (folder handles can't go in chrome.storage).
const idb = (mode, fn) =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open("fps", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("kv", mode);
      const req = fn(tx.objectStore("kv"));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    };
  });
const getFolder = () => idb("readonly", (s) => s.get("folder"));
const setFolder = (h) => idb("readwrite", (s) => s.put(h, "folder"));
const clearFolder = () => idb("readwrite", (s) => s.delete("folder"));

let folderHandle = null;
let askEveryTime = false;

function renderLocation() {
  $("loc").textContent = askEveryTime
    ? "Ask every time"
    : folderHandle
      ? folderHandle.name
      : `Downloads/${FOLDER}`;
  $("loc").title = $("loc").textContent;
  $("resetFolder").hidden = !folderHandle;
  $("chooseFolder").disabled = askEveryTime;
}

async function chooseFolder() {
  try {
    const handle = await window.showDirectoryPicker({ id: "fps", mode: "readwrite", startIn: "pictures" });
    folderHandle = handle;
    await setFolder(handle);
    renderLocation();
    status(`Screenshots will be saved to “${handle.name}”.`);
  } catch (e) {
    if (e.name !== "AbortError") status(`Couldn't use that folder: ${e.message}`, true);
  }
}

async function resetFolder() {
  folderHandle = null;
  await clearFolder();
  renderLocation();
  status(`Screenshots will be saved to Downloads/${FOLDER}/.`);
}

// Make sure we can still write to the chosen folder (Chrome may ask again after restart).
async function folderReady(interactive) {
  if (!folderHandle) return false;
  const opts = { mode: "readwrite" };
  if ((await folderHandle.queryPermission(opts)) === "granted") return true;
  if (!interactive) return false;
  return (await folderHandle.requestPermission(opts)) === "granted";
}

async function uniqueName(dir, name) {
  const dot = name.lastIndexOf(".");
  const stem = name.slice(0, dot);
  const ext = name.slice(dot);
  for (let n = 0; ; n++) {
    const candidate = n ? `${stem} (${n})${ext}` : name;
    try {
      await dir.getFileHandle(candidate); // exists -> try next
    } catch (_) {
      return candidate;
    }
  }
}

async function writeToFolder(dir, name, blob) {
  const file = await dir.getFileHandle(await uniqueName(dir, name), { create: true });
  const w = await file.createWritable();
  await w.write(blob);
  await w.close();
}

const toBlob = (canvas, type, quality) =>
  new Promise((resolve) => canvas.toBlob(resolve, type, quality));

// Make sure an open text box is applied and the canvas is fully redrawn before saving.
async function flushEdits() {
  closeTextBox(true);
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
    const [y0, y1] = pendingRange || [-Infinity, Infinity];
    pendingRange = null;
    for (const p of parts) if (y1 >= p.top && y0 <= p.top + p.canvas.height) renderPart(p);
  }
}

async function download(type, interactive = true) {
  const ext = type === "image/jpeg" ? "jpg" : "png";
  // Check folder permission first, while the click still counts as a user gesture.
  const useFolder = !askEveryTime && (await folderReady(interactive));
  const fallback = !askEveryTime && folderHandle && !useFolder;
  await flushEdits();

  try {
    for (let i = 0; i < parts.length; i++) {
      const blob = await toBlob(parts[i].canvas, type, 0.92);
      const suffix = parts.length > 1 ? `-part${i + 1}` : "";
      const name = `${baseName}${suffix}.${ext}`;

      if (useFolder) {
        await writeToFolder(folderHandle, name, blob);
      } else {
        const url = URL.createObjectURL(blob);
        await chrome.downloads.download({
          url,
          filename: askEveryTime ? name : `${FOLDER}/${name}`,
          saveAs: askEveryTime,
          conflictAction: "uniquify",
        });
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    }
  } catch (e) {
    status(`Save failed: ${e.message}`, true);
    return;
  }

  if (useFolder) status(`Saved to “${folderHandle.name}”.`);
  else if (askEveryTime) status("Saved.");
  else if (fallback)
    status(`Saved to Downloads/${FOLDER}/ — click Download to re-allow access to “${folderHandle.name}”.`);
  else status(`Saved to Downloads/${FOLDER}/`);
}

async function copyToClipboard() {
  try {
    await flushEdits();
    // Pass a promise so the clipboard write starts inside the click gesture.
    const blob = toBlob(parts[0].canvas, "image/png");
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    status(parts.length > 1 ? "Copied part 1 to clipboard." : "Copied to clipboard.");
  } catch (e) {
    status(`Copy failed: ${e.message}`, true);
  }
}


// ======================================================================
// Debug panel (Settings → Show debug info, or open result.html?…&debug=1)
// ======================================================================

let debugData = null;

function buildDebug({ meta, frames }) {
  const d = meta.debug || {};
  const frameInfo = frames.map((f, i) => ({ i, x: f.x, y: f.y, cropTop: f.cropTop || 0, cropBottom: f.cropBottom || 0, sbRight: f.sbRight || 0, sbBottom: f.sbBottom || 0, ...(f.info || {}) }));
  const blank = frameInfo.filter((f) => f.blank).length;
  return {
    summary: {
      mode: meta.mode,
      chosen: d.chosen,
      reason: d.reason,
      picked: d.picked || null,
      region: meta.region && {
        left: Math.round(meta.region.left), top: Math.round(meta.region.top),
        width: Math.round(meta.region.width), height: Math.round(meta.region.height),
      },
      viewport: [meta.viewWidth, meta.viewHeight],
      frames: frames.length,
      blankFrames: blank,
      retried: frameInfo.filter((f) => f.retried).length,
      identicalFrames: frameInfo.filter((f) => f.sameAsPrevious).length,
      reportedHeight: meta.fullHeight,
      expanded: d.expanded || [],
      croppedFrames: frameInfo.filter((f) => f.cropTop || f.cropBottom).length,
      newOverlays: frameInfo.reduce((n, f) => n + (f.overlays || []).filter((o) => o.origin && o.origin.startsWith("NEW")).length, 0),
      scrollbarsBeforeHiding: (d.scrollbarsBeforeHiding || []).length,
      scrollbarsAfterHiding: (d.scrollbarsAfterHiding || []).length,
      framesWithScrollbars: frameInfo.filter((f) => (f.scrollbars || []).length).length,
      framesWithLayoutShift: frameInfo.filter((f) => f.layoutShift).length,
      scrollbarStrip: meta.scrollbarStrip || { right: 0, bottom: 0 },
    },
    scrollbarsBeforeHiding: d.scrollbarsBeforeHiding || [],
    scrollbarsAfterHiding: d.scrollbarsAfterHiding || [],
    scrollbarInlineHidden: d.scrollbarInlineHidden || 0,
    layout: d.layout || null,
    overlaysAtStart: d.overlaysAtStart || [],
    window: d.window,
    notes: d.notes || [],
    candidates: d.candidates || [],
    frames: frameInfo,
    url: meta.url,
    version: d.version,
  };
}

const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function renderDebugPanel() {
  const D = debugData;
  const S = D.summary;
  const el = $("debugPanel");
  const vis = (v) => (v ? `${v.w}×${v.h} @ ${v.x},${v.y}` : "—");
  const cand = D.candidates.map((c) => `
    <tr class="${/^CHOSEN|^chosen/.test(c.status) ? "chosen" : ""}">
      <td>${esc(c.element)}</td><td>${c.clientHeight}</td><td>${c.scrollHeight}</td><td>${esc(c.overflowY)}</td>
      <td>${vis(c.visible)}</td><td>${c.probe == null ? "—" : c.probe ? "yes" : "no"}</td>
      <td>${c.onTop == null ? "—" : Math.round(c.onTop * 100) + "%"}</td><td>${c.score || ""}</td>
      <td class="wrap">${esc(c.status)}</td></tr>`).join("");
  const frm = D.frames.map((f) => `
    <tr class="${f.blank || f.sameAsPrevious ? "bad" : ""}">
      <td>${f.i + 1}</td><td>${f.x}</td><td>${f.y}</td><td>${f.ink == null ? "?" : (f.ink * 100).toFixed(2) + "%"}</td>
      <td>${f.blank ? "BLANK" : f.blankBand >= 0.4 ? `empty band ${Math.round(f.blankBand * 100)}%` : ""}</td><td>${f.retried ? `yes (+${f.retried.extraWaitMs}ms)` : ""}</td>
      <td>${f.sameAsPrevious ? "same as previous" : ""}</td>
      <td>${f.settleMs ?? ""}ms${f.settleTimedOut ? " (max)" : ""}</td><td>${f.mutations ?? ""}</td>
      <td>${(f.overlays || []).filter((o) => o.hidden).length}/${f.overlayCount ?? 0}${(f.overlays || []).some((o) => o.origin && o.origin.startsWith("NEW")) ? " · new" : ""}${f.observerHides ? ` · ${f.observerHides} by observer` : ""}</td>
      <td>${f.bands ? `${f.bands.top}/${f.bands.bottom}` : ""}</td>
      <td>${f.cropTop || f.cropBottom ? `${f.cropTop}/${f.cropBottom}` : ""}${f.recaptured ? " · re-taken" : ""}</td></tr>`).join("");
  const ovRows = (list) => list.map((o) => `
    <tr class="${o.hidden ? "" : o.origin && o.origin.startsWith("NEW") ? "bad" : ""}">
      <td>${esc(o.element)}</td><td>${esc(o.kind)}</td><td>${o.rect ? `${o.rect.w}×${o.rect.h} @ ${o.rect.x},${o.rect.y}` : ""}</td>
      <td>${esc(o.zIndex)}</td><td>${esc(o.visibility)}</td><td>${esc(o.opacity)}</td><td>${esc(o.transform ? "yes" : "")}${o.transition ? ` (${esc(o.transition)})` : ""}</td>
      <td>${o.hidden ? "HIDDEN" : "kept"}</td><td class="wrap">${esc(o.reason)}</td><td class="wrap">${esc(o.origin)}</td></tr>`).join("");
  const ovHead = `<tr><th>Element</th><th>Kind</th><th>Rect</th><th>z</th><th>visibility</th><th>opacity</th><th>transform</th><th>State</th><th>Why</th><th>Origin</th></tr>`;
  const perFrame = D.frames.map((f) => `<details><summary>Frame ${f.i + 1} (y=${f.y}): ${(f.overlays || []).length} fixed/sticky</summary>
    <div class="tablewrap"><table>${ovHead}${ovRows(f.overlays || [])}</table></div></details>`).join("");
  const sbRows = (when, l) => (l.length ? l : [{ element: "none visible" }]).map((b) => `
    <tr class="${b.bars ? "bad" : ""}"><td>${esc(when)}</td><td>${esc(b.element)}</td>
      <td>${(b.bars || []).map((x) => `${esc(x.orientation)} ${esc(x.kind)} ${x.size}px`).join("<br>")}${b.lateFix ? `<br><i>${esc(b.lateFix)}</i>` : ""}</td>
      <td>${esc(b.scrollbarWidth)}</td><td class="wrap">${esc(b.rule)}</td></tr>`).join("");
  const list = (a) => (a.length ? `<ul>${a.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "none");
  el.innerHTML = `
    <div class="row"><h3 style="margin:0;flex:1">Debug info</h3>
      <label><input type="checkbox" id="dbgOutline" /> Outline frames on the image</label>
      <button class="btn" id="dbgCopy">Copy debug JSON</button>
      <button class="btn" id="dbgClose">Hide</button></div>
    <dl>
      <dt>Mode</dt><dd>${esc(S.mode)}</dd>
      <dt>Captured scroller</dt><dd><b>${esc(S.chosen)}</b>${S.picked ? " (picked by you)" : ""}</dd>
      <dt>Why</dt><dd>${esc(S.reason)}</dd>
      <dt>Region (CSS px)</dt><dd>${S.region ? `${S.region.width}×${S.region.height} at ${S.region.left},${S.region.top}` : "—"} · viewport ${S.viewport.join("×")}</dd>
      <dt>Expanded inner scrollers</dt><dd>${list(S.expanded)}</dd>
      <dt>Frames</dt><dd>${S.frames} · blank: <b>${S.blankFrames}</b> · retried: ${S.retried} · identical to previous: <b>${S.identicalFrames}</b> · cropped (overlap-and-crop): <b>${S.croppedFrames}</b></dd>
      <dt>Page scroll</dt><dd>${D.window ? `scrolls: ${D.window.scrolls}, extent ${D.window.scrollExtent}px, dpr ${D.window.dpr}` : "—"}</dd>
      <dt>Scrollbars</dt><dd>before hiding: <b>${S.scrollbarsBeforeHiding}</b> · after hiding: <b>${S.scrollbarsAfterHiding}</b> · frames with a visible scrollbar: <b>${S.framesWithScrollbars}</b> · inline-hidden elements: ${D.scrollbarInlineHidden} · fallback crop: ${S.scrollbarStrip.right}px right / ${S.scrollbarStrip.bottom}px bottom</dd>
      <dt>Layout</dt><dd>${D.layout ? `frame 0: ${D.layout.clientWidth}×${D.layout.clientHeight} (scrollWidth ${D.layout.scrollWidth})` : "—"} · frames with a layout shift: <b>${S.framesWithLayoutShift}</b></dd>
      <dt>Notes</dt><dd>${list(D.notes)}</dd>
    </dl>
    <details open><summary>Scroll candidates (${D.candidates.length})</summary><div class="tablewrap"><table>
      <tr><th>Element</th><th>clientH</th><th>scrollH</th><th>overflow-y</th><th>Visible area</th><th>Probe</th><th>On top</th><th>Score</th><th>Status</th></tr>
      ${cand}</table></div></details>
    <details><summary>Frames (${D.frames.length})</summary><div class="tablewrap"><table>
      <tr><th>#</th><th>x</th><th>y</th><th>Ink</th><th>Blank</th><th>Retried</th><th>Same</th><th>Settle</th><th>Mutations</th><th>Overlays hidden/found</th><th>Repeated band ↑/↓</th><th>Crop ↑/↓</th></tr>
      ${frm}</table></div></details>
    <details><summary>Scrollbars before / after hiding and per frame</summary>
      <div class="tablewrap"><table><tr><th>When</th><th>Element</th><th>Scrollbars</th><th>scrollbar-width</th><th>Rule</th></tr>
      ${sbRows("before hiding", D.scrollbarsBeforeHiding)}${sbRows("after hiding", D.scrollbarsAfterHiding)}
      ${D.frames.map((f) => sbRows(`frame ${f.i + 1}${f.layoutShift ? ` (layout shift: ${f.layoutShift})` : ""}`, f.scrollbars || [])).join("")}</table></div></details>
    <details><summary>Fixed / sticky elements at the start (${D.overlaysAtStart.length})</summary>
      <div class="tablewrap"><table>${ovHead}${ovRows(D.overlaysAtStart)}</table></div></details>
    <details><summary>Fixed / sticky elements per frame, after the scroll settled (${S.newOverlays} not in the start list)</summary>${perFrame}</details>`;
  el.hidden = false;
  $("dbgCopy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(debugData, null, 2));
      status("Debug info copied.");
    } catch (e) { status(`Copy failed: ${e.message}`, true); }
  };
  $("dbgClose").onclick = () => { el.hidden = true; drawDebugOverlay(false); };
  $("dbgOutline").onchange = (e) => drawDebugOverlay(e.target.checked);
}

// Outline of every frame's scroll area on the stitched image (display only; never saved).
function drawDebugOverlay(on) {
  document.querySelectorAll(".debug-overlay").forEach((c) => c.remove());
  if (!on || !debugData || !lastCapture) return;
  const { meta, frames } = lastCapture;
  const R = meta.region;
  const s = pxScale;
  for (const p of parts) {
    const c = document.createElement("canvas");
    c.className = "debug-overlay";
    c.width = p.canvas.width;
    c.height = p.canvas.height;
    const ctx = c.getContext("2d");
    ctx.lineWidth = Math.max(2, 2 * s);
    ctx.font = `${Math.round(14 * s)}px system-ui, sans-serif`;
    frames.forEach((f, i) => {
      const ct = i === 0 ? 0 : f.cropTop || 0;
      const x = (R.left + f.x) * s, y = (R.top + f.y + ct) * s - p.top, w = R.width * s, h = (R.height - ct) * s;
      if (y + h < 0 || y > c.height) return;
      const bad = f.info && (f.info.blank || f.info.sameAsPrevious);
      ctx.strokeStyle = bad ? "rgba(229,57,53,.9)" : "rgba(30,99,233,.7)";
      ctx.strokeRect(x + ctx.lineWidth / 2, y + ctx.lineWidth / 2, w - ctx.lineWidth, h - ctx.lineWidth);
      ctx.fillStyle = bad ? "rgba(229,57,53,.9)" : "rgba(30,99,233,.85)";
      const label = `#${i + 1} y=${f.y}${f.info && f.info.blank ? " BLANK" : ""}${f.info && f.info.retried ? " retried" : ""}`;
      ctx.fillRect(x + 4 * s, y + 4 * s, ctx.measureText(label).width + 12 * s, 20 * s);
      ctx.fillStyle = "#fff";
      ctx.fillText(label, x + 10 * s, y + 19 * s);
    });
    p.wrap.appendChild(c);
  }
}

let lastCapture = null;

// ======================================================================
// Init
// ======================================================================

(async () => {
  const id = new URLSearchParams(location.search).get("id");
  const data = await chrome.runtime.sendMessage({ type: "getCapture", id });
  if (!data || !data.frames || !data.frames.length) {
    $("title").textContent = "Screenshot not available";
    $("loading").innerHTML = "This capture has expired. Run the capture again from the page.";
    return;
  }

  const { meta } = data;
  baseName = makeBaseName(meta.url);
  document.title = `Screenshot – ${meta.title || meta.url}`;
  $("title").textContent = meta.title || meta.url;
  $("sub").textContent = meta.url;
  $("sub").href = meta.url;

  try {
    const res = await stitch(data);
    pxScale = res.scale;
    parts = res.parts.map(({ base, top }) => {
      const canvas = document.createElement("canvas");
      canvas.width = base.width;
      canvas.height = base.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(base, 0, 0);
      const wrap = document.createElement("div");
      wrap.className = "part";
      wrap.appendChild(canvas);
      $("parts").appendChild(wrap);
      const p = { base, canvas, ctx, top, wrap };
      attachDrawing(p);
      return p;
    });
    $("loading").hidden = true;
    $("dims").hidden = false;
    $("dims").textContent = `${res.W} × ${res.H}px · ${meta.mode} mode · ${data.frames.length} frames · reported height ${meta.fullHeight}${parts.length > 1 ? ` · ${parts.length} parts` : ""}`;
    if (parts.length > 1) status(`Page is very tall, so it's split into ${parts.length} images (Chrome canvas limit).`);
    lastCapture = { meta, frames: data.frames.map(({ x, y, cropTop, cropBottom, info }) => ({ x, y, cropTop, cropBottom, info })) };
    debugData = buildDebug(data);
    window.__fpsDebug = debugData;
    console.groupCollapsed("[Full Page Screenshot] debug info");
    console.log(debugData);
    console.groupEnd();
    if (debugData.summary.blankFrames) {
      $("dims").textContent += ` · ${debugData.summary.blankFrames} blank frames`;
    }
    ["png", "jpg", "copy", "dlMenuBtn"].forEach((b) => ($(b).disabled = false));
  } catch (e) {
    $("loading").textContent = `Stitching failed: ${e.message}`;
    return;
  }

  // ---------- Menus (download options, settings) ----------
  const menus = [["dlMenuBtn", "dlMenu"], ["settingsBtn", "settingsMenu"]];
  const closeMenus = (except) => menus.forEach(([, m]) => m !== except && ($(m).hidden = true));
  menus.forEach(([btn, menu]) => {
    $(btn).onclick = (e) => {
      e.stopPropagation();
      closeMenus(menu);
      $(menu).hidden = !$(menu).hidden;
    };
    $(menu).addEventListener("click", (e) => e.stopPropagation());
  });
  document.addEventListener("click", () => closeMenus());
  document.addEventListener("keydown", (e) => e.key === "Escape" && closeMenus());

  // Buttons
  $("png").onclick = () => download("image/png");
  $("pngItem").onclick = () => { closeMenus(); download("image/png"); };
  $("jpg").onclick = () => { closeMenus(); download("image/jpeg"); };
  $("copy").onclick = copyToClipboard;
  $("chooseFolder").onclick = chooseFolder;
  $("resetFolder").onclick = resetFolder;
  $("undo").onclick = undo;
  $("redo").onclick = redo;
  $("clear").onclick = clearAll;
  document.querySelectorAll(".tool").forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));

  // Remember color / size / fill between screenshots
  const saved = await chrome.storage.local.get(["autosave", "ask", "color", "size", "fill", "expand", "debug", "hideFixed", "wideContent"]);
  $("wideContent").checked = saved.wideContent === "full";
  $("wideContent").onchange = (e) => chrome.storage.local.set({ wideContent: e.target.checked ? "full" : "clip" });
  $("hideFixed").checked = saved.hideFixed !== false;
  $("hideFixed").onchange = (e) => chrome.storage.local.set({ hideFixed: e.target.checked });

  // Capture options + debug panel
  $("expand").checked = saved.expand !== false;
  $("expand").onchange = (e) => chrome.storage.local.set({ expand: e.target.checked });
  const debugOn = !!saved.debug || new URLSearchParams(location.search).get("debug") === "1";
  $("debug").checked = !!saved.debug;
  $("debug").onchange = (e) => {
    chrome.storage.local.set({ debug: e.target.checked });
    if (e.target.checked) renderDebugPanel();
    else { $("debugPanel").hidden = true; drawDebugOverlay(false); }
  };
  if (debugOn) renderDebugPanel();

  // Keyboard shortcuts: Chrome lets only the user assign them (chrome://extensions/shortcuts),
  // so the settings list the current keys and link there. Refreshed when the tab regains focus.
  const renderShortcuts = async () => {
    const labels = { _execute_action: "Capture full page", "capture-area": "Capture a scroll area" };
    const cmds = await chrome.commands.getAll();
    const list = $("shortcutList");
    list.textContent = "";
    for (const c of cmds) {
      const row = document.createElement("div");
      row.className = "shortcut";
      const name = document.createElement("span");
      name.textContent = labels[c.name] || c.description || c.name;
      const key = document.createElement("kbd");
      key.textContent = c.shortcut || "Not set";
      if (!c.shortcut) key.className = "unset";
      row.append(name, key);
      list.append(row);
    }
  };
  renderShortcuts();
  window.addEventListener("focus", renderShortcuts);
  $("editShortcuts").onclick = () => { closeMenus(); chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); };
  // Color: preset swatches + custom picker
  const setColor = (c, persist = true) => {
    $("color").value = c;
    let matched = false;
    document.querySelectorAll(".swatch").forEach((s) => {
      const on = s.dataset.color.toLowerCase() === c.toLowerCase();
      s.classList.toggle("active", on);
      matched = matched || on;
    });
    $("customColor").classList.toggle("active", !matched);
    $("customColor").style.boxShadow = matched ? "" : `0 0 0 2px var(--accent), inset 0 0 0 5px ${c}`;
    if (persist) chrome.storage.local.set({ color: c });
  };
  document.querySelectorAll(".swatch").forEach((s) => (s.onclick = () => setColor(s.dataset.color)));
  $("color").oninput = (e) => setColor(e.target.value, false);
  $("color").onchange = (e) => setColor(e.target.value);

  // Size: thin / medium / thick dots
  const setSize = (sz, persist = true) => {
    $("size").value = sz;
    document.querySelectorAll(".size").forEach((b) => b.classList.toggle("active", b.dataset.size === sz));
    if (persist) chrome.storage.local.set({ size: sz });
  };
  document.querySelectorAll(".size").forEach((b) => (b.onclick = () => setSize(b.dataset.size)));

  // Fill toggle
  const setFill = (on, persist = true) => {
    $("fill").checked = on;
    $("fillBtn").classList.toggle("active", on);
    if (persist) chrome.storage.local.set({ fill: on });
  };
  $("fillBtn").onclick = () => setFill(!$("fill").checked);

  setColor(saved.color || "#7b1fa2", false);
  setSize(saved.size || "m", false);
  setFill(!!saved.fill, false);

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("textarea, input, select")) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && k === "y") { e.preventDefault(); redo(); return; }
    if (mod && k === "s") { e.preventDefault(); download("image/png"); return; }
    if (mod || e.altKey) return;
    const map = { escape: "pointer", v: "pointer", b: "blur", t: "text", a: "arrow", o: "ellipse", e: "ellipse", r: "rect" };
    if (map[k]) { e.preventDefault(); setTool(map[k]); }
  });

  // Save location + auto-save
  askEveryTime = !!saved.ask;
  try { folderHandle = (await getFolder()) || null; } catch (_) {}
  renderLocation();

  $("ask").checked = askEveryTime;
  $("ask").onchange = (e) => {
    askEveryTime = e.target.checked;
    chrome.storage.local.set({ ask: askEveryTime });
    renderLocation();
  };

  $("autosave").checked = !!saved.autosave;
  $("autosave").onchange = (e) => chrome.storage.local.set({ autosave: e.target.checked });
  if (saved.autosave) download("image/png", false);
})();
