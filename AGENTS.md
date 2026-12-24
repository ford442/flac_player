# FLAC Player - Agent Documentation

This document provides essential information for AI coding agents working on the FLAC Player project.

## Project Overview

FLAC Player is a high-fidelity audio player web application with a **React/TypeScript frontend** and a **FastAPI Python backend**. It plays FLAC and WAV audio files directly in the browser and plays through **one buffered engine** (a worker-fed ring into a two-deck C++/WASM mixer in an AudioWorklet) or **native `<audio>` streaming**, with real-time WebGPU shader visualization. It also includes advanced library management: track rating, tagging, smart playlist mixing, and playlist sharing.

**Key Capabilities:**
- Play FLAC/WAV audio from URLs (HTTP/HTTPS, Google Cloud Storage)
- Two audio outputs behind one contract: **Engine** (default; sample-exact gapless, equal-power crossfade, beat sync, sinc varispeed) and **Native streaming** (`<audio>`; listening rooms)
- Real-time audio visualization using WebGPU shaders (flat waveform + 3D cube + hardware GUI modes)
- Music library management with ratings, tags, search, and filtering
- Smart Mix: auto-generate queues based on shared tags
- MusicBrainz API integration for auto-populating metadata
- AI-generated track support (parses `generation_model`, `version`, `prompt`)
- Playlist sharing with URL shortening (TinyURL)
- Cross-origin isolation enables SharedArrayBuffer rings; without it the engine moves its rings as transferred chunks

## Technology Stack

| Category | Technology |
|----------|------------|
| Frontend | React 18, TypeScript, Tailwind CSS v4 (`src/index.css`, via `postcss-loader`) plus hand-written component CSS (ShaderGUI) |
| Build System | Webpack 5 (ts-loader, postcss-loader), ESLint |
| Audio (Engine) | Worker (`workers/engineWorker.ts`: fetch / Blob reads, WASM FLAC decode, sinc resampling) → deck rings (SharedArrayBuffer + Atomics, or MessagePort chunks) → `engineProcessor.ts` AudioWorklet running the two-deck mixer (`src/engine/engine_mixer.h`) |
| Audio (Native) | `HTMLAudioElement` → `MediaElementSource` into the same graph (range requests) |
| Audio (DSP) | `dsp-chain` AudioWorklet running `src/engine/dsp_chain.h` (ReplayGain → pitch hold → EQ → rack → true-peak limiter → volume); one `public/dsp-chain.wasm` for every role |
| Visualization | WebGPU API with WGSL shaders |
| Backend | FastAPI, Pydantic v2, aiocache, httpx, uvicorn |
| Storage | JSON file persistence (`data/songs/index.json`) |
| Deployment | Static hosting, Netlify, Vercel, Python bundle-upload script (`scripts/deploy.py`) |

**Configuration Files:**
- Frontend: `package.json` (npm scripts & dependencies), `tsconfig.json`, `webpack.config.js`, `eslint.config.mjs`
- Backend (optional local dev server, see `server/README.md`): `server/requirements.txt`, `server/app.py` (single-file FastAPI app); env in `.env` / `.env.example`
- Deployment: `netlify.toml`, `vercel.json`, `scripts/deploy.py`
- There is **no** `pyproject.toml`, `setup.py`, `Cargo.toml`, or similar.

## Project Structure

