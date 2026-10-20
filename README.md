# Full Page Screenshot (Chrome extension)

## Install
1. Unzip, then open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `fullpage-screenshot` folder.
4. Pin the extension from the puzzle-piece menu.

## Use
- Click the icon (or press **Cmd+Shift+P** on Mac, **Alt+Shift+P** on Windows/Linux) on any page. Progress shows on the icon badge.
- A preview tab opens with **Copy** and **Download PNG** (▾ for JPG).
- Annotate before saving with the toolbar:
  - **Blur** (B) – drag over an area to pixelate it
  - **Text** (T) – click, type, Enter (Shift+Enter = new line)
  - **Arrow** (A), **Circle** (O), **Box** (R) – drag to draw; hold Shift for straight arrow / perfect circle / square
  - **Fill** – makes Box/Circle solid to fully block an area
  - Color, size, **Undo** (Cmd/Ctrl+Z), **Redo**, **Clear**; Esc returns to Pointer; Cmd/Ctrl+S saves PNG
- Files go to `Downloads/FullPage Screenshots/` by default. Open **⚙ Settings** to pick any folder (remembered), turn on *Ask where to save*, or *Auto-save PNG*.

## How it works
Scrolls the page one viewport at a time, captures each with `chrome.tabs.captureVisibleTab`,
then stitches the slices on a canvas. Fixed/sticky elements (headers, chat bubbles) are hidden
after the first slice so they don't repeat. Very tall pages are split into parts because of
Chrome's canvas size limit (~32,767 px).

## Limits
- Can't run on `chrome://` pages, the Chrome Web Store, or the PDF viewer (Chrome blocks it).
- Pages that scroll inside an inner container are detected automatically (the biggest scrolling area is captured).
- Capture speed is ~2 slices/sec (Chrome's rate limit on screenshots).
