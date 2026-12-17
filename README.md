> [!note]
> This "fix" only works if you have KDE. It uses KDE's windows rules to manage the widget window.

# StickerDesk 🎨📌

A local-first desktop application for **Linux and Windows** built with Electron, React, TypeScript, Vite, and Three.js. Import images (or pick from the bundled Pokémon Holo Vault), remove backgrounds locally with on-device BiRefNet AI, refine cutouts in a pro-grade sticker editor, and pin interactive 2D or 3D floating sticker widgets directly to your desktop.

---

## ✨ Features

- **Local AI Background Removal (BiRefNet):**
  - Powered by **BiRefNet-general** (`onnx-community/BiRefNet-ONNX`, FP16) running locally on 64-bit CPU via `onnxruntime-node` inside an isolated worker process (`electron/server/bgWorker.ts`).
  - Downloads once on demand (~490 MB) into Electron's `userData/models/` directory with live progress tracking and runs 100% offline afterwards with zero cloud inference.
- **Pro-Level Studio Editor:**
  - **Precision Lasso Tool:** Click-point polygon segments and freehand streaming with draggable control vertices, backspace undo, and a dedicated bottom dock bar.
  - **Brush, Eraser & Edge Refinement:** Continuous radial brush feathering (`0.0–1.0` hardness), 1-click AI Edge Defringe filter, and interactive cropping (`react-easy-crop`).
  - **Die-Cut Sticker Generator:** Configurable outline dilation, custom border colors, and drop shadows.
  - **Canvas Navigation & Shortcuts:** Cursor-centered wheel zoom (`10%–800%`), Spacebar / middle-click pan, undo/redo history, and keyboard shortcuts (`Z`, `H`, `B`, `L`, `C`, `[`, `]`, `Ctrl+Z`, `Ctrl+Y`).
- **2D & 3D Desktop Sticker Widgets:**
  - **Interactive 3D Mode:** Three.js alpha-to-3D extrusion (Marching Squares silhouette tracing + Chaikin corner smoothing) with 4 physical themes (*Vinyl Die-Cut*, *Holographic Foil*, *Epoxy Dome*, *Enamel Pin*), studio softbox lighting, toggleable desktop contact shadows, configurable mouse tilt (*Still*, *Subtle 5°*, *Dynamic 15°*), and 0% idle GPU/CPU rendering when still.
  - **Smooth Dragging & Multi-Monitor Stability:** Drag widgets across displays with native `-webkit-app-region: drag` support on 3D widgets for Linux, automatic display reclamping, and in-memory dimension caching to eliminate Windows fractional DPI (`125%`/`150%`) auto-zoom drift.
  - **Native Right-Click Context Menu:** Switch between 2D and 3D modes, customize 3D theme/tilt/shadow, choose idle animations (*None*, *Float*, *Auto-Spin*, *Gentle Sway*), adjust opacity (`30%–100%`), lock position, toggle *Always on Top*, toggle *Click-Through Mode*, or remove the widget.
  - **System Tray Controls & Click-Through Recovery:**
    - Dynamic **Pinned Widgets** submenu in the System Tray to show/hide individual active widgets without stealing focus (`showInactive()` / `hide()`). *(Note: desktop widget visibility and window placement have been tested on KDE Plasma using KDE Window Rules; behavior on other Linux desktop environments/window managers may vary.)*
    - Fail-safe Click-Through recovery via:
      1. System Tray menu (*Disable Click-Through on All Widgets* / *Toggle Click-Through on All Widgets*)
      2. Global shortcuts (`Ctrl + Alt + C` / `Ctrl + Alt + Shift + C`)
      3. Studio Library Dashboard
- **Offline Pokémon Holo Vault:**
  - 92 bundled high-resolution (`734×1024`) Pokémon cards with interactive 3D holographic foil effects, live search, rarity filters, paginated browsing, and 1-click pinning to the desktop.

---