```
flac_player/
├── public/                      # Static assets
│   ├── index.html              # HTML template
│   ├── dsp-chain.js            # Emscripten glue (generated; the worklets instantiate the .wasm themselves)
│   ├── dsp-chain.wasm          # dsp_chain + mixer + sinc converter + FFT + loudness (generated, committed)
│   └── dsp-source.sha256       # source hash checked by `npm run verify:wasm`
├── src/
│   ├── components/
│   │   ├── Player.tsx          # Main player UI component (~446 lines)
│   │   ├── Player.css          # Shared .track-info / .track-name / .spinner (layout is Tailwind)
│   │   ├── LibraryView.tsx     # Grid/list library containers
│   │   ├── library/            # TrackCard, TrackRow, TrackEditor, useTrackEditing
│   │   ├── rack/               # RackPanel.tsx: the DSP rack in Settings (order, PEQ curve + bands, crossfeed, convolver, A/B)
│   │   ├── QueuePanel.tsx      # Queue sidebar/panel with drag-to-reorder (~236 lines)
│   │   ├── StarRating.tsx      # Reusable star rating widget (with trash option)
│   │   ├── TagInput.tsx        # Autocomplete tag input
│   │   └── ShaderGUI/          # Hardware-inspired control panel
│   │       ├── ShaderGUI.tsx   # Main GUI orchestrator (~264 lines)
│   │       ├── TopScreen.tsx   # WebGPU canvas + track info marquee
│   │       ├── BottomScreen.tsx# Scrollable track queue
│   │       ├── Knob.tsx        # Rotary knob control
│   │       ├── Button.tsx      # Hardware-style buttons
│   │       ├── VolumeSlider.tsx# Vertical fader
│   │       ├── Chassis.tsx     # Outer chassis shell
│   │       ├── ShaderGUI.layout.css   # Chassis/grid/knobs/buttons (mirrored by WAVEFORM_LAYOUT)
│   │       └── ShaderGUI.overlays.css # Screen overlays, tooltip, URL popover
│   ├── hooks/
│   │   ├── keyboardShortcutMap.ts  # The key map (also renders KeyboardHelpModal)
│   │   ├── useKeyboardShortcuts.ts # Dispatches the map; yields keys a focused control uses
│   │   ├── useBeatDetection.ts     # 5-band spectrum analysis + simple beat detection
│   │   ├── useKnob.ts              # Rotary knob: pointer drag + ARIA slider keys
│   │   └── useShaderUniforms.ts    # Shader uniform state management
│   ├── engine/                 # Header-only C++ compiled once into public/dsp-chain.wasm
│   │   ├── engine_mixer.h      # two-deck mixer: gapless / equal-power crossfade / beat sync, channel map, sinc varispeed
│   │   ├── dsp_sinc.h          # Kaiser windowed-sinc converter (worker resampling, mixer varispeed)
│   │   ├── dsp_chain.h         # ReplayGain → pitch hold → EQ → rack → limiter → volume — the speaker DSP worklet
│   │   ├── dsp_graph.h         # the DSP rack: ordered, bypassable modules, A/B trim (dsp_peq.h, dsp_crossfeed.h, dsp_convolver.h)
│   │   ├── dsp_peq.h, dsp_biquad.h # 16-band parametric EQ (RBJ biquads, AutoEQ shapes)
│   │   ├── dsp_crossfeed.h     # bs2b headphone crossfeed
│   │   ├── dsp_convolver.h     # uniformly partitioned convolution (Signalsmith Linear RealFFT, fixed IR budget)
│   │   ├── dsp_stretch.h       # pitch hold (Signalsmith Stretch, pinned in scripts/dsp-third-party.sh)
│   │   ├── dsp_limiter.h       # true-peak look-ahead limiter (4× oversampled, channel-linked per frame)
│   │   ├── dsp_fft.h           # fft_spectrum CPU golden (f32 Stockham, wasm SIMD)
│   │   ├── dsp_features.h      # tempo, beat grid, key for the track analysis: dsp_onset.h, dsp_tempo.h, dsp_key.h (offline)
│   │   └── dsp_loudness.h      # EBU R128 meter
│   ├── dsp/
│   │   └── dsp_wasm_entry.cpp  # C exports over src/engine/*.h -> public/dsp-chain.wasm (scripts/build-dsp-wasm.sh)
│   ├── workers/
│   │   ├── engineWorker.ts     # engine worker: reads, FLAC decode, conversion, deck ring writes
│   │   ├── libraryScanWorker.ts
│   │   └── rackWorker.ts       # DSP rack jobs: IR WAV decode + resample, loudness match (its own dsp-chain.wasm)
│   ├── shaders/
│   │   ├── waveform.ts         # WGSL shader for ShaderGUI
│   │   └── waveform.wgsl       # ShaderGUI WGSL source of truth (layout tokens injected by waveform.ts)
│   ├── App.tsx                 # Root React component (handles shared playlist routes)
│   ├── App.css                 # App styles
│   ├── index.tsx               # React entry point (StrictMode)
│   ├── audio/                  # Shared graph + backend factory
│   │   ├── createAudioBackend.ts
│   │   ├── mediaProbe.ts       # the one ranged head read per file (size, range support, STREAMINFO, tags)
│   │   ├── AudioContextManager.ts # façade: contextLifecycle.ts, audioGraph.ts, rackTap.ts
│   │   ├── DspChainNode.ts, EQChain.ts, LimiterNode.ts, analyserPolicy.ts
│   │   ├── analysisRing.ts     # analysis ring reader / SAB allocation / active-tap registry
│   │   ├── wasmFft.ts          # main-thread dsp_fft.h (dsp-chain.wasm `fft_spectrum`)
│   │   ├── worklets/           # engineProcessor.ts (bundled), dspChainProcessor.js (static, @ts-check)
│   │   ├── engine/             # EngineBackend.ts (default output, façade), engineInstance.ts, engineSources.ts,
│   │   │                       # deckBook.ts, preloadScheduler.ts, engineProtocol.ts, engineRing.ts, engineWasm.ts
│   │   ├── rack/               # DSP rack: rackPreset.ts (versioned preset), rackController.ts, autoEq.ts, rackIr.ts, loudnessMatch.ts, rackStore.ts (Dexie)
│   │   └── backends/           # BaseAudioBackend.ts, NativeStreamingBackend.ts (one <audio> per track)
│   ├── player/                 # PlaybackEngine (façade: transport, clock) + loadPipeline, queueCursor, outputSwitch;
│   │                           # zustand store, selectors, persistence (#258)
│   ├── hooks/
│   │   ├── usePlayerActions.ts       # Room-aware transport/queue actions (provided via PlayerActionsContext)
│   │   ├── useLibraryState.ts        # Library filters + TanStack catalog + track edits
│   ├── listening/              # Synced listening rooms (#209): protocol, clock sync, GuestSync, HostPublisher, hooks
│   ├── api/                    # http.ts (apiFetch, resolveTrackUrl), schemas.ts (valibot), songApi.ts, library.ts (TanStack hooks)
│   └── visuals/                # webgpuVisualizer.ts, math.ts (Vec3/Mat4, cube path), probe, webgl2/, webgpu/
├── server/                     # Optional local FastAPI dev backend (see server/README.md)
│   ├── app.py, models.py, storage.py, musicbrainz.py, replaygain.py, url_shortener.py
│   ├── rooms.py, playlists.py  # Listening-room REST + WebSocket router, playlist CRUD (mounted by app.py)
│   ├── requirements.txt
│   ├── tests/                  # pytest: test_rooms.py, test_playlists.py, test_replaygain.py
│   └── data/                   # Runtime data (gitignored): music/, songs/index.json
├── package.json                # NPM dependencies and scripts
├── tsconfig.json               # Solution file: `tsc -b` builds the projects below
├── tsconfig.base.json          # Shared compiler options (strict mode enabled)
├── tsconfig.{app,worker,sw,worklet,test,node}.json  # One project per runtime (lib/types differ)
├── webpack.config.js           # Webpack build configuration
├── eslint.config.mjs           # ESLint flat config (typescript-eslint type-aware rules)
├── netlify.toml                # Netlify deployment config
├── vercel.json                 # Vercel deployment config
├── .env.example                # Environment variable documentation
└── docs/archive/               # Historical blobs (song suggestion lists, generator script)
```

