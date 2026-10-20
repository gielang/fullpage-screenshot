// Injected into the target page. Exposes helpers the background worker calls step by step.
// Supports two modes:
//   "window"  – normal pages where the document scrolls
//   "element" – web apps (dashboards, Jira-like tools) where content scrolls inside an inner <div>
(() => {
  if (window.__fps) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Wait for two paints (with a timeout fallback in case rAF is throttled).
  const settle = () =>
    Promise.race([
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      sleep(250),
    ]);

  let saved = null;
  let styleEl = null;
  let scroller = null; // inner scrolling element, or null for window mode
  let fixedEls = [];
  let fixedHidden = false;

  const docSize = () => {
    const de = document.documentElement;
    const b = document.body;
    return {
      fullWidth: Math.max(de.scrollWidth, b ? b.scrollWidth : 0, window.innerWidth),
      fullHeight: Math.max(de.scrollHeight, b ? b.scrollHeight : 0, window.innerHeight),
    };
  };

  const targetSize = () =>
    scroller
      ? { fullWidth: scroller.clientWidth, fullHeight: scroller.scrollHeight }
      : docSize();

  // Find the biggest visible element that scrolls vertically.
  function findScroller() {
    const winExtent = docSize().fullHeight - window.innerHeight;
    const vpArea = window.innerWidth * window.innerHeight;
    let best = null;
    let bestArea = 0;

    for (const el of document.querySelectorAll("body *")) {
      if (el.clientHeight < 150 || el.scrollHeight <= el.clientHeight + 4) continue;
      const oy = getComputedStyle(el).overflowY;
      if (!/(auto|scroll|overlay)/.test(oy)) continue;
      const r = el.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
      if (w * h > bestArea) {
        best = el;
        bestArea = w * h;
      }
    }

    if (!best || bestArea < vpArea * 0.3) return null;
    // If the window itself scrolls more than the inner element, use window mode.
    if (winExtent > 50 && winExtent >= best.scrollHeight - best.clientHeight) return null;
    return best;
  }

  const hideFixed = () => {
    if (fixedHidden) return;
    fixedHidden = true;
    for (const item of fixedEls) {
      item.el.style.setProperty("visibility", "hidden", "important");
    }
  };

  const doScroll = (x, y) => {
    if (scroller) {
      scroller.scrollTop = y;
      scroller.scrollLeft = 0;
    } else {
      window.scrollTo(x, y);
    }
  };

  const currentPos = () =>
    scroller
      ? { x: 0, y: scroller.scrollTop }
      : { x: window.scrollX, y: window.scrollY };

  window.__fps = {
    async prepare() {
      scroller = findScroller();
      saved = {
        x: window.scrollX,
        y: window.scrollY,
        elTop: scroller ? scroller.scrollTop : 0,
      };

      // Hide scrollbars and disable smooth scrolling so frames line up exactly.
      if (scroller) scroller.setAttribute("data-fps-scroller", "");
      styleEl = document.createElement("style");
      styleEl.textContent = `
        html, [data-fps-scroller] { scroll-behavior: auto !important; }
        html { scrollbar-width: none !important; }
        html::-webkit-scrollbar, body::-webkit-scrollbar { display: none !important; }
      `;
      document.documentElement.appendChild(styleEl);

      // Remember fixed/sticky elements (headers, chat widgets, cookie bars) so they
      // only appear in the first frame instead of repeating on every slice.
      // Never hide an element that contains the scroller (app layouts are often fixed).
      fixedEls = [];
      for (const el of document.querySelectorAll("body *")) {
        const pos = getComputedStyle(el).position;
        if (pos !== "fixed" && pos !== "sticky") continue;
        if (scroller && el.contains(scroller)) continue;
        fixedEls.push({
          el,
          value: el.style.getPropertyValue("visibility"),
          priority: el.style.getPropertyPriority("visibility"),
        });
      }

      doScroll(0, 0);
      await settle();
      await sleep(150);

      let region = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      if (scroller) {
        const r = scroller.getBoundingClientRect();
        const left = Math.max(0, r.left + scroller.clientLeft);
        const top = Math.max(0, r.top + scroller.clientTop);
        region = {
          left,
          top,
          width: Math.min(scroller.clientWidth, window.innerWidth - left),
          height: Math.min(scroller.clientHeight, window.innerHeight - top),
        };
      }

      return {
        mode: scroller ? "element" : "window",
        ...targetSize(),
        viewWidth: window.innerWidth,
        viewHeight: window.innerHeight,
        region, // part of the viewport that scrolls (CSS px)
        title: document.title,
        url: location.href,
      };
    },

    async scrollTo(x, y, index) {
      if (index > 0) hideFixed();
      doScroll(x, y);
      await settle();
      await sleep(100); // let lazy images / animations settle a bit
      return { ...currentPos(), ...targetSize() };
    },

    restore() {
      for (const item of fixedEls) {
        if (item.value) item.el.style.setProperty("visibility", item.value, item.priority);
        else item.el.style.removeProperty("visibility");
      }
      fixedEls = [];
      if (styleEl) styleEl.remove();
      if (scroller) {
        scroller.scrollTop = saved.elTop;
        scroller.removeAttribute("data-fps-scroller");
      }
      if (saved) window.scrollTo(saved.x, saved.y);
      delete window.__fps;
    },
  };
})();
