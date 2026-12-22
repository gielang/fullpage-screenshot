// Injected into the target page. Exposes helpers the background worker calls step by step.
//
// Modes:
//   "window"  – normal pages where the document scrolls
//   "element" – web apps (Kibana, Jira-like tools, dashboards) where content scrolls inside an inner element
//
// Steps:
//   1. scan()    – find every element that really scrolls, with diagnostics (shown in debug mode)
//   2. choose()  – pick the primary scroller (or the window), or use the one the user picked
//   3. expand    – inner scrollers inside the primary (e.g. a table inside the main panel) are temporarily
//                  expanded so their content flows into the primary. Virtualized lists are not expanded.
//   4. scrollTo  – scroll, then wait until the DOM is quiet (MutationObserver) and images in view are loaded
//   5. restore() – put every style, scroll position and hidden element back, even after an error
(() => {
  const VERSION = 5;
  if (window.__fps && window.__fps.version === VERSION) return;
  if (window.__fps && window.__fps.restore) { try { window.__fps.restore(); } catch (_) {} }

  const QUIET_MS = 200;      // DOM must be free of mutations this long after a scroll…
  const MAX_SETTLE_MS = 1500; // …but never wait longer than this per frame
  const MIN_EXTENT = 48;      // scrollers that move less than this are incidental overflow

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Wait for two paints (with a timeout fallback in case rAF is throttled).
  const raf2 = () =>
    Promise.race([
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      sleep(250),
    ]);

  let styleEl = null;
  let scroller = null;        // primary inner scroller, or null for window mode
  let pickedEl;               // undefined: none; null: user picked "whole page"; Element: user picked it
  let region = null;          // part of the viewport that scrolls (CSS px)
  let touched = [];           // inline style changes to undo: { el, prop, value, priority }
  let expandedEls = [];
  const savedScroll = new Map(); // element -> { top, left }
  let savedWin = null;
  let pickerCleanup = null;
  let wideFull = false;       // capture content wider than the inner scroller by scrolling sideways

  // ---------------------------------------------------------------- DOM helpers (shadow-DOM aware)
  const parentOf = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;
  const containsDeep = (a, b) => {
    for (let n = b; n; n = parentOf(n)) if (n === a) return true;
    return false;
  };
  const depth = (el) => { let d = 0; for (let n = el; n; n = parentOf(n)) d++; return d; };

  // Every element on the page, including ones inside open shadow roots.
  function allElements() {
    const out = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll("*")) {
        out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return out;
  }

  function describe(el) {
    if (!el) return "window (page)";
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
    if (cls.length) s += "." + cls.join(".");
    if (el.getRootNode() instanceof ShadowRoot) s += " (in shadow DOM)";
    return s.slice(0, 140);
  }

  const viewportRect = () => ({ left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth, height: innerHeight });
  function intersect(a, b) {
    const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top);
    const right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }
  // What a fixed element really paints. Floating tool panels are often mounted as a fixed wrapper
  // whose own box is tiny (0x0, or just a 48px toggle button) with the visible panel absolutely
  // positioned inside it and sticking out (#widget { position: fixed } > #panel { position: absolute;
  // top: -640px }). Unless the wrapper clips, add the boxes of its visible descendants (open shadow
  // roots included), clipped to the viewport.
  function paintedRect(el, r) {
    const clips = (cs) => cs.overflowX !== "visible" || cs.overflowY !== "visible" || /paint|strict|content/.test(cs.contain);
    if (clips(getComputedStyle(el))) return r;
    let u = r.width && r.height ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
    let budget = 400;
    // Once we hid the wrapper, its descendants inherit our visibility:hidden: don't let that shrink the box
    // back to the toggle button (the wrapper would then look "outside the captured area" and be shown again).
    const ours = isHiddenByUs(el);
    const walk = (node, depth) => {
      const kids = node.shadowRoot ? [...node.children, ...node.shadowRoot.children] : node.children;
      for (const k of kids) {
        if (--budget < 0) return;
        const cs = getComputedStyle(k);
        if (cs.display === "none" || cs.position === "fixed") continue; // fixed descendants are classified on their own
        const kr = k.getBoundingClientRect();
        if (kr.width >= 2 && kr.height >= 2 && (ours || cs.visibility !== "hidden") && +cs.opacity > 0) {
          u = u ? { left: Math.min(u.left, kr.left), top: Math.min(u.top, kr.top), right: Math.max(u.right, kr.right), bottom: Math.max(u.bottom, kr.bottom) }
                : { left: kr.left, top: kr.top, right: kr.right, bottom: kr.bottom };
        }
        // A descendant that clips (or is invisible) hides whatever overflows it: do not look inside.
        if (depth < 6 && !clips(cs) && +cs.opacity > 0) walk(k, depth + 1);
      }
    };
    walk(el, 0);
    if (!u) return r;
    const v = intersect({ ...u, width: u.right - u.left, height: u.bottom - u.top }, viewportRect());
    return v.width && v.height ? v : r;
  }
  const round = (r) => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });

  // The element's padding box without scrollbars (what scrolls), in viewport coordinates.
  function clientRect(el) {
    const r = el.getBoundingClientRect();
    const left = r.left + el.clientLeft, top = r.top + el.clientTop;
    return { left, top, right: left + el.clientWidth, bottom: top + el.clientHeight, width: el.clientWidth, height: el.clientHeight };
  }

  // Part of `rect` that is really on screen: inside the viewport and inside every ancestor that clips.
  function clipToAncestors(el, rect) {
    let r = intersect(rect, viewportRect());
    for (let a = parentOf(el); a && a !== document.documentElement; a = parentOf(a)) {
      const cs = getComputedStyle(a);
      if (cs.display === "contents" || (a.clientWidth === 0 && a.clientHeight === 0)) continue;
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible" || /paint|strict|content/.test(cs.contain)) {
        r = intersect(r, clientRect(a));
      }
      if (cs.position === "fixed") break; // fixed boxes escape their ancestors' clipping
    }
    return r;
  }

  function isShown(el) {
    if (el.checkVisibility) {
      return el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
    }
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && +cs.opacity > 0;
  }

  function deepHit(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // Share of 9 sample points inside `r` where the element (or its content) is the topmost thing.
  function hitRatio(el, r) {
    if (r.width < 2 || r.height < 2) return 0;
    let hits = 0;
    for (const fx of [0.2, 0.5, 0.8]) {
      for (const fy of [0.2, 0.5, 0.8]) {
        const h = deepHit(r.left + r.width * fx, r.top + r.height * fy);
        if (h && containsDeep(el, h)) hits++;
      }
    }
    return Math.round((hits / 9) * 100) / 100;
  }

  const insideFixed = (el) => {
    for (let n = parentOf(el); n; n = parentOf(n)) if (getComputedStyle(n).position === "fixed") return true;
    return false;
  };

  // Really try to scroll an element by 1px. This is more reliable than reading
  // CSS, because it works no matter how the app set up its layout.
  function canScrollY(el) {
    const max = el.scrollHeight - el.clientHeight;
    if (max < 4) return false;
    const before = el.scrollTop;
    el.scrollTo({ top: before >= max - 1 ? before - 1 : before + 1, behavior: "instant" });
    const moved = Math.abs(el.scrollTop - before) > 0.01;
    el.scrollTo({ top: before, behavior: "instant" });
    return moved;
  }

  // A virtualized list (react-window, EuiDataGrid, …) only renders rows near the scroll position:
  // its rendered content spans much less than its scroll height. Expanding it would show blanks.
  function looksVirtualized(el) {
    const sh = el.scrollHeight;
    if (sh < el.clientHeight * 1.5) return false;
    const origin = el.getBoundingClientRect().top + el.clientTop - el.scrollTop;
    const all = el.querySelectorAll("*");
    const step = Math.max(1, Math.ceil(all.length / 4000));
    let minY = Infinity, maxY = -Infinity, count = 0;
    for (let i = 0; i < all.length; i += step) {
      const c = all[i];
      if (c.firstElementChild) continue; // leaves only (rows, cells, text)
      const r = c.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      minY = Math.min(minY, r.top - origin);
      maxY = Math.max(maxY, r.bottom - origin);
      count++;
    }
    if (!count) return true; // scrollable but nothing rendered yet
    return maxY - Math.max(0, minY) < sh * 0.75;
  }

  // ---------------------------------------------------------------- style bookkeeping
  function setStyles(el, props) {
    for (const [prop, value] of Object.entries(props)) {
      touched.push({ el, prop, value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) });
      el.style.setProperty(prop, value, "important");
    }
  }
  function restoreStyles(from = 0) {
    for (let i = touched.length - 1; i >= from; i--) {
      const t = touched[i];
      if (t.value) t.el.style.setProperty(t.prop, t.value, t.priority);
      else t.el.style.removeProperty(t.prop);
    }
    touched.length = from;
  }
  function rememberScroll(el) {
    if (el && !savedScroll.has(el)) savedScroll.set(el, { top: el.scrollTop, left: el.scrollLeft });
  }

  // ---------------------------------------------------------------- scrollbars
  // Scrollbars must never end up in a frame. On macOS they are overlay scrollbars: invisible until
  // an element scrolls, then shown for ~1-2 s, so every programmatic scroll (and every 1px probe)
  // paints the thumb right into the next capture. With classic scrollbars (Windows, Linux, or a
  // page's ::-webkit-scrollbar styles) they are always visible and also take layout space.
  //
  // They are hidden for the whole capture, BEFORE anything is measured, in three ways:
  //   1. a stylesheet with an id-level specificity boost (beats ordinary page rules, also !important ones);
  //   2. inline `scrollbar-width: none !important` on every scroll container (beats any stylesheet;
  //      in Chrome 121+ it also disables the element's ::-webkit-scrollbar styles);
  //   3. the same stylesheet inside every open shadow root (document styles don't reach in there).
  // Every inline change is undone exactly (the original style attribute string is put back).
  const SB_BOOST = ":not(#fps-sb-a):not(#fps-sb-b):not(#fps-sb-c)";
  const SB_CSS = `
    *${SB_BOOST} { scrollbar-width: none !important; }
    *${SB_BOOST}::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; background: transparent !important; }
    *${SB_BOOST}::-webkit-scrollbar-thumb, *${SB_BOOST}::-webkit-scrollbar-track, *${SB_BOOST}::-webkit-scrollbar-corner { display: none !important; background: transparent !important; }`;
  const OVERLAY_SB_PX = 14;   // assumed thickness of an overlay scrollbar (only used by the crop fallback)
  let sbOn = false;
  let sbStyleEls = [];        // <style> elements we added (document + shadow roots)
  const sbInline = new Map(); // element -> { attr: original style attribute or null, value, priority }
  const sbRoots = new WeakSet();
  const scrollsCss = (v) => v === "auto" || v === "scroll" || v === "overlay";

  // Can this element show a scrollbar? (html = the viewport's scrollbars)
  function sbCandidate(el, cs) {
    if (el === document.documentElement || el === document.body) return true;
    return scrollsCss(cs.overflowX) || scrollsCss(cs.overflowY) || el.tagName === "TEXTAREA";
  }

  function addSbStyle(root) {
    if (sbRoots.has(root)) return;
    sbRoots.add(root);
    const s = document.createElement("style");
    s.setAttribute("data-fps-ui", "");
    s.textContent = SB_CSS;
    (root === document ? document.documentElement : root).appendChild(s);
    sbStyleEls.push(s);
  }

  function hideInline(el) {
    if (sbInline.has(el)) return false;
    sbInline.set(el, {
      attr: el.getAttribute("style"),
      value: el.style.getPropertyValue("scrollbar-width"),
      priority: el.style.getPropertyPriority("scrollbar-width"),
    });
    el.style.setProperty("scrollbar-width", "none", "important");
    return true;
  }

  // Apply the hiding to the whole page. Returns how many elements got the inline style.
  function hideScrollbars() {
    sbOn = true;
    addSbStyle(document);
    let n = 0;
    if (hideInline(document.documentElement)) n++;
    for (const el of allElements()) {
      if (el.shadowRoot) addSbStyle(el.shadowRoot);
      if (el.hasAttribute("data-fps-ui")) continue;
      if (sbCandidate(el, getComputedStyle(el)) && hideInline(el)) n++;
    }
    return n;
  }

  // Compare two style attribute strings by meaning (property order and spacing are normalised).
  const sameStyle = (() => {
    let probe = null;
    const norm = (s) => {
      probe = probe || document.createElement("div");
      probe.setAttribute("style", s || "");
      return probe.style.cssText;
    };
    return (a, b) => norm(a) === norm(b);
  })();

  function restoreScrollbars() {
    for (const [el, o] of sbInline) {
      if (o.value) el.style.setProperty("scrollbar-width", o.value, o.priority);
      else el.style.removeProperty("scrollbar-width");
      // Put the original attribute string back byte for byte, unless the page changed
      // other inline styles meanwhile (then keep its changes; only ours is gone).
      if (sameStyle(el.getAttribute("style"), o.attr)) {
        if (o.attr === null) el.removeAttribute("style");
        else el.setAttribute("style", o.attr);
      }
    }
    sbInline.clear();
    for (const s of sbStyleEls) s.remove();
    sbStyleEls = [];
    sbOn = false;
  }

  // Scrollbars of one element. Classic scrollbars have a measurable gutter; overlay scrollbars
  // take no space, so they are reported as "possible" whenever the element overflows on that
  // axis and its computed scrollbar-width is not "none".
  function scrollbarsOf(el, cs) {
    const isRoot = el === document.documentElement;
    const bl = parseFloat(cs.borderLeftWidth) || 0, br = parseFloat(cs.borderRightWidth) || 0;
    const bt = parseFloat(cs.borderTopWidth) || 0, bb = parseFloat(cs.borderBottomWidth) || 0;
    const gutterV = Math.max(0, Math.round(isRoot ? innerWidth - el.clientWidth : el.offsetWidth - bl - br - el.clientWidth));
    const gutterH = Math.max(0, Math.round(isRoot ? innerHeight - el.clientHeight : el.offsetHeight - bt - bb - el.clientHeight));
    const ovY = el.scrollHeight > el.clientHeight + 1 && (isRoot || scrollsCss(cs.overflowY) || el.tagName === "TEXTAREA");
    const ovX = el.scrollWidth > el.clientWidth + 1 && (isRoot || scrollsCss(cs.overflowX) || el.tagName === "TEXTAREA");
    const sbw = cs.scrollbarWidth || "(unsupported)";
    const cssHides = sbw === "none";
    const out = [];
    if (gutterV > 0) out.push({ orientation: "vertical", kind: "classic", size: gutterV });
    else if (ovY && !cssHides) out.push({ orientation: "vertical", kind: "overlay (shown while scrolling)", size: OVERLAY_SB_PX });
    if (gutterH > 0) out.push({ orientation: "horizontal", kind: "classic", size: gutterH });
    else if (ovX && !cssHides) out.push({ orientation: "horizontal", kind: "overlay (shown while scrolling)", size: OVERLAY_SB_PX });
    return { bars: out, scrollbarWidth: sbw, inline: el.style.getPropertyValue("scrollbar-width") || "", gutterV, gutterH, ovX, ovY };
  }

  function ruleFor(el, sb) {
    if (sb.scrollbarWidth === "none") {
      if (sb.inline === "none" && sbInline.has(el)) return "hidden: inline scrollbar-width:none (ours)";
      if (sbOn) return "hidden: stylesheet scrollbar-width:none (ours)";
      return "hidden by the page itself (scrollbar-width:none)";
    }
    if (!sbOn) return `not hidden (capture not running): scrollbar-width=${sb.scrollbarWidth}`;
    if (sb.bars.some((b) => b.kind === "classic")) return `NOT hidden: page rule wins (scrollbar-width=${sb.scrollbarWidth}, classic gutter remains)`;
    return `NOT hidden: page rule wins (scrollbar-width=${sb.scrollbarWidth})`;
  }

  // Every scrollbar that could be visible right now. With fix=true, elements that still show one
  // (e.g. created after prepare, or a page rule that won) get the inline style now.
  function scrollbarReport({ fix = false, limit = 40 } = {}) {
    const visible = [];
    let checked = 0, fixed = 0;
    const els = [document.documentElement, ...allElements()];
    for (const el of els) {
      if (el !== document.documentElement && el.hasAttribute("data-fps-ui")) continue;
      if (fix && el.shadowRoot) addSbStyle(el.shadowRoot);
      const cs = getComputedStyle(el);
      if (!sbCandidate(el, cs)) continue;
      if (!el.clientWidth && !el.clientHeight && el !== document.documentElement) continue;
      checked++;
      let sb = scrollbarsOf(el, cs);
      if (!sb.bars.length) continue;
      const entry = { element: el === document.documentElement ? "html (page viewport)" : describe(el), bars: sb.bars, scrollbarWidth: sb.scrollbarWidth, rule: ruleFor(el, sb) };
      if (fix && sbOn) {
        if (hideInline(el)) {
          fixed++;
          entry.lateFix = "inline style added during the capture" + (sb.bars.some((b) => b.kind === "classic") ? " (layout may shift)" : "");
          void el.offsetWidth;
          sb = scrollbarsOf(el, getComputedStyle(el));
          entry.after = sb.bars.length ? sb.bars : "hidden";
          if (!sb.bars.length) entry.rule = ruleFor(el, sb);
        }
      }
      if (visible.length < limit) visible.push(entry);
      else visible.truncated = true;
    }
    return { checked, visible, fixed };
  }

  // Strips of the captured region that the target's own scrollbar still covers (CSS px).
  // Used by the stitcher as a CSS-independent fallback: they are cropped from every frame.
  function targetStrip() {
    const el = scroller || document.documentElement;
    const sb = scrollbarsOf(el, getComputedStyle(el));
    const strip = { right: 0, bottom: 0 };
    for (const b of sb.bars) {
      // An inner scroller's classic scrollbar lies outside its client box, so it is outside the region.
      if (scroller && b.kind === "classic") continue;
      if (b.orientation === "vertical") strip.right = Math.max(strip.right, b.size);
      else strip.bottom = Math.max(strip.bottom, b.size);
    }
    strip.right = Math.min(strip.right, Math.floor(region.width / 4));
    strip.bottom = Math.min(strip.bottom, Math.floor(region.height / 4));
    return strip;
  }

  // ---------------------------------------------------------------- settle
  function imagesPending() {
    const imgs = document.images;
    for (let i = 0; i < imgs.length && i < 3000; i++) {
      const im = imgs[i];
      if (im.complete) continue;
      const r = im.getBoundingClientRect();
      if (r.width && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) return true;
    }
    return false;
  }

  // Resolve once the DOM had no mutations for `quiet` ms and visible images are loaded (or `max` passed).
  async function waitQuiet(quiet = QUIET_MS, max = MAX_SETTLE_MS) {
    const t0 = performance.now();
    let last = t0;
    let mutations = 0;
    const mo = new MutationObserver((recs) => {
      for (const r of recs) {
        if (r.type === "attributes" && r.attributeName && r.attributeName.startsWith("data-fps")) continue;
        mutations++;
        last = performance.now();
      }
    });
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    try {
      for (;;) {
        const now = performance.now();
        if (now - t0 >= max) return { ms: Math.round(now - t0), mutations, timedOut: true };
        if (now - last >= quiet && !imagesPending()) return { ms: Math.round(now - t0), mutations, timedOut: false };
        await sleep(40);
      }
    } finally {
      mo.disconnect();
    }
  }

  // ---------------------------------------------------------------- 1. scan
  function scan() {
    const root = document.scrollingElement || document.documentElement;
    const winExtent = root.scrollHeight - innerHeight;
    const winScrolls = winExtent > 50 && canScrollY(root);
    const seen = new Set([root, document.documentElement]);
    const list = [];

    for (const el of [document.body, ...allElements()]) {
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const ch = el.clientHeight, sh = el.scrollHeight;
      if (ch < 80 || sh <= ch + 4) continue;
      const cs = getComputedStyle(el);
      const c = {
        el, desc: describe(el), clientWidth: el.clientWidth, clientHeight: ch, scrollHeight: sh, extent: sh - ch,
        overflowY: cs.overflowY, position: cs.position, shown: null, probe: null, visible: null, visibleArea: 0,
        hit: null, score: 0, reject: null, status: "",
      };
      list.push(c);
      if (!/(auto|scroll|overlay|hidden)/.test(cs.overflowY)) { c.reject = `overflow-y is ${cs.overflowY}`; continue; }
      c.shown = isShown(el);
      if (!c.shown) { c.reject = "not visible (display/visibility/opacity)"; continue; }
      c.probe = canScrollY(el);
      if (!c.probe) { c.reject = "probe: did not move when scrolled 1px"; continue; }
      const vr = clipToAncestors(el, clientRect(el));
      c.visible = round(vr);
      c.visibleArea = Math.round(vr.width * vr.height);
      if (vr.width < 40 || vr.height < 40) { c.reject = "off-screen / clipped away"; c.offscreen = true; continue; }
      c.hit = hitRatio(el, vr);
    }

    // Covered by something else (inactive tab behind the active one, overlay)? Only trust this
    // when at least one candidate is on top: a transparent overlay could otherwise reject everything.
    const live = list.filter((c) => !c.reject);
    if (live.some((c) => c.hit > 0)) {
      for (const c of live) if (c.hit === 0) c.reject = "covered by other elements";
    }
    for (const c of list) {
      if (c.reject) continue;
      if (c.extent < MIN_EXTENT) { c.reject = `scrolls only ${c.extent}px (incidental overflow)`; continue; }
      c.score = Math.round(c.visibleArea * (/hidden/.test(c.overflowY) ? 0.5 : 1) * (0.5 + 0.5 * c.hit));
    }
    return { list, winExtent, winScrolls, vpArea: innerWidth * innerHeight };
  }

  function candidateFor(el, sc) {
    let c = sc.list.find((x) => x.el === el);
    if (!c) {
      const vr = clipToAncestors(el, clientRect(el));
      c = {
        el, desc: describe(el), clientWidth: el.clientWidth, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight,
        extent: el.scrollHeight - el.clientHeight, overflowY: getComputedStyle(el).overflowY, visible: round(vr),
        visibleArea: Math.round(vr.width * vr.height), hit: null, score: 0, reject: null, status: "",
      };
      sc.list.push(c);
    }
    c.reject = null;
    return c;
  }

  // ---------------------------------------------------------------- 2. choose
  function choose(sc, dbg) {
    if (pickedEl === null) { dbg.reason = "picked by you: whole page"; return null; }
    if (pickedEl) { dbg.reason = "picked by you"; return candidateFor(pickedEl, sc); }

    const live = sc.list.filter((c) => !c.reject).sort((a, b) => b.score - a.score);
    const best = live[0];
    if (!best) {
      dbg.reason = sc.winScrolls ? "no inner scroller; the page itself scrolls" : "nothing scrolls (single frame)";
      return null;
    }
    const pct = Math.round((best.visibleArea / sc.vpArea) * 100);
    if (sc.winScrolls) {
      if (pct < 30) { dbg.reason = `the page scrolls and the largest inner scroller covers only ${pct}% of the screen`; return null; }
      if (sc.winExtent >= best.extent) { dbg.reason = "the page scrolls at least as far as the largest inner scroller"; return null; }
    } else if (pct < 8) {
      dbg.reason = `largest scroller covers only ${pct}% of the screen; capturing the page`;
      return null;
    }
    dbg.reason = `largest visible scroller (${pct}% of the screen)`;
    return best;
  }

  // ---------------------------------------------------------------- 3. expand nested scrollers
  // Let a nested scroller's content flow into its container: drop its height limit and clipping,
  // then do the same for each ancestor (up to the container) that now overflows.
  function expandOne(D, T) {
    const mark = touched.length;
    const before = D.scrollHeight;
    const stop = T || document.body;
    for (let el = D; el && el !== stop && el !== document.documentElement; el = parentOf(el)) {
      if (el !== D && el.scrollHeight <= el.clientHeight + 1) continue;
      const cs = getComputedStyle(el);
      const parent = parentOf(el);
      const pcs = parent ? getComputedStyle(parent) : null;
      const props = { height: "auto", "max-height": "none", overflow: "visible", contain: "none" };
      if (pcs && /flex/.test(pcs.display) && pcs.flexDirection.startsWith("column")) props.flex = "0 0 auto";
      if ((cs.position === "absolute" || cs.position === "fixed") && cs.top !== "auto" && cs.bottom !== "auto") props.bottom = "auto";
      setStyles(el, props);
    }
    void D.offsetHeight; // force layout
    if (D.scrollHeight > D.clientHeight + 4) {
      const reason = `still clipped after expanding (${D.clientHeight}/${D.scrollHeight}px)`;
      restoreStyles(mark);
      return { ok: false, reason };
    }
    return { ok: true, height: before, styles: touched.length - mark };
  }

  function expandNested(sc, primary, dbg) {
    const T = primary ? primary.el : null;
    const tW = primary ? Math.max(primary.visible ? primary.visible.w : 0, primary.clientWidth * 0.5) : innerWidth;
    const nested = sc.list
      .filter((c) => c !== primary && c.el !== T)
      .filter((c) => !c.reject || c.offscreen) // nested scrollers below the fold are fine
      .filter((c) => c.shown && c.probe && c.extent >= MIN_EXTENT)
      .filter((c) => (T ? containsDeep(T, c.el) : !insideFixed(c.el) && c.position !== "fixed"))
      .sort((a, b) => depth(a.el) - depth(b.el));
    const virtualized = [];

    for (const c of nested) {
      if (virtualized.some((v) => containsDeep(v, c.el))) { c.status = "inside a virtualized list"; continue; }
      if (c.clientWidth < tW * 0.5 || c.clientHeight < 120) { c.status = "nested, too small to expand"; continue; }
      if (looksVirtualized(c.el)) {
        virtualized.push(c.el);
        c.status = "nested, virtualized (not expanded)";
        dbg.notes.push(`${c.desc} looks virtualized: it is scrolled frame by frame instead of expanded`);
        // A big virtualized list inside the primary: it is the real content, scroll it instead.
        if (T && pickedEl === undefined && c.visibleArea >= 0.4 * primary.visibleArea) {
          restoreStyles(0);
          expandedEls = [];
          for (const x of nested) if (/^expanded/.test(x.status)) x.status = "expansion undone";
          c.status = "chosen (virtualized list inside the main scroller)";
          dbg.reason += `; switched to the virtualized list inside it`;
          return c;
        }
        continue;
      }
      rememberScroll(c.el);
      const res = expandOne(c.el, T);
      if (res.ok) {
        expandedEls.push(c.el);
        c.status = `expanded (${res.height}px of content now flows into the ${T ? "main scroller" : "page"})`;
      } else {
        c.status = `expand failed: ${res.reason}`;
      }
    }
    return primary;
  }

  // ---------------------------------------------------------------- overlays (fixed / sticky / headroom)
  // Headers, promo banners, cookie bars… must appear once (frame 0), not in every frame.
  // They are found again after EVERY scroll (sites make headers fixed only after scrolling, or
  // re-render them as new nodes), hidden with opacity (children can't override it, unlike
  // visibility) with transitions/animations off (nothing can fade them back in), and a
  // MutationObserver re-hides anything that changes between the scan and the capture.
  const HIDE_PROPS = { opacity: "0", visibility: "hidden", "pointer-events": "none", transition: "none", animation: "none" };
  let hideEnabled = true;
  let frameIndex = 0;
  const hiddenMap = new Map();        // element -> its own inline values of HIDE_PROPS
  let prepareOverlays = new WeakSet(); // overlays seen at prepare() (scrollY = 0)
  let prepareDescs = new Set();
  let prepareNodes = new WeakSet();    // every element that existed at prepare()
  const rect0 = new WeakMap();         // transformed elements: position at prepare()
  const descRect0 = new Map();
  let overlayMO = null;
  let observedRoots = new Set();
  let moHides = 0;
  let rescanTimer = 0;
  let lastRescan = 0;

  // Only the longhands: Chrome reads "animation: none" back as "auto ease 0s 1 normal none running none",
  // so comparing the shorthands would never recognise an element we hid.
  const isHiddenByUs = (el) =>
    ["opacity", "visibility", "pointer-events"].every((p) => el.style.getPropertyValue(p) === HIDE_PROPS[p] && el.style.getPropertyPriority(p) === "important");

  function hideEl(el) {
    if (isHiddenByUs(el)) return false;
    if (!hiddenMap.has(el)) {
      const props = Object.keys(HIDE_PROPS).map((p) => [p, el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]);
      hiddenMap.set(el, Object.assign(props, { attr: el.getAttribute("style"), css: el.style.cssText }));
    }
    for (const [p, v] of Object.entries(HIDE_PROPS)) el.style.setProperty(p, v, "important");
    return true;
  }
  function unhideEl(el) {
    const saved = hiddenMap.get(el);
    if (!saved) return false;
    for (const [p, v, pr] of saved) {
      if (v) el.style.setProperty(p, v, pr);
      else el.style.removeProperty(p);
    }
    // Nothing else changed meanwhile: give the attribute back verbatim (Chrome re-serialises it otherwise).
    if (el.style.cssText === saved.css) {
      if (saved.attr === null) el.removeAttribute("style");
      else el.setAttribute("style", saved.attr);
    }
    hiddenMap.delete(el);
    return true;
  }

  // The box a sticky element sticks to: its nearest ancestor that clips/scrolls, else the viewport.
  function stickyBox(el) {
    for (let a = parentOf(el); a && a !== document.documentElement; a = parentOf(a)) {
      if (a === document.body) {
        const h = getComputedStyle(document.documentElement);
        if (h.overflowX === "visible" && h.overflowY === "visible") continue; // body overflow goes to the viewport
      }
      const cs = getComputedStyle(a);
      if (cs.display === "contents") continue;
      const clips = (v) => v !== "visible" && v !== "clip";
      if (clips(cs.overflowX) || clips(cs.overflowY)) {
        // Sticky elements stick to the scrollport minus the container's padding.
        const b = clientRect(a);
        const pt = parseFloat(cs.paddingTop) || 0, pb = parseFloat(cs.paddingBottom) || 0;
        return { ...b, top: b.top + pt, bottom: b.bottom - pb };
      }
    }
    return viewportRect();
  }

  // A sticky element is an overlay only while it is stuck (or pushed) at its edge; at its own
  // place in the page it is content and must stay visible.
  function isStuck(cs, r, box) {
    const t = parseFloat(cs.top), b = parseFloat(cs.bottom);
    if (!isNaN(t) && r.top <= box.top + t + 1.5 && r.bottom > box.top) return true;
    if (!isNaN(b) && r.bottom >= box.bottom - b - 1.5 && r.top < box.bottom) return true;
    return false;
  }

  // Decide what an element is. Returns null for ordinary content.
  function classify(el, cs, r) {
    const pos = cs.position;
    let kind = null;
    if (pos === "fixed") kind = "fixed";
    else if (pos === "sticky") kind = "sticky";
    else if (pos === "absolute" && cs.transform !== "none" && r.width >= innerWidth * 0.5 && r.height > 0 &&
      r.height < innerHeight * 0.35 && (Math.abs(r.top) <= 2 || Math.abs(r.bottom - innerHeight) <= 2)) kind = "transformed";
    // Floating buttons over an inner scroll area (scroll-to-bottom, search, badges): absolutely positioned in
    // a wrapper around the scroller, not inside it, so the content slides under them like under a fixed bar.
    else if (pos === "absolute" && scroller && !containsDeep(scroller, el) && !containsDeep(el, scroller)) kind = "floating";
    if (!kind) return null;
    if (kind === "fixed") r = paintedRect(el, r);
    const out = { kind, hide: false, frame0: false, reason: "", rect: r };
    const keep = (reason) => ((out.reason = reason), out);
    if (!r.width || !r.height) return keep("no size");
    if (scroller && containsDeep(el, scroller)) return keep("contains the scroller");
    if (expandedEls.some((x) => containsDeep(el, x))) return keep("contains expanded content");
    const inContent = scroller ? containsDeep(scroller, el) : kind !== "fixed";
    const ov = intersect(r, region);
    if (scroller && !inContent && ov.width * ov.height < 1) return keep("outside the captured area");
    if (kind === "fixed" && r.width * r.height > 0.6 * innerWidth * innerHeight) return keep("covers most of the screen (app shell / overlay)");
    if (kind === "floating" && r.width * r.height > 0.25 * region.width * region.height) return keep("large absolute box next to the scroller (layout)");
    if (kind === "sticky") {
      if (r.height > 0.5 * region.height) return keep("tall sticky element (it is content)");
      if (ov.width * ov.height < 1) return keep("sticky, not in view");
      if (!isStuck(cs, r, stickyBox(el))) return keep("sticky, at its own place in the page (not stuck)");
    }
    if (kind === "transformed") {
      const desc = describe(el);
      const r0 = rect0.get(el) || descRect0.get(desc);
      if (frameIndex === 0) {
        rect0.set(el, r);
        descRect0.set(desc, r);
        return keep("transformed bar at the edge (reference position recorded)");
      }
      if (!r0 || Math.abs(r0.top - r.top) > 2) return keep("transformed, moves with the page");
    }
    // A bar stuck to the bottom of the captured area would cover content in every frame,
    // including the first one: hide it from the start.
    out.frame0 = kind === "fixed" && ov.height > 0 && ov.top >= region.top + region.height / 2 && r.height < region.height * 0.35;
    out.hide = true;
    out.reason = out.frame0 ? "bottom bar (hidden in every frame)" : `${kind} overlay`;
    return out;
  }

  const shouldHide = (c) => hideEnabled && c && c.hide && (frameIndex > 0 || c.frame0);

  function originOf(el, desc) {
    if (prepareOverlays.has(el)) return "in the start list";
    if (prepareNodes.has(el)) return "NEW: existed at start, became fixed/sticky after scrolling";
    if (prepareDescs.has(desc)) return "NEW: re-rendered (new node replacing one from the start list)";
    return "NEW: node created after the start";
  }

  // Scan the page (including open shadow roots) and hide / show overlays for the current frame.
  function refreshOverlays({ allowUnhide = true, record = true } = {}) {
    const list = [];
    const seen = new Set();
    let changed = 0;
    const edge = { top: 0, bottom: 0 }; // overlays left visible at the top/bottom edge of the area (CSS px)
    for (const el of allElements()) {
      if (el.shadowRoot) observeRoot(el.shadowRoot);
      if (el.hasAttribute("data-fps-ui")) continue;
      const cs = getComputedStyle(el);
      if (cs.position === "static" || cs.position === "relative") continue;
      const c = classify(el, cs, el.getBoundingClientRect());
      if (!c) continue;
      const r = c.rect;
      seen.add(el);
      const wasHidden = hiddenMap.has(el);
      const hide = shouldHide(c);
      const before = { visibility: cs.visibility, opacity: cs.opacity };
      if (hide) { if (hideEl(el)) changed++; }
      else if (wasHidden && allowUnhide) { unhideEl(el); changed++; }
      if (c.hide && !hide && cs.visibility !== "hidden" && +cs.opacity > 0) {
        if (r.top <= region.top + 2 && r.bottom > region.top) edge.top = Math.max(edge.top, Math.round(r.bottom - region.top));
        if (r.bottom >= region.bottom - 2 && r.top < region.bottom) edge.bottom = Math.max(edge.bottom, Math.round(region.bottom - r.top));
      }
      if (record) {
        const desc = describe(el);
        list.push({
          element: desc, kind: c.kind, rect: round(r), zIndex: cs.zIndex,
          visibility: wasHidden ? "(hidden by us)" : before.visibility, opacity: wasHidden ? "(hidden by us)" : before.opacity,
          transform: cs.transform !== "none" ? cs.transform : "", transition: cs.transitionDuration !== "0s" ? cs.transitionDuration : "",
          hidden: hide, reason: c.reason, origin: originOf(el, desc),
        });
      }
    }
    if (allowUnhide) {
      for (const el of [...hiddenMap.keys()]) if (!seen.has(el)) { unhideEl(el); changed++; }
    }
    lastRescan = performance.now();
    // Most relevant first: hidden and new ones.
    list.sort((a, b) => (b.hidden - a.hidden) || (a.origin.startsWith("NEW") ? -1 : 0) - (b.origin.startsWith("NEW") ? -1 : 0));
    return { list: list.slice(0, 60), total: list.length, changed, edge };
  }

  // ---- MutationObserver: catch headers that turn fixed or get re-rendered between scan and capture
  function observeRoot(root) {
    if (!overlayMO || observedRoots.has(root)) return;
    observedRoots.add(root);
    overlayMO.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style"] });
  }
  function checkOne(el) {
    if (!(el instanceof Element) || !el.isConnected || el.hasAttribute("data-fps-ui")) return;
    const cs = getComputedStyle(el);
    if (cs.position === "static" || cs.position === "relative") return;
    if (shouldHide(classify(el, cs, el.getBoundingClientRect())) && hideEl(el)) moHides++;
  }
  function onMutations(records) {
    if (!hideEnabled) return;
    let broad = false;
    for (const rec of records) {
      if (rec.type === "attributes") {
        checkOne(rec.target);
        // A class on a container (e.g. <body class="scrolled">) can make descendants fixed.
        if (rec.attributeName === "class" && rec.target.firstElementChild) broad = true;
      } else {
        for (const n of rec.addedNodes) {
          if (n.nodeType !== 1) continue;
          checkOne(n);
          const sub = n.querySelectorAll("*");
          for (let i = 0; i < sub.length && i < 400; i++) checkOne(sub[i]);
          if (n.shadowRoot) observeRoot(n.shadowRoot);
        }
      }
    }
    if (broad && !rescanTimer) {
      // Full rescan, at most every 150ms, before the next paint when possible.
      const wait = Math.max(0, 150 - (performance.now() - lastRescan));
      rescanTimer = setTimeout(() => requestAnimationFrame(() => {
        rescanTimer = 0;
        if (overlayMO) refreshOverlays({ allowUnhide: false, record: false });
      }), wait);
    }
  }
  function startObserver() {
    overlayMO = new MutationObserver(onMutations);
    observedRoots = new Set();
    observeRoot(document.documentElement);
    for (const el of allElements()) if (el.shadowRoot) observeRoot(el.shadowRoot);
  }
  function stopObserver() {
    if (overlayMO) overlayMO.disconnect();
    overlayMO = null;
    observedRoots = new Set();
    clearTimeout(rescanTimer);
    rescanTimer = 0;
  }

  // ---------------------------------------------------------------- scrolling
  // Inner scroller that is wider than its box: with wideFull it is scrolled sideways too
  // (columns of frames, like a wide page); otherwise it is clipped at its edge, as on screen.
  const wideExtra = () => (scroller && wideFull ? Math.max(0, scroller.scrollWidth - scroller.clientWidth) : 0);
  const doScroll = (x, y) => {
    if (scroller) scroller.scrollTo({ top: y, left: wideExtra() > 4 ? x : 0, behavior: "instant" });
    else window.scrollTo({ top: y, left: x, behavior: "instant" });
  };
  const currentPos = () => (scroller ? { x: wideExtra() > 4 ? Math.round(scroller.scrollLeft) : 0, y: scroller.scrollTop } : { x: window.scrollX, y: window.scrollY });
  const targetSize = () => {
    if (scroller) {
      const extra = wideExtra();
      return { fullWidth: Math.max(1, Math.floor(region.width) + (extra > 4 ? extra : 0)), fullHeight: scroller.scrollHeight };
    }
    const de = document.documentElement, b = document.body;
    return {
      fullWidth: Math.max(de.scrollWidth, b ? b.scrollWidth : 0, innerWidth),
      fullHeight: Math.max(de.scrollHeight, b ? b.scrollHeight : 0, innerHeight),
    };
  };

  // ---------------------------------------------------------------- picker
  function pick() {
    return new Promise((resolve) => {
      const box = document.createElement("div");
      const tip = document.createElement("div");
      box.setAttribute("data-fps-ui", "");
      tip.setAttribute("data-fps-ui", "");
      box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:2px solid #673ce6;" +
        "background:rgba(103,60,230,.12);border-radius:3px;left:0;top:0;width:0;height:0";
      tip.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;left:50%;bottom:16px;transform:translateX(-50%);" +
        "background:#1d1e20;color:#fff;font:13px/1.4 system-ui,-apple-system,sans-serif;padding:8px 12px;border-radius:8px;" +
        "box-shadow:0 4px 16px rgba(0,0,0,.3);max-width:80vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
      tip.textContent = "Hover the area to capture, then click. ↑/↓ outer/inner area · Esc cancels";
      document.documentElement.append(box, tip);

      const cache = new WeakMap();
      const isScroller = (el) => {
        if (cache.has(el)) return cache.get(el);
        const ok = el.clientHeight >= 60 && el.scrollHeight > el.clientHeight + 4 &&
          /(auto|scroll|overlay|hidden)/.test(getComputedStyle(el).overflowY) && canScrollY(el);
        cache.set(el, ok);
        return ok;
      };
      let chain = [null];
      let idx = 0;
      let lastTarget = null;
      const show = () => {
        const el = chain[idx];
        const r = el ? clipToAncestors(el, clientRect(el)) : viewportRect();
        Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
        const what = el ? `${describe(el)} · ${el.clientHeight}/${el.scrollHeight}px` : "Whole page";
        tip.textContent = `${what} — click to capture · ↑/↓ outer/inner · Esc cancels`;
      };
      const onMove = (e) => {
        const t = e.composedPath()[0];
        if (!(t instanceof Element) || t === lastTarget) return;
        lastTarget = t;
        chain = [];
        for (let n = t; n && n !== document.documentElement; n = parentOf(n)) if (isScroller(n)) chain.push(n);
        chain.push(null);
        idx = 0;
        show();
      };
      const block = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
      const finish = (result) => {
        pickerCleanup();
        resolve(result);
      };
      const onClick = (e) => {
        block(e);
        pickedEl = chain[idx];
        finish({ ok: true, desc: describe(pickedEl) });
      };
      const onKey = (e) => {
        if (e.key === "Escape") { block(e); finish({ cancelled: true }); }
        else if (e.key === "ArrowUp") { block(e); idx = Math.min(chain.length - 1, idx + 1); show(); }
        else if (e.key === "ArrowDown") { block(e); idx = Math.max(0, idx - 1); show(); }
        else if (e.key === "Enter") { onClick(e); }
      };
      const opts = { capture: true };
      const swallow = ["pointerdown", "pointerup", "mousedown", "mouseup", "dblclick", "contextmenu"];
      window.addEventListener("mousemove", onMove, opts);
      window.addEventListener("click", onClick, opts);
      window.addEventListener("keydown", onKey, opts);
      for (const t of swallow) window.addEventListener(t, block, opts);
      pickerCleanup = () => {
        window.removeEventListener("mousemove", onMove, opts);
        window.removeEventListener("click", onClick, opts);
        window.removeEventListener("keydown", onKey, opts);
        for (const t of swallow) window.removeEventListener(t, block, opts);
        box.remove();
        tip.remove();
        pickerCleanup = null;
      };
      show();
    });
  }

  // ---------------------------------------------------------------- layout check
  // Size of the captured box, to prove every frame used the same layout as frame 0.
  let layout0 = null;
  function layoutNow() {
    const el = scroller || document.documentElement;
    const r = scroller ? scroller.getBoundingClientRect() : { left: 0, top: 0 };
    return { clientWidth: el.clientWidth, clientHeight: el.clientHeight, scrollWidth: el.scrollWidth, left: Math.round(r.left), top: Math.round(r.top) };
  }
  function layoutShift(now) {
    if (!layout0) return null;
    const d = [];
    for (const k of ["clientWidth", "clientHeight", "left", "top"]) if (Math.abs(now[k] - layout0[k]) > 0.5) d.push(`${k} ${layout0[k]} -> ${now[k]}`);
    return d.length ? d.join(", ") : null;
  }

  // ---------------------------------------------------------------- API used by background.js
  window.__fps = {
    version: VERSION,
    pick,

    async prepare(opts = {}) {
      const t0 = performance.now();
      const dbg = { version: VERSION, reason: "", notes: [] };
      hideEnabled = opts.hideFixed !== false;
      frameIndex = 0;
      if (!hideEnabled) dbg.notes.push("hiding sticky/fixed elements is turned off (overlap-and-crop only)");
      savedWin = { x: window.scrollX, y: window.scrollY };
      wideFull = opts.wideContent === "full";

      // Scrollbars: look at them as the page shows them, then hide them all BEFORE anything is
      // measured. With classic scrollbars hiding changes widths (and can re-wrap text), so the
      // scan, the region and frame 0 must all see the final layout.
      dbg.scrollbarsBeforeHiding = scrollbarReport().visible;
      if (opts.hideScrollbars !== false) {
        dbg.scrollbarInlineHidden = hideScrollbars();
        void document.documentElement.offsetHeight; // force layout with the scrollbars gone
        await raf2();
      } else {
        dbg.notes.push("hiding scrollbars with CSS is turned off (crop fallback only)");
      }

      const sc = scan();
      dbg.window = { scrollExtent: sc.winExtent, scrolls: sc.winScrolls, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio };
      let primary = choose(sc, dbg);
      if (opts.expand !== false) primary = expandNested(sc, primary, dbg);
      else dbg.notes.push("expanding inner scroll areas is turned off");
      scroller = primary ? primary.el : null;
      if (primary) primary.status = primary.status || "chosen";

      if (scroller) {
        // Remember the scroll position of the scroller and of every ancestor we may move.
        for (let n = scroller; n; n = parentOf(n)) rememberScroll(n);
        scroller.setAttribute("data-fps-scroller", "");
      }

      // Disable smooth scrolling so frames line up exactly (scrollbars are already hidden).
      styleEl = document.createElement("style");
      styleEl.setAttribute("data-fps-ui", "");
      styleEl.textContent = `html, [data-fps-scroller] { scroll-behavior: auto !important; }`;
      document.documentElement.appendChild(styleEl);

      doScroll(0, 0);
      if (scroller) {
        // If the scroller is partly outside the viewport, bring as much of it into view as possible.
        const cr = clientRect(scroller);
        if (cr.top < 0 || cr.bottom > innerHeight + 1) {
          scroller.scrollIntoView({ block: cr.height > innerHeight ? "start" : "nearest", inline: "nearest", behavior: "instant" });
          dbg.notes.push("scrolled the page to bring the scroller into view");
        }
      }
      await raf2();
      dbg.prepareSettle = await waitQuiet(QUIET_MS, MAX_SETTLE_MS);

      // Scrollbars after hiding (also catches elements whose page rule beat the stylesheet), and
      // the strip of the region the target's own scrollbar still covers (fallback crop).
      const sbAfter = scrollbarReport({ fix: opts.hideScrollbars !== false });
      dbg.scrollbarsAfterHiding = sbAfter.visible;
      if (sbAfter.fixed) { void document.documentElement.offsetHeight; await raf2(); }

      if (scroller) {
        const cr = clientRect(scroller);
        const vr = clipToAncestors(scroller, cr);
        region = { left: vr.left, top: vr.top, width: vr.width, height: vr.height, right: vr.left + vr.width, bottom: vr.top + vr.height };
        if (vr.bottom < cr.bottom - 1) {
          dbg.notes.push(`the scroller is ${Math.round(cr.bottom - vr.bottom)}px taller than the visible area; the last ${Math.round(cr.bottom - vr.bottom)}px of its content may be missing`);
        }
        if (region.width < 1 || region.height < 1) throw new Error("The chosen scroll area is not visible.");
      } else {
        region = { left: 0, top: 0, width: innerWidth, height: innerHeight, right: innerWidth, bottom: innerHeight };
      }

      const scrollbarStrip = targetStrip();
      if (scrollbarStrip.right || scrollbarStrip.bottom) {
        dbg.notes.push(`the captured area's own scrollbar could not be hidden with CSS: cropping ${scrollbarStrip.right}px on the right and ${scrollbarStrip.bottom}px at the bottom of every frame`);
      }
      layout0 = layoutNow();
      if (scroller && scroller.scrollWidth > scroller.clientWidth + 4) {
        dbg.notes.push(wideFull
          ? `content is ${scroller.scrollWidth - scroller.clientWidth}px wider than the scroll area: captured in full by also scrolling sideways`
          : `content is ${scroller.scrollWidth - scroller.clientWidth}px wider than the scroll area: clipped at its edge, as on screen (Settings → Capture wide content in full)`);
      }

      // Overlays at the start (frame 0): remembered, so later frames can tell what is new.
      prepareNodes = new WeakSet(allElements());
      prepareOverlays = new WeakSet();
      prepareDescs = new Set();
      for (const el of allElements()) {
        const cs = getComputedStyle(el);
        if (cs.position === "fixed" || cs.position === "sticky") { prepareOverlays.add(el); prepareDescs.add(describe(el)); }
      }
      dbg.overlaysAtStart = refreshOverlays().list;
      startObserver();

      dbg.region = round({ left: region.left, top: region.top, width: region.width, height: region.height });
      dbg.layout = layout0;
      dbg.chosen = primary ? primary.desc : "window (page)";
      dbg.expanded = expandedEls.map(describe);
      dbg.candidates = sc.list
        .sort((a, b) => (a.el === scroller ? -1 : b.el === scroller ? 1 : 0) || (!!a.reject - !!b.reject) || b.score - a.score)
        .slice(0, 150)
        .map((c) => ({
          element: c.desc, clientHeight: c.clientHeight, scrollHeight: c.scrollHeight, clientWidth: c.clientWidth,
          overflowY: c.overflowY, visible: c.visible, visibleArea: c.visibleArea, shown: c.shown, probe: c.probe,
          onTop: c.hit, score: c.score,
          status: c.el === scroller ? (c.status && c.status !== "chosen" ? c.status : "CHOSEN") : c.status || (c.reject ? `rejected: ${c.reject}` : "not chosen (smaller)"),
        }));
      dbg.prepareMs = Math.round(performance.now() - t0);

      return {
        mode: scroller ? "element" : "window",
        ...targetSize(),
        viewWidth: innerWidth,
        viewHeight: innerHeight,
        region, // part of the viewport that scrolls (CSS px)
        scrollbarStrip,
        title: document.title,
        url: location.href,
        debug: dbg,
      };
    },

    async scrollTo(x, y, index) {
      frameIndex = index;
      if (index > 0) refreshOverlays({ allowUnhide: false, record: false }); // hide known ones before moving
      doScroll(x, y);
      await raf2();
      const settle = await waitQuiet();
      // Scan again after the page reacted to the scroll, right before the capture.
      const ov = refreshOverlays();
      // Scrollbars right before the capture: anything still visible gets the inline style now.
      const sb = scrollbarReport({ fix: sbOn });
      if (ov.changed || sb.fixed) await raf2();
      const hides = moHides;
      moHides = 0;
      const layout = layoutNow();
      const shift = layoutShift(layout);
      return {
        ...currentPos(), ...targetSize(), settle, overlays: ov.list, overlayCount: ov.total, observerHides: hides, edge: ov.edge,
        scrollbars: sb.visible, scrollbarsFixed: sb.fixed, layout, layoutShift: shift,
      };
    },

    // Called when a frame came out blank: give lazy content more time.
    async settleMore() {
      await raf2();
      const s = await waitQuiet(400, 3000);
      await sleep(300);
      const ov = refreshOverlays();
      if (ov.changed) await raf2();
      return { ...s, overlays: ov.list, overlayCount: ov.total, edge: ov.edge };
    },

    restore() {
      if (pickerCleanup) pickerCleanup();
      stopObserver();
      for (const el of [...hiddenMap.keys()]) unhideEl(el);
      restoreStyles(0);
      if (styleEl) styleEl.remove();
      if (scroller) scroller.removeAttribute("data-fps-scroller");
      restoreScrollbars();
      for (const [el, p] of savedScroll) el.scrollTo({ top: p.top, left: p.left, behavior: "instant" });
      savedScroll.clear();
      if (savedWin) window.scrollTo({ top: savedWin.y, left: savedWin.x, behavior: "instant" });
      delete window.__fps;
    },
  };
})();