## Build Commands

```bash
# Install frontend dependencies
npm install

# Install backend dependencies
pip install -r server/requirements.txt

# Development server (http://localhost:3000)
# - Webpack dev server with hot reload
# - Proxies /api to http://localhost:7860
# - Automatic COOP/COEP headers for cross-origin isolation
npm start                       # opens a browser tab; use `npm run start:ci` for headless/CI

# Build WASM modules (requires the emsdk pinned in scripts/emsdk-version;
# install that exact version, never `latest`: build scripts refuse other emcc)
npm run build:wasm              # = build:wasm:dsp (the only engine/DSP module)
npm run build:wasm:dsp          # src/engine/*.h -> public/dsp-chain.{js,wasm} (speaker chain, mixer, converters, FFT, loudness, tempo and key)
npm run build:projectm          # optional projectM Milkdrop host
npm run verify:wasm             # CI: DSP chain + projectM source hashes (incl. emsdk pin)

# Production build (webpack copies prebuilt public/dsp-chain.wasm; no emsdk)
npm run build

# Full rebuild: WASM + webpack
npm run build:all

# Code linting
npm run lint

# Strict TypeScript validation (required before committing): tsc -b over one project
# per runtime (page, worker, service worker, audio worklet, tests, tool configs)
npm run typecheck

# Run the FastAPI backend (default port 7860)
cd server && python app.py
# or
cd server && uvicorn app:app --host 0.0.0.0 --port 7860
```

## Environment Variables

Copy `.env.example` to `.env` for local development.

**Backend (`app.py`):**
- `DATA_DIR` — Data storage directory (default: `./data`; use `/data` on Hugging Face Spaces)
- `HOST` / `PORT` — Server bind address (default: `0.0.0.0:7860`)
- `APP_BASE_URL` — Used for generating share links (e.g., `https://your-username-flac-player.hf.space`)
- `CACHE_TTL` — Cache TTL in seconds (default: `300`)
- `MUSICBRAINZ_USER_AGENT` — Required for MusicBrainz API access
- `TINYURL_API_KEY` — Optional TinyURL API key for playlist URL shortening
- `CORS_ALLOWED_ORIGINS` — Comma-separated list (default: `*`)

**Frontend (webpack `DefinePlugin`):**
- `REACT_APP_API_URL` — Override API base URL (default: same-origin / `window.location.origin`)
- `REACT_APP_GA_ID` — Optional Google Analytics 4 Measurement ID
- `REACT_APP_MIXPANEL_TOKEN` — Optional Mixpanel project token
- `REACT_APP_DEBUG` — Set to `true` for verbose `[FLAC:*]` console logging (off by default)

## Code Style Guidelines

### TypeScript/JavaScript
- **ESLint**: `eslint:recommended`, `plugin:react/recommended`, `@typescript-eslint/recommended`, `plugin:jsx-a11y/recommended`
  (a disable needs a reason comment). `tests/a11y.spec.ts` fails on serious/critical axe violations.
