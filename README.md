# Full Page Screenshot (Chrome extension)

## Install
1. Unzip, then open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `fullpage-screenshot` folder.
4. Pin the extension from the puzzle-piece menu.

## Use
- Click the icon (or press **Cmd+Shift+P** on Mac, **Alt+Shift+P** on Windows/Linux) on any page. Progress shows on the icon badge.
- **Capture a scroll area…** (right-click the page, or right-click the extension icon): hover the area you want, it is
  outlined in purple; **↑ / ↓** switch to the outer / inner scroll area, **click** (or Enter) to capture, **Esc** cancels.
  Use this when automatic detection picks the wrong part of a web app.
- **⚙ Settings → Keyboard shortcuts** shows the current keys for *Capture full page* and *Capture a scroll area*
  (the second has none until you set one). **Change shortcuts…** opens `chrome://extensions/shortcuts`, the only place
  Chrome lets you assign or change them; the list updates when you come back to the preview tab.
- A preview tab opens with **Copy** and **Download PNG** (▾ for JPG).
- Annotate before saving with the toolbar:
  - **Blur** (B) – drag over an area to pixelate it
  - **Text** (T) – click, type, Enter (Shift+Enter = new line)
  - **Arrow** (A), **Circle** (O), **Box** (R) – drag to draw; hold Shift for straight arrow / perfect circle / square
  - **Fill** – makes Box/Circle solid to fully block an area
  - Color, size, **Undo** (Cmd/Ctrl+Z), **Redo**, **Clear**; Esc returns to Pointer; Cmd/Ctrl+S saves PNG
- Files go to `Downloads/FullPage Screenshots/` by default. Open **⚙ Settings** to pick any folder (remembered), turn on *Ask where to save*, or *Auto-save PNG*.
- **⚙ Settings → Capture**:
  - *Expand inner scroll areas* (on by default) – see "Nested scroll areas" below.
  - *Hide sticky/fixed elements after first frame* (on by default) – headers, banners and cookie bars appear once.
    Turn it off if hiding breaks a page; repeated bars are then cropped instead (see step 5).
  - *Capture wide content in full* (off by default) – see "Scrollbars and wide content" below.
  - *Show debug info* – shows how the capture was made (also available by adding `&debug=1` to the preview URL).

## How it works
1. **Find the scroll area.** Every element that really scrolls is tested (scrolled by 1px and back, including `<body>`
   and open shadow roots). Candidates that are invisible (`display:none`, `visibility:hidden`, `opacity:0`), covered by
   other elements (e.g. an inactive tab still mounted underneath), clipped away by their parents, or that scroll only a
   few pixels are rejected. The largest visible one wins (or the whole page when the page itself scrolls further).
2. **Nested scroll areas.** Web apps often scroll a table inside a panel inside the page. Inner scroll areas that sit
   inside the chosen one (and are at least half as wide) are temporarily *expanded*: their height limit and clipping are
   removed so their content flows into the outer area, which is then captured. Every style change is undone afterwards,
   also after an error. **Virtualized lists** (rows rendered only near the scroll position, e.g. react-window / data
   grids) are detected and are *never* expanded (that would show empty space); if such a list is the main content, it is
   scrolled and captured itself.
