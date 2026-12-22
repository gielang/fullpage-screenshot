// Orchestrates the capture: scroll the page slice by slice, grab each visible
// viewport, then hand all slices to result.html which stitches and saves them.

const MAX_FRAMES = 250;          // safety cap for infinite-scroll pages
const CAPTURE_INTERVAL_MS = 550; // Chrome allows ~2 captureVisibleTab calls/sec
const BLANK_INK = 0.002;         // < 0.2% of the scroll area differs from its main colour -> blank frame
const BLANK_BAND = 0.4;          // an empty horizontal band over 40% of the area -> content probably still loading

const captures = new Map(); // id -> { meta, frames }
let busy = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return res ? res.result : undefined;
}

async function badge(tabId, text, color = "#673ce6") {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch (_) {}
}

async function flashError(tabId, message) {
  await badge(tabId, "!", "#d93025");
  await chrome.action.setTitle({ tabId, title: `Capture failed: ${message}` });
  setTimeout(() => {
    badge(tabId, "");
    chrome.action.setTitle({ tabId, title: "Capture full page" });
  }, 5000);
}

// ---------------------------------------------------------------- entry points
chrome.action.onClicked.addListener((tab) => startCapture(tab));

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "fps-pick", title: "Capture a scroll area…", contexts: ["action", "page", "frame", "selection", "link", "image"] });
    chrome.contextMenus.create({ id: "fps-full", title: "Capture full page", contexts: ["page", "frame", "selection", "link", "image"] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "fps-pick") startCapture(tab, { pick: true });
  if (info.menuItemId === "fps-full") startCapture(tab);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "capture-area") startCapture(tab, { pick: true });
});

// ---------------------------------------------------------------- frame analysis
// Look at the scrolling area of a frame: how much of it differs from its main colour ("ink"),
// plus a small grayscale signature to spot frames identical to the previous one.
async function analyzeFrame(dataUrl, meta, wantPixels = false) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bmp = await createImageBitmap(blob);
    const s = bmp.width / meta.viewWidth;
    const R = meta.region;
    const sx = Math.max(0, Math.round(R.left * s));
    const sy = Math.max(0, Math.round(R.top * s));
    const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(R.width * s)));
    const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(R.height * s)));
    const W = Math.min(200, sw);
    const H = Math.max(1, Math.min(600, Math.round((sh * W) / sw)));
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, W, H);
    let px = null;
    if (wantPixels) {
      // Full-resolution scroll area, used to find bands repeated from frame 0.
      const full = new OffscreenCanvas(sw, sh);
      const fctx = full.getContext("2d", { willReadFrequently: true });
      fctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
      px = { data: fctx.getImageData(0, 0, sw, sh).data, w: sw, h: sh, s };
    }
    bmp.close();
    const d = ctx.getImageData(0, 0, W, H).data;
    const n = W * H;
    const counts = new Map();
    let best = 0, bestKey = 0;
    for (let i = 0; i < d.length; i += 4) {
      const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      const c = (counts.get(key) || 0) + 1;
      counts.set(key, c);
      if (c > best) { best = c; bestKey = key; }
    }
    const br = ((bestKey >> 10) & 31) * 8 + 4, bg = ((bestKey >> 5) & 31) * 8 + 4, bb = (bestKey & 31) * 8 + 4;
    let ink = 0;
    let run = 0, band = 0; // longest run of rows that are entirely background colour
    const sig = new Uint8Array(n);
    for (let row = 0, p = 0; row < H; row++) {
      let rowInk = 0;
      for (let col = 0; col < W; col++, p++) {
        const i = p * 4;
        if (Math.max(Math.abs(d[i] - br), Math.abs(d[i + 1] - bg), Math.abs(d[i + 2] - bb)) > 16) rowInk++;
        sig[p] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
      }
      ink += rowInk;
      run = rowInk === 0 ? run + 1 : 0;
      band = Math.max(band, run);
    }
    return { ink: ink / n, blankBand: band / H, sig, px };
  } catch (e) {
    return { ink: null, sig: null, error: String(e && e.message) };
  }
}

// Overlap-and-crop: how many rows at the top (and bottom) of this frame's scroll area are the
// same as in frame 0? A header/banner/cookie bar that could not be hidden shows up as such a
// band. Pure background rows don't count (both frames being white there means nothing).
function repeatedBands(cur, ref) {
  if (!cur || !ref || cur.w !== ref.w || cur.h !== ref.h) return { top: 0, bottom: 0 };
  const { w, h, s } = cur;
  const step = Math.max(1, Math.floor(w / 480));
  // A row matches when (almost) no pixel differs: a few changed glyphs are enough to break it.
  const rowMatches = (y) => {
    let d = 0, off = 0, n = 0;
    for (let x = 0, i = y * w * 4; x < w; x += step, i += step * 4) {
      const m = Math.max(Math.abs(cur.data[i] - ref.data[i]), Math.abs(cur.data[i + 1] - ref.data[i + 1]), Math.abs(cur.data[i + 2] - ref.data[i + 2]));
      d += m;
      if (m > 12) off++;
      n++;
    }
    return d / n <= 3 && off / n <= 0.005;
  };
  const textured = (y) => {
    let lo = 255, hi = 0;
    for (let x = 0, i = y * w * 4; x < w; x += step, i += step * 4) {
      const l = (ref.data[i] * 0.299 + ref.data[i + 1] * 0.587 + ref.data[i + 2] * 0.114) | 0;
      if (l < lo) lo = l;
      if (l > hi) hi = l;
    }
    return hi - lo > 24;
  };
  const maxBand = Math.floor(h * 0.4);
  const scan = (from, dir) => {
    let n = 0, tex = 0;
    for (; n < maxBand; n++) {
      const y = from + dir * n;
      if (!rowMatches(y)) break;
      if (textured(y)) tex++;
    }
    // A band as tall as the limit means the whole frame repeats (page did not move): not an overlay.
    if (n >= maxBand || tex < Math.max(3, 2 * s)) return 0;
    const css = Math.ceil(n / s);
    return css >= 6 ? css : 0;
  };
  return { top: scan(0, 1), bottom: scan(h - 1, -1) };
}