- **React**: Functional components with hooks
- **Strict Mode**: React `StrictMode` enabled in development (`src/index.tsx`)
- **Types**: TypeScript strict mode is ON (`"strict": true` in `tsconfig.json`)
- **Target**: ES2020; libraries include DOM, DOM.Iterable, WebWorker
- **JSX**: `react-jsx` transform (no need to import React for JSX)

### Naming Conventions
- Components: PascalCase (e.g., `Player.tsx`, `LibraryView.tsx`)
- Utilities: camelCase (e.g., `api/songApi.ts`, `audio/mediaProbe.ts`)
- CSS classes: Tailwind v4 utilities in JSX (`flex`, `gap-2`, `bg-white/10`); app colors are `@theme` tokens in `src/index.css`
  (`bg-surface`, `bg-surface-raised`, `--color-gui-*`), not arbitrary `bg-[#…]` values. Hand-written CSS is unlayered, so it
  beats a utility on the same property; ShaderGUI's chassis keeps `box-sizing: content-box`.
- Interfaces: PascalCase with descriptive names (e.g., `TransportState`, `AudioPlaybackState`, `MediaProbe`)

### Strict TypeScript Policy
- `npm run typecheck` must pass alongside lint; CI runs both on every pull request.
- Shared domain contracts belong in `src/types/`. Keep backend playback state (`AudioPlaybackState`) distinct from the player store (`player/playerStore.ts`).
- Do not introduce explicit `any` in application code. Use `unknown` at API, worker, and storage boundaries, then narrow it with type guards.
- Generated Emscripten glue (`public/dsp-chain.js`, `public/projectm/*.js`) is excluded from TypeScript and must not be hand-edited.

### Code Patterns
- **Observer Pattern**: Players use `setStateChangeCallback` to notify UI of state changes
- **Strategy Pattern**: The two outputs share the `AudioBackend` / `ConfigurableAudioBackend` contract (`load(source, { signal })`, `preload`) via `createAudioBackend()`
- **Manual Resource Management**: WebGPU resources and audio nodes must be explicitly destroyed

## Critical Architecture Details

### Audio Backend Selection
`PlaybackEngine` (`src/player/PlaybackEngine.ts`, plain TS) owns backend lifecycle — load/play/queue
advance, load tokens, the clock — and builds one of two outputs via `createAudioBackend()` (lazy dynamic
imports), once per output mode. It writes the zustand store (`player/playerStore.ts`); components read it
through selectors (`player/selectors.ts`) and call `useActions()`. `Player.tsx` does not choose the backend.
Both take `load({ url, size } | { blob, name }, { signal, key, expectedDuration, startAt })` and `preload`:
1. **Engine** (`audio/engine/EngineBackend.ts`, mode `engine`) - Default. The main thread only sends control.
   The engine worker reads (one streaming GET from the start frame, or `Blob` slices), decodes FLAC in WASM,
   converts to the context rate with the windowed sinc and writes a deck ring; other formats are decoded by
   `decodeAudioData` and their PCM goes into the same ring. The `engine-processor` worklet mixes two decks in
   WASM: sample-exact gapless across rate / channel changes, equal-power crossfade, sinc varispeed (1× bit-exact)
2. **Native streaming** (`audio/backends/NativeStreamingBackend.ts`, mode `native`) - one `<audio>` per track
   (range requests) → `MediaElementSource` into the same graph; URLs only. Listening rooms play here

Saved pre-#294 modes (`streaming`, `web-audio`, `worklet`, `sdl`) migrate to `engine` (`normalizeOutputMode`).

See `docs/AUDIO_BACKENDS.md` for selection guidance.

Switching outputs reloads the current track at `clock.now()` on the new output.

