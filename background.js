// Orchestrates the capture: scroll the page slice by slice, grab each visible
// viewport, then hand all slices to result.html which stitches and saves them.

const MAX_FRAMES = 250;          // safety cap for infinite-scroll pages
const CAPTURE_INTERVAL_MS = 550; // Chrome allows ~2 captureVisibleTab calls/sec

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

chrome.action.onClicked.addListener((tab) => startCapture(tab));

async function startCapture(tab) {
  if (busy || !tab || tab.id == null) return;
  busy = true;
  const tabId = tab.id;
  let injected = false;

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    injected = true;

    const meta = await run(tabId, () => window.__fps.prepare());
    const frames = [];
    let fullHeight = meta.fullHeight;
    let lastCapture = 0;
    let index = 0;
    let y = 0;
    // Step by the size of the scrolling area (whole viewport, or the inner scroller).
    const stepX = Math.max(1, Math.floor(meta.region.width));
    const stepY = Math.max(1, Math.floor(meta.region.height));

    await badge(tabId, "0%");

    outer: while (true) {
      let rowY = y;
      for (let x = 0; x < meta.fullWidth; x += stepX) {
        const pos = await run(tabId, (x, y, i) => window.__fps.scrollTo(x, y, i), [x, y, index]);
        fullHeight = Math.max(fullHeight, pos.fullHeight); // page may grow (lazy load)
        rowY = pos.y;

        const wait = CAPTURE_INTERVAL_MS - (Date.now() - lastCapture);
        if (wait > 0) await sleep(wait);
        lastCapture = Date.now();

        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        frames.push({ x: pos.x, y: pos.y, dataUrl });
        index++;

        const pct = Math.min(99, Math.round(((pos.y + stepY) / fullHeight) * 100));
        await badge(tabId, `${pct}%`);

        if (index >= MAX_FRAMES) break outer;
        if (pos.x + stepX >= meta.fullWidth) break; // reached right edge
      }
      // Stop when the bottom is in view (or the browser clamped our scroll).
      if (rowY + stepY >= fullHeight - 1 || rowY < y) break;
      y += stepY;
    }
    meta.fullHeight = fullHeight;

    await run(tabId, () => window.__fps && window.__fps.restore());
    injected = false;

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