function sameSig(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
  return diff / a.length < 0.5;
}

// ---------------------------------------------------------------- capture
async function startCapture(tab, { pick = false } = {}) {
  if (busy || !tab || tab.id == null) return;
  busy = true;
  const tabId = tab.id;
  let injected = false;
  let lastCapture = 0;

  const capture = async () => {
    const wait = CAPTURE_INTERVAL_MS - (Date.now() - lastCapture);
    if (wait > 0) await sleep(wait);
    lastCapture = Date.now();
    return chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  };

  try {
    const settings = await chrome.storage.local.get(["expand", "hideFixed", "wideContent", "hideScrollbars"]);
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    injected = true;

    let picked = null;
    if (pick) {
      await badge(tabId, "Pick");
      picked = await run(tabId, () => window.__fps.pick());
      if (!picked || picked.cancelled) {
        await run(tabId, () => window.__fps && window.__fps.restore());
        injected = false;
        await badge(tabId, "");
        return;
      }
    }

    const meta = await run(tabId, (o) => window.__fps.prepare(o), [{
      expand: settings.expand !== false,
      hideFixed: settings.hideFixed !== false,
      wideContent: settings.wideContent === "full" ? "full" : "clip",
      hideScrollbars: settings.hideScrollbars !== false, // test/diagnostic switch; no UI
    }]);
    meta.debug.picked = picked ? picked.desc : null;
    const frames = [];
    let fullHeight = meta.fullHeight;
    let index = 0;
    let y = 0;
    let prevSig = null;
    // Step by the size of the scrolling area (whole viewport, or the inner scroller), minus a
    // scrollbar strip that CSS could not hide (it is cropped from every frame, so frames overlap by it).
    const sb = meta.scrollbarStrip || { right: 0, bottom: 0 };
    const stepX = Math.max(1, Math.floor(meta.region.width) - sb.right);
    const stepY = Math.max(1, Math.floor(meta.region.height) - sb.bottom);

    await badge(tabId, "0%");

    // Overlap-and-crop state: bands (CSS px) cut from the top / bottom of frames after the first.
    let crop = { top: 0, bottom: 0 };
    let ref = null;       // frame 0's scroll area pixels
    let prevRowY = 0;     // scroll position of the previous row
    const regionH = meta.region.height - sb.bottom;

    const scroll = (x, y, i) => run(tabId, (x, y, i) => window.__fps.scrollTo(x, y, i), [x, y, i]);

    // Capture one frame; if its scroll area is (mostly) blank, wait longer and capture it once more.
    const shoot = async (pos) => {
      let dataUrl = await capture();
      let a = await analyzeFrame(dataUrl, meta, true);
      const info = {
        settleMs: pos.settle.ms, mutations: pos.settle.mutations, settleTimedOut: pos.settle.timedOut,
        overlays: pos.overlays, overlayCount: pos.overlayCount, observerHides: pos.observerHides,
        scrollbars: pos.scrollbars, scrollbarsFixed: pos.scrollbarsFixed, layout: pos.layout, layoutShift: pos.layoutShift,
      };
      const suspicious = (r) => r.ink !== null && (r.ink < BLANK_INK || r.blankBand >= BLANK_BAND);
      if (suspicious(a)) {
        const more = await run(tabId, () => window.__fps.settleMore());
        const again = await capture();
        const b = await analyzeFrame(again, meta, true);
        info.retried = { firstInk: +a.ink.toFixed(4), firstBlankBand: +a.blankBand.toFixed(2), extraWaitMs: more.ms + 300 };
        info.overlays = more.overlays;
        info.overlayCount = more.overlayCount;
        info.retriedEdge = more.edge;
        dataUrl = again;
        a = b;
      }
      let edge = pos.edge;
      if (info.retried) edge = info.retriedEdge;
      info.ink = a.ink === null ? null : +a.ink.toFixed(4);
      info.blank = a.ink !== null && a.ink < BLANK_INK;
      info.blankBand = a.ink === null ? null : +a.blankBand.toFixed(2);
      if (a.error) info.analyzeError = a.error;
      if (edge && (edge.top || edge.bottom)) info.visibleOverlayEdge = edge;
      delete info.retriedEdge;
      return { dataUrl, a, info, edge };
    };

    // Keep scrolling until the page physically stops moving. We deliberately do NOT
    // trust scrollHeight to decide when to stop: some apps report a wrong/short height.
    let lastRowY = -1;
    outer: while (true) {
      let rowY = y;
      for (let x = 0; x < meta.fullWidth; x += stepX) {
        let pos = await scroll(x, y, index);
        fullHeight = Math.max(fullHeight, pos.fullHeight); // page may grow (lazy load)
        rowY = pos.y;

        // Asked to scroll further but we didn't move at all -> we were already at the bottom.
        if (x === 0 && index > 0 && pos.y <= lastRowY + 1) break outer;

        let shot = await shoot(pos);
        if (index === 0) {
          ref = shot.a.px;
        } else if (x === 0 && ref) {
          // Did a header/banner/cookie bar survive hiding? Then it repeats frame 0's rows.
          // Trust a band when the page reports an overlay left visible at that edge, or when it is
          // tall enough (>= 24px) to be a bar on its own: rows of similar list items can repeat a few px.
          const raw = repeatedBands(shot.a.px, ref);
          const edge = shot.edge || { top: 0, bottom: 0 };
          const bands = {
            top: raw.top && (edge.top > 0 || raw.top >= 24) ? raw.top : 0,
            bottom: raw.bottom && (edge.bottom > 0 || raw.bottom >= 24) ? raw.bottom : 0,
          };
          shot.info.bands = bands;
          if (raw.top !== bands.top || raw.bottom !== bands.bottom) shot.info.bandsIgnored = raw;
          if (bands.top > crop.top || bands.bottom > crop.bottom) {
            crop = { top: Math.max(crop.top, bands.top), bottom: Math.max(crop.bottom, bands.bottom) };
            meta.debug.notes.push(`frame ${index + 1}: band repeated from frame 1 (top ${bands.top}px, bottom ${bands.bottom}px): overlap-and-crop is on`);
            // Frames must now overlap by the band height: re-take this frame if it leaves a gap.
            const prevEnd = prevRowY + regionH - crop.bottom;
            if (pos.y + crop.top > prevEnd + 0.5) {
              y = Math.max(0, Math.floor(prevEnd - crop.top));
              pos = await scroll(x, y, index);
              rowY = pos.y;
              shot = await shoot(pos);
              shot.info.bands = repeatedBands(shot.a.px, ref);
              shot.info.bandsIgnored = undefined;
              shot.info.recaptured = `scrolled back to y=${pos.y} so the cropped band is covered`;
            }
          }
        }
        const info = shot.info;
        info.sameAsPrevious = sameSig(prevSig, shot.a.sig);
        prevSig = shot.a.sig;
        const cropTop = index === 0 ? 0 : crop.top;
        const cropBottom = index === 0 ? 0 : crop.bottom;
        if (cropTop || cropBottom) info.crop = { top: cropTop, bottom: cropBottom };

        frames.push({ x: pos.x, y: pos.y, cropTop, cropBottom, sbRight: sb.right, sbBottom: sb.bottom, dataUrl: shot.dataUrl, info });
        index++;

        const pct = Math.min(99, Math.round(((pos.y + stepY) / Math.max(fullHeight, pos.y + stepY + 1)) * 100));
        await badge(tabId, `${pct}%`);

        if (index >= MAX_FRAMES) { meta.debug.notes.push(`stopped at the ${MAX_FRAMES}-frame cap`); break outer; }
        if (pos.x + stepX >= meta.fullWidth) break; // reached right edge
      }
      // Browser clamped our scroll -> this row was the last one.
      if (rowY < y - 1) break;
      lastRowY = rowY;
      prevRowY = rowY;
      // Step one screen, minus any band that has to be cropped.
      y = rowY + Math.max(Math.floor(stepY * 0.2), stepY - crop.top - crop.bottom);
    }
    meta.fullHeight = fullHeight;

    await run(tabId, () => window.__fps && window.__fps.restore());
    injected = false;

    const blank = frames.filter((f) => f.info.blank).length;
    const same = frames.filter((f) => f.info.sameAsPrevious).length;
    if (blank) meta.debug.notes.push(`${blank} of ${frames.length} frames look blank in the scroll area`);
    if (same) meta.debug.notes.push(`${same} frames are identical to the previous one (wrong scroller?)`);

    const id = crypto.randomUUID();
    captures.set(id, { meta, frames });
    await badge(tabId, "");
    await chrome.tabs.create({
      url: chrome.runtime.getURL(`result.html?id=${id}`),
      index: tab.index + 1,
      openerTabId: tabId,
    });
  } catch (err) {
    console.error(err);
    if (injected) {
      try { await run(tabId, () => window.__fps && window.__fps.restore()); } catch (_) {}
    }
    await flashError(tabId, err && err.message ? err.message : String(err));
  } finally {
    busy = false;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "getCapture") {
    const data = captures.get(msg.id) || null;
    captures.delete(msg.id); // free memory once handed over
    sendResponse(data);
  }
});