### WASM memory
`public/dsp-chain.wasm` is one module with one instance per role (speaker chain, engine mixer, each worker
converter, main-thread analysis, the track analysis worker's loudness meter, the rack worker). Its memory is fixed at 10 MiB with growth off, so views over it never go
stale; only `configure_stretch` and `configure_rack` (worklet constructor) allocate. PCM never lives in WASM memory beyond a
render quantum: the rings are JS `SharedArrayBuffer`s (or transferred chunks).

### Track analysis (#295)
`analysis/analysisScheduler.ts` (main thread, loaded as the `track-analysis` chunk 5 s after the player mounts)
plans jobs from the catalog and feeds `workers/trackAnalysisWorker.ts` one at a time: a tags pass (ranged head
reads through `probeMedia`) for every library row, a full pass (one decode: duration, BS.1770-4 integrated
loudness, LRA, true peak via `dsp-chain.wasm` `program_*`, scrubber waveform, tempo / beat grid / key via `features_*`) for folder, cached and played
tracks, and for everything after "Analyze whole library" in Settings. Results live in the catalog's
`analysis` / `analysisData` tables and are merged into rows by `catalog/trackAnalysis.ts` (host fields win;
ReplayGain 2.0 gains are derived only when neither the host nor the file has ReplayGain). The worker holds while
a track loads and after an engine underrun, and keeps to half a core while one plays. See CLAUDE.md.

### DSP rack (listening studio)
Settings → **DSP rack**: a 16-band parametric EQ (AutoEQ `ParametricEQ.txt` import / export), bs2b
headphone crossfeed and a partitioned convolver (IR WAV import), in any order, between the tone EQ and the
limiter (`src/engine/dsp_graph.h`). Everything off is bit-exact; A/B bypasses the rack at matched loudness
(pink noise through the rack in `workers/rackWorker.ts`, BS.1770-4 integrated). Presets and IRs live in the
catalog's `rackPresets` / `impulseResponses` tables (Dexie v3); the current preset is remembered per output
device (`state` key `rack:device:<sinkId>`). Without the WASM chain the rack is disabled and Settings says
why. Details, budgets and the FFT decision record: `docs/AUDIO_BACKENDS.md` → DSP rack.

### Cross-Origin Isolation Requirements
The application sends these headers so SharedArrayBuffer is available:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

- **Development**: Webpack dev server adds these automatically (`webpack.config.js` devServer.headers)
- **Production**: Must be configured on hosting server (see `netlify.toml`/`vercel.json`)

Without them the engine still plays: its deck rings travel as transferred chunks over a worker ↔ processor `MessagePort`, and the analysis tap is off. The engine needs AudioWorklet and module workers; without them its loads reject (there is no fallback engine and no ScriptProcessor). Native streaming needs neither.

### WebGPU Visualizer
- Three modes: `'flat'` (waveform), `'3D'` (rotating cube with screen), `'gui'` (ShaderGUI hardware panel)
- Requires manual resource cleanup in `destroy()` method
- Runs at 60fps via `requestAnimationFrame`
- WebGPU is required for a ShaderGUI visualizer session **unless** the user opts into WebGL2 (`?webgl2=1` or Settings → Compatibility visualizer). `src/visuals/webgpuProbe.ts` is the only `requestDevice()` caller; it uses `powerPreference: 'high-performance'` (`?gpu=low` for low-power) and a shared `buildCanvasConfiguration` factory (`src/visuals/webgpu/canvasConfig.ts`).
- Probe or initialization failure hard-fails only the visualizer slot with browser/adapter diagnostics; audio playback and decode remain available. Failed WebGPU does **not** auto-start WebGL2.

### Renderer Selection (`src/visuals/`)
- **Fail-closed default**: `resolveVisualizerBackend()` returns `'webgpu'` unless the user explicitly chose `'webgl2'`.
- **Opt-in WebGL2**: `?webgl2=1`, `?visualizer=webgl2`, `?renderer=webgl2`, local storage, or Settings “Compatibility visualizer” instantiates `WebGL2Visualizer` (shared `WAVEFORM_LAYOUT`). No WebGPU probe on that canvas (cannot share GL + WebGPU context); gpu-chores stay Worker/CPU. A non-WebGPU renderer is never silent: `getRendererLabel()` (`rendererSelection.ts`) drives both the amber badge in `TopScreen` and `document.title`, which only says “WebGPU” while a WebGPU visualizer is running. GL uniforms are typed from `getActiveUniform` and set via `setUniform()` (`webgl2/glUtils.ts`) after `useProgram`.
- **Canvas2D**: debug only (`window.DEBUG_VISUALIZER='canvas2d'`). URL/storage `canvas2d` is ignored for creation.
- **Debug helpers**: `window.webgpuProbe` includes `powerPreference`, `requestedFeatures`, and `adapter.isFallbackAdapter`; `window.DEBUG_VISUALIZER`, `window.currentVisualizer`, Alt+D debug cycling, ShaderGUI debug panel.
- **Layout contract**: `src/visuals/waveformContract.ts` — single source of truth for knob/LED UVs shared by WGSL and GLSL
- **GPU modules**: `src/visuals/webgpu/` — canvas config, waveform / GUI / cube resource init (compute pipelines can live here).

### ShaderGUI Component
The `ShaderGUI` component (`src/components/ShaderGUI/ShaderGUI.tsx`) is a hardware-inspired control panel rendered in the "now-playing" tab. It features:
- **Top Screen**: WebGPU canvas with real-time WGSL shader (waveform, scanlines, chromatic aberration, pulse bloom, knob/LED glows)
- **Bottom Screen**: Scrollable track queue with active-track highlighting
- **Knobs**: RSYCRB (chromatic aberration), FRACTAL (waveform detail), PULSE (bloom intensity)
- **Buttons**: NONE, IR (visual modes), STOP, PLAY, PREV, NEXT
- **Volume Slider**: Vertical fader with tick marks
- **Hidden 3D Mode**: Double-click the top screen to toggle between the GUI shader and the 3D rotating cube visualizer

**Critical Note — Shader-to-CSS Alignment:**
Knob/LED glow UV coordinates and palette colors live in **`src/visuals/waveformContract.ts`** (`WAVEFORM_LAYOUT`). Both the WGSL and GLSL waveform shaders inject these values at build time. If you modify `.shader-gui-layout`, `.shader-gui-top-right`, knob positions, or button positions in `ShaderGUI.layout.css`, update `WAVEFORM_LAYOUT` once — do not hardcode UVs in either shader file.

### Backend API (`server/app.py`)
The local FastAPI dev backend provides the following endpoints (verified from `server/app.py`); production is `contabo_storage_manager`:

- **Health**: `GET /`, `GET /api/health`
- **Library**: `GET /api/songs` (filtering, sorting, pagination), `GET /api/library/songs`
- **Tags**: `GET /api/songs/tags` (the frontend computes tags from its catalog instead)
- **Stats**: `GET /api/songs/stats` (likewise computed locally)
- **CRUD**: `GET /api/songs/{id}`, `POST /api/upload/songs`, `PUT /api/songs/{id}`, `PATCH /api/songs/{id}`, `DELETE /api/songs/{id}`
- **Plays**: `POST /api/songs/{id}/play` (increments `play_count`)
- **Trash**: `POST /api/songs/{id}/trash` (sets `rating=0`, adds `trash` tag)
- **Tag Suggestions**: `GET /api/songs/{id}/suggest-tags`
- **Share**: `POST /api/share`, `GET /api/share/{share_id}`, `GET /playlist/{share_id}`
- **Listening rooms** (`server/rooms.py`): `POST /api/rooms`, `GET`/`DELETE /api/rooms/{room_id}`, `GET /room/{room_id}`, `WS /ws/rooms/{room_id}` — in-memory, single worker; see `docs/LISTENING_ROOMS.md`
- **MusicBrainz**: `GET /api/musicbrainz/search`

**Storage**: Uses an in-memory cache backed by `data/songs/index.json`. The `data/` directory must be writable at runtime.

### Audio Data Flow
```
User selects track
    ↓
api/songApi (apiFetch + resolveTrackUrl) → absolute https:// URL from storage.noahcohn.com
    ↓
PlaybackEngine.load(track) — token, abort, one active path
    ↓
createAudioBackend(mode) — engine (default) | native
    ↓
AudioContextManager → dsp-chain (ReplayGain, pitch hold, EQ, limiter, volume)
    ↓
AnalyserNode → VisualizerShell (required WebGPU session or fatal panel / projectM)
    ↓
AudioDestination → Speakers
```

Engine: worker streaming GET / Blob reads → FLAC decode → sinc → deck ring → mixer worklet (other formats: `decodeAudioData` PCM → the same ring). Native: `<audio src>` + range requests.

## Testing Instructions

```bash
npm run test:decoder   # libflac decode unit test
npm run test:streaming # Vitest browser suite: engine gapless / crossfade / beat sync / blocked main thread / 96k / 5.1 / 7.1
npm run test:native    # host C++ tests: limiter, mixer, sinc converter
npm run test:e2e       # Playwright smoke tests
npm run test:visualizer # renderer selection + WAVEFORM_LAYOUT parity + debug modes
npm run test:gpu-chores # min/max + RMS goldens + dispatcher break-even / kill switch
npm run typecheck && npm run lint
npm audit --audit-level=high   # CI also runs this (warn-only); see Dependency audit
```

Manual testing checklist:
1. Load a track from the library (Engine default — starts while it downloads)
2. Test play/pause/seek controls
3. Verify WebGPU visualization responds to audio
4. Switch between the Engine and Native streaming outputs
5. Test EQ panel, gapless and crossfade (Engine)
6. Test offline track download / evict
7. Test playlist loading from `/api/songs`
8. Verify 3D mode interaction (drag to rotate, click to play/pause)
9. Test library features: rating a track, adding tags, smart mix
10. Verify backend health endpoint returns 200
11. **ShaderGUI**: Verify knobs affect the waveform (RSYCRB = chromatic aberration, FRACTAL = detail, PULSE = bloom)
12. **ShaderGUI**: Double-click top screen to toggle 3D cube mode
13. **ShaderGUI**: Verify volume slider is vertical with tick marks
14. **ShaderGUI**: Confirm active track in bottom screen has highlight + play overlay
15. Test queue drag-to-reorder functionality
16. Test keyboard shortcuts: Space (play/pause), Arrows (seek/volume), N/P (next/prev), Q (queue), S (pile), Ctrl+K (search)
17. **projectM** (if WASM built): toggle Milkdrop / Split aesthetic; verify fallback when WASM missing
18. **Local drag-drop**: Drop a FLAC/WAV onto the player (Engine) and confirm MetadataPanel shows title/artist/format

## Dependency audit

CI (`lint-and-build` job) runs `npm audit --audit-level=high` with **`continue-on-error: true`** (warn-only). Flip to enforcing once remaining moderate findings are cleared or explicitly waived.

**Do not** run `npm audit fix --force` without verifying compatibility — force upgrades can jump `webpack-dev-server` 4→5 and `copy-webpack-plugin` 11→14.

Local metadata parsing uses **`music-metadata` only** (`parseBlob` / `parseBuffer`). The deprecated `music-metadata-browser` package must not be reintroduced.

### Deferred major upgrades

Each needs its own PR; none is part of routine patch/minor bumps.

| Upgrade | Note |
|---------|------|
| React 18 → 19 | Includes `@types/react` / `@types/react-dom` 19 |
| TypeScript 5.9 → 6 / 7 | `typescript-eslint` support has to come first |
| Vitest 4 → 5 | Includes `@vitest/browser-playwright` |
| webpack 5 → Rspack | Build-tool migration |
| `webpack-dev-server` 4 → 6, `copy-webpack-plugin` 11 → 14 | Clear several of the audit findings |
| ESLint 9 → 10, `css-loader` 7, `style-loader` 4, `ts-loader` 10, `webpack-cli` 7, `jsdom` 31, `dotenv` 18 | Tooling |

### Accepted risks (moderate / tooling-only)

| Area | Why accepted |
|------|----------------|
| `lighthouse` → `@sentry/node` → OpenTelemetry | Optional profiling dep (`optionalDependencies`); not shipped in the production bundle |
| `webpack-dev-server@4` → `sockjs` → `uuid` | Dev-server only; fixing requires webpack-dev-server 5 (major). Stay on 4.x until a dedicated upgrade |
| `npm overrides` for `serialize-javascript` / `minimatch` | Patches high CVEs in webpack/eslint transitive trees without major parent bumps |

Re-check after tooling major upgrades: `npm audit --audit-level=high`.

## Security Considerations

### CORS Requirements
All audio sources and API calls must have proper CORS headers:
```
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET
```
The FastAPI backend already adds `CORSMiddleware` with `allow_origins=["*"]`.

### Content Security
- No `eval()` or inline scripts
- TypeScript provides type safety
- No external analytics or data collection (optional GA/Mixpanel via env vars)
- Client-side application with optional backend

### HTTPS Requirement
AudioWorklet, workers and SharedArrayBuffer need a secure context, so the app must be served over HTTPS (except localhost).

### Deployment Credentials
`scripts/deploy.py` reads `DEPLOY_TOKEN` from the environment only (`export DEPLOY_TOKEN="..."`) and fails
fast if it's unset — never hardcode a token value in the file. `deploy_old.py` (plaintext SFTP
password, superseded by `scripts/deploy.py`'s bundle-upload flow) has been removed.

## Known Issues & Limitations

1. **Native streaming** plays URLs only (no local files, no crossfade); the engine plays both and needs CORS + range support for seeks.
2. **Test coverage**: Vitest unit tests (`queueUtils`, `playbackEngine`, `rendererSelection`) + Playwright smoke suite + a real decode→playback→analyser integration harness (`tests/browser/audioPipeline.test.ts`, shipped via [#196](https://github.com/ford442/flac_player/issues/196))
3. **WASM Build**: `scripts/build-dsp-wasm.sh` (`npm run build:wasm`) builds `public/dsp-chain.wasm`; `npm run verify:wasm` checks artifact freshness in CI
4. **Memory Constraints**: `dsp-chain.wasm` memory is a fixed 10 MiB (4.5 MiB stretcher + 3.53 MiB rack convolver heap). Each deck ring holds 16 s (capped at 16 MiB); FLAC never takes a whole-file path.
5. **Shader-to-CSS layout**: Knob/LED UVs live in `src/visuals/waveformContract.ts`. Changing CSS layout requires updating that contract once (both GPU shaders inject it).

## Commit & PR Conventions

- Commit subjects are imperative and say what changed, scoped where useful: `audio: fix worklet ring underrun on seek`, `ci: pin emsdk`. Never `push fix` / `update` / `wip`.
- One logical change per commit; WASM artifacts (`public/*.wasm`, `*.sha256`) go in the same commit as the C++ change that produced them.
- Don't add scripts that blind-`git add . && git commit`; review `git status` before staging.
- Logging: no `console.log`/`info`/`debug` in `src/` — use `src/utils/debug.ts` (`REACT_APP_DEBUG=true`). `console.warn`/`error` are allowed.
- Type strictness: `noUncheckedIndexedAccess` is on. In hot loops with provably in-bounds indices use `!`; otherwise guard.
- `react-hooks/exhaustive-deps` is `warn`; an intentional omission needs `// eslint-disable-next-line react-hooks/exhaustive-deps -- <reason>`.

## Development Workflow

1. **Setup**: `npm install` and `pip install -r server/requirements.txt`
2. **Data directories**: `server/data/` is created on first run (`DATA_DIR` overrides)
3. **Backend** (optional): `cd server && python app.py` (port 7860 by default)
4. **WASM Build** (if modifying C++): `npm run build:wasm`, commit `public/dsp-chain.*` and `public/dsp-source.sha256`
5. **Development**: `npm start` — opens at http://localhost:3000 with hot reload
6. **Lint**: `npm run lint -- --max-warnings 0` — CI enforces zero warnings; `npm run typecheck` and `npm run test:unit` must pass too
7. **Build**: `npm run build` — outputs production bundle to `dist/`
8. **Deploy**: Use `scripts/deploy.py` (bundle upload), or configure Netlify/Vercel as needed

## File Dependencies

Key module dependencies:
- `Player.tsx` → `player/*` (engine, store, persistence), `usePlayerActions`, `useLibraryState`, `useListeningRoomBridge`, `VisualizerShell`, `PlayerFallbackView`, `EmbedPlayerView`
- `player/PlaybackEngine.ts` → `audio/createAudioBackend.ts` (via `player/engineDeps.ts`), `api/songApi.ts`
- `ShaderGUI.tsx` → `WebGPUVisualizer`, `useBeatDetection`, `TopScreen`, `BottomScreen`, `Knob`, `Button`, `VolumeSlider`, `Chassis`
- `audio/engine/EngineBackend.ts` → `engineInstance.ts` (→ `workers/engineWorker.ts`, `worklets/engineProcessor.ts`), `engineSources.ts` (→ `audio/mediaProbe.ts`)
- `visuals/webgpuVisualizer.ts` → `visuals/math.ts`, `waveform.ts`
- `server/app.py` → `server/data/songs/index.json` (runtime)

## External APIs

- **Backend API**: Default base URL is `https://storage.noahcohn.com` (override with `REACT_APP_API_URL`)
- **MusicBrainz**: `https://musicbrainz.org/ws/2`
- **TinyURL**: Optional URL shortening for playlist shares (`TINYURL_API_KEY` env var)
- **Audio Sources**: Any CORS-enabled HTTP/HTTPS URL, Google Cloud Storage (`gs://`)

## Browser Compatibility

- **Required**: Chrome 90+, Firefox 88+, Safari 14+, Edge 90+
- **WebGPU**: Chrome 113+, Edge 113+ (optional - visualization falls back gracefully)
- **Web Audio API**: All modern browsers
- **SharedArrayBuffer**: Requires cross-origin isolation headers (optional: the engine falls back to MessagePort chunks)

## Cursor Cloud specific instructions

Dependencies (npm + pip) are installed automatically by the startup update script. Standard commands live in the **Build Commands** / **Testing Instructions** sections above; the notes below are the non-obvious cloud caveats only.

- **The frontend talks to the REMOTE backend by default.** The committed `.env` / `.env.production` set `REACT_APP_API_URL=https://storage.noahcohn.com`, so `npm start` alone yields a fully working library (~351 tracks) and streaming playback with no local backend. This requires network egress to `storage.noahcohn.com`.
- **The local backend serves an EMPTY library.** `cd server && python3 app.py` (port 7860) starts healthy but `server/data/` is empty, so `/api/health` reports `songs_count: 0`. Running it is optional — only needed for offline/self-hosted testing, and then you must set `REACT_APP_API_URL=http://localhost:7860` and seed `data/music/` + `data/songs/index.json`.
- **The webpack `/api → localhost:7860` proxy is bypassed** whenever `REACT_APP_API_URL` is non-empty (the committed default), so the local backend is not reached even if running.
- **Python console scripts install to `~/.local/bin`** (not on PATH). Run the backend from `server/` with `python3 app.py` or `python3 -m uvicorn app:app --host 0.0.0.0 --port 7860`.
- **Playwright browsers are not part of `npm install`.** For `npm run test:e2e`, first run `npx playwright install chromium` (add `--with-deps` for system libs).
- **WebGPU may be unavailable in headless Chrome**, so ShaderGUI shows the expected WebGPU fatal panel and does not start WebGL2/Canvas2D. Audio playback tests still work because the failure is isolated to the visualizer slot.
- **WASM builds need Emscripten/emsdk, which is NOT installed.** Prebuilt `public/dsp-chain.*` is committed, so `npm start`, `npm run build`, and all playback work without emsdk. Only `npm run build:wasm*` / `build:projectm` require the toolchain, and it must be the version in `scripts/emsdk-version` (`scripts/emsdk-env.sh` errors on any other emcc; `WASM_ALLOW_EMSDK_MISMATCH=1` for throwaway builds only).
- `npm start` uses `--open`; there is no desktop browser auto-launch in the VM, but the dev server still serves on `http://localhost:3000`.