3. **Scroll and capture.** The area is scrolled one screen at a time. After each scroll the extension waits for two
   paints, then until the page has made no DOM changes for 200 ms and images in view have loaded (max 1.5 s). Capture
   stops when the scroll position stops moving (scrollHeight is not trusted), or at 250 frames. Captures are spaced
   ≥ 550 ms apart (Chrome's limit).
4. **Blank-frame check.** Each frame's scroll area is analysed. If it is blank, or has an empty band over 40% of its
   height (content still loading), the extension waits longer (up to 3 s) and captures that frame once more.
5. **Fixed and sticky elements** (headers, promo banners, table headers, chat bubbles) appear only in the first frame.
   - They are looked for again **after every scroll**, right before the capture (also inside open shadow roots), because
     many sites make the header fixed only after scrolling, or re-render it as a new element.
   - They are hidden with `opacity:0` (plus `visibility:hidden`, `pointer-events:none`, and `transition`/`animation` off):
     a child with `visibility:visible` cannot show through, and no transition can fade the header back in.
   - While capturing, a MutationObserver hides elements that turn fixed/sticky or are re-rendered between that scan and
     the capture.
   - Sticky elements are hidden only while they are stuck to the edge; at their own place in the page they are content.
     "Headroom" headers that slide with `transform` are handled too.
   - Floating tool panels mounted as a small fixed wrapper (0×0, or just a toggle button) with the visible panel
     absolutely positioned inside it and sticking out, like the CRM Migration Tool, are measured by what they and
     their children paint, so they are hidden too.
   - Floating buttons over an inner scroll area (scroll-to-bottom arrows, search, badges) that are absolutely
     positioned in a wrapper around the scroller, not inside it, are hidden after the first frame too.
   - Never hidden: elements that contain the scroll area or expanded content, full-screen app wrappers, tall sticky
     content, and fixed things outside the captured area. Bars fixed to the bottom (cookie banners) are hidden in every
     frame, because they would otherwise cover content.
   - **Overlap-and-crop fallback** (works even when nothing can be hidden): each frame's top and bottom rows are compared
     with the first frame. If a bar repeats there (a header that could not be hidden, e.g. in a closed shadow root or
     iframe), the following frames scroll by less (screen height − bar heights) and the repeated band is cropped while
     stitching, so frames join without the bar. The frame that showed the band is re-taken if needed.
6. **Scrollbars** never appear in the image (see below).
7. **Stitch.** The first frame is used as-is (app header, sidebars); each frame's scroll area is placed at its scroll
   offset. Very tall pages are split into parts because of Chrome's canvas size limit (~32,767 px).

## Scrollbars and wide content
**Why scrollbars got into captures (fixed in 1.3.0).** On macOS, scrollbars are *overlay* scrollbars: invisible until
an element scrolls, then shown for about 1–2 s. The extension scrolls the capture area before every frame (and probes
each candidate by scrolling it 1px), and each capture happens 200–550 ms later, so the thumb of the scrolled element
was painted into every frame. Up to 1.2.0 only the page's own scrollbar (`html`/`body`) was hidden; an inner scroller
such as a modal body was not, so its vertical thumb showed at the right edge of every frame, and its horizontal bar
(present when content is wider than the modal) at the bottom of every frame. With classic scrollbars (Windows, Linux,
or pages that style `::-webkit-scrollbar`) the same bars were visible all the time and also narrowed the content.

**Now**, for the whole capture and *before anything is measured*:
- every scrollbar is hidden: a stylesheet with an id-level specificity boost (beats ordinary and `!important` page
  rules), plus inline `scrollbar-width: none !important` on every scroll container, textarea, `html` and `body`
  (beats any stylesheet, including `!important` rules in cascade layers, and disables `::-webkit-scrollbar` styles in
  Chrome 121+), plus the same stylesheet inside every open shadow root;
- the scroll candidates, the region and frame 0 are measured after hiding, so with classic scrollbars every frame has
  the same layout (the debug info checks this per frame);
- before each capture, anything still showing a scrollbar (an element created during the capture, a page rule that
  won) gets the inline style at once;
- afterwards every style is restored exactly (the original `style` attribute string is put back), also after an error.

**Fallback without CSS:** if the captured area's own scrollbar is still there after hiding, frames are taken with an
overlap of the scrollbar's thickness and the stitcher crops that strip (right edge and/or bottom) from every frame.

**Wide content** (e.g. a pasted screenshot wider than the modal): by default it is **clipped at the scroll area's edge,
exactly like on screen**. Turn on *⚙ Settings → Capture wide content in full* to also scroll the inner area sideways
(columns of frames, like a wide page); the image then gets wider by the hidden part. This roughly doubles the number of
frames for such areas. Pages that scroll as a whole have always been captured at full width; that is unchanged.

## Debug info
Turn on **⚙ Settings → Show debug info** in the preview tab. It shows:
- the captured scroller and *why* it was chosen, the region (position/size in the viewport), expanded inner scrollers;
- every scroll candidate: client/scroll height, overflow, visible area, probe result, how much of it is on top, score,
  and why it was rejected;
- every frame: scroll x/y, how much content it has ("ink"), whether it was blank or retried, whether it is identical to the
  previous frame (= the wrong element was scrolled), and how long the page took to settle;
- fixed/sticky elements at the start, and **per frame, after the scroll settled**: element, kind (fixed / sticky /
  transformed), rect, z-index, visibility, opacity, transform/transition, hidden or kept and why, and whether it was in
  the start list or is new ("became fixed/sticky after scrolling", "re-rendered", "created after the start");
- per frame: repeated band found at the top/bottom and the crop applied (overlap-and-crop);
- scrollbars **before hiding**, **after hiding** and **per frame**: element, orientation, kind (classic, or overlay =
  shown while scrolling), size, computed `scrollbar-width`, and which rule hides it or which page rule won; elements
  hidden late; the fallback crop; and any layout change against frame 0.
**Outline frames on the image** draws each frame's area on the screenshot (display only, never saved).
**Copy debug JSON** copies everything, e.g. to attach to a bug report.

## Limits
- Can't run on `chrome://` pages, the Chrome Web Store, or the PDF viewer (Chrome blocks it).
- Only one scroll area is captured in full (plus the inner areas expanded into it). Other areas beside it, such as a
  separately scrolling sidebar, appear as they are in the first frame. Use **Capture a scroll area…** to capture the
  sidebar on its own.
- A virtualized list nested inside another scroll area is captured on its own (the outer area's other content appears
  only as in the first frame).
- If the chosen area is taller than the browser window, the part below the window cannot be reached.
- Pages that change constantly (live counters, animations that edit the DOM) wait up to 1.5 s per frame.
- Overlap-and-crop compares frames with the first frame. It cannot help with a bar that is not in the first frame at the
  same place (e.g. a header that appears only after scrolling *and* cannot be hidden), with a sticky table header inside
  an app panel when hiding is off, or with a bar that is still sliding in during the capture.
- Scrollbars inside same-origin or cross-origin iframes, and inside *closed* shadow roots, cannot be reached by the
  CSS hiding. The crop fallback only covers the captured area's own scrollbar.
- Overlay scrollbars take no layout space, so JavaScript cannot tell whether one is on screen right now. The debug info
  lists them as "overlay (shown while scrolling)" whenever the element overflows and its scrollbar is not hidden. The
  fallback assumes they are 14px thick.
- Capture speed is ~2 slices/sec (Chrome's rate limit on screenshots).

## Tests
Fixtures and an automated test live in `../test` (outside this folder, so it stays clean for Load unpacked):
```
cd ../test && npm install && node run.mjs
```
See `../test/README.md`.