## 🛠️ Tech Stack

- **Runtime:** Electron 45 + Node.js
- **Frontend:** React 18, TypeScript 5, Vite 8, Zustand, `react-easy-crop`
- **3D Rendering:** Three.js (`^0.187.0`)
- **Local Database:** Built-in SQLite via `node:sqlite` (`DatabaseSync`, WAL mode) — zero native addon rebuilds
- **Local Server:** Express 4 with Zod 4 schema validation and per-launch cryptographic token authorization (`x-stickerdesk-token`)
- **AI / ML:** BiRefNet-general (`onnx-community/BiRefNet-ONNX`, FP16) running natively on CPU via `onnxruntime-node` & `@huggingface/transformers`
- **Logging:** `electron-log` v5 (rotating 5 MB log files across main & renderer processes)
- **Packaging:** `electron-builder` 26 (Linux `AppImage` & `snap`)

---

## 🚀 Getting Started

### Prerequisites

- Node.js v22+ (v24 recommended, matching Electron 45 and `node:sqlite` support)
- Linux (tested on KDE Plasma) or Windows 10/11

### Installation & Development

```bash
# Clone the repository
git clone https://github.com/bytebandit-07/stickerdesk.git
cd stickerdesk

# Install dependencies
npm install

# Start development mode (Vite + Electron)
npm run dev
```

### Building for Linux

```bash
# Compile TypeScript, bundle renderer, and build AppImage & Snap packages into release/
npm run build
```

Packaged artifacts are written to `release/` (git-ignored).

---

## 📐 Architecture & Key Solutions

Detailed architectural decisions and bug resolutions are documented in [`DECISIONS.md`](./DECISIONS.md).

### Isolated Native BiRefNet AI Worker
Background removal runs natively on 64-bit CPU via `onnxruntime-node` inside a forked worker process (`electron/server/bgWorker.ts`, launched with `ELECTRON_RUN_AS_NODE=1`). Model management routes (`/ai/models/status`, `/ai/models/download`, `/ai/models/remove-background`, `DELETE /ai/models`) stream the model once from Hugging Face into `userData/models/` using atomic `.part` files, cache the ONNX session between runs, and shut the worker down cleanly on app quit. The renderer Content Security Policy no longer depends on external model CDNs.

### Zero-Native-Build SQLite (`node:sqlite`)
`electron/server/db.ts` uses Node's built-in `node:sqlite` (`DatabaseSync`), eliminating `electron-rebuild` and native C++ ABI compatibility issues across Linux and Windows.

### Linux Widget Dragging, Context Menus & Tray Visibility
Frameless transparent widget windows (`type: 'toolbar'`, `resizable: true`) bind native `webContents` `context-menu` events in `WidgetManager`, apply `-webkit-app-region: drag` on unlocked 3D widgets for reliable dragging, and expose a dynamically refreshed System Tray submenu (`tray:refresh`) to toggle individual pinned widgets on/off (verified on KDE Plasma).

### Structured Diagnostics (`electron-log`)
Main-process (`electron-log/main`) and scoped renderer logging (`src/utils/logger.ts`) write rotating 5 MB log files and capture uncaught errors for debugging widget lifecycle, dragging, and AI inference timings.

### Windows Drag Auto-Zoom Bug & Fix
Transparent, frameless Electron windows on Windows with fractional display scaling (`125%`/`150%`) previously suffered from runaway size inflation during drag events. The solution combines:
1. **Authoritative In-Memory Sizing:** Cached dimensions in `WidgetManager` passed atomically via `win.setBounds({ x, y, width, height })`, preventing Windows DWM from drifting width/height during position updates.
2. **Chromium Visual Zoom Lockdown:** `disablePageZoom` sets `zoomFactor` to `1` and locks visual zoom limits `(1, 1)`.
3. **Native Non-Passive Wheel Interception:** Disables browser-level gesture zooming during dragging.

---

## 📄 License

MIT License.
