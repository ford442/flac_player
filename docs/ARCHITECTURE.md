# FLAC Player Architecture

Last updated: October 2026

## System overview

The app is a React/TypeScript single-page player with a **four-backend audio engine**, a **fail-closed WebGPU visualizer**, optional **projectM Milkdrop host**, and a **FastAPI library backend** (production default: `storage.noahcohn.com`).

```mermaid
flowchart TB
  subgraph UI["React UI"]
    Player["Player.tsx"]
    Engine["PlaybackEngine + player store<br/>(player/, #258)"]
    Library["LibraryView"]
    Queue["QueuePanel"]
    Shell["VisualizerShell"]
    ShaderGUI["ShaderGUI (WebGPU default, opt-in WebGL2)"]
    ProjectM["ProjectMHost (optional WASM)"]
  end

  subgraph Audio["Audio engine (pick one)"]
    Streaming["StreamingAudioPlayer<br/>default — HTMLAudio + range requests"]
    WebAudio["WebAudioPlayer<br/>buffered Web Audio API"]
    Worklet["WorkletAudioPlayer<br/>worklet + libflac decode"]
    WasmEngine["WASM engine<br/>C++ WASM + AudioWorklet"]
  end

  subgraph Load["Loading & library"]
    Http["api/http.ts (apiFetch, resolveTrackUrl)<br/>api/library.ts (sync query + live catalog)"]
    SongApi["api/songApi.ts"]
    TrackCache["storage/trackCache.ts"]
    LibCache["catalog/ (IndexedDB, Dexie)"]
  end

  subgraph FX["Shared audio graph"]
    ACM["AudioContextManager"]
    EQ["dsp-chain worklet (dsp_chain.h WASM)<br/>fallback: Gain + EQChain + LimiterNode"]
    Analyser["AnalyserNode"]
  end

  subgraph Viz["ShaderGUI visualizer session"]
    Probe["WebGPU boot probe"]
    WebGPU["WebGPUVisualizer"]
    WebGL2["WebGL2Visualizer opt-in"]
    Fatal["Fatal visualizer panel"]
  end

  Player --> Engine
  Engine --> Audio
  Player --> Shell
  Shell --> ShaderGUI
  Shell --> ProjectM
  Player --> SongApi
  SongApi --> Http
  Engine --> TrackCache
  SongApi --> LibCache

  Streaming --> ACM
  WebAudio --> ACM
  Worklet --> ACM
  WasmEngine --> ACM
  ACM --> EQ --> Analyser
  Analyser --> Probe
  Probe -->|adapter + device + canvas context ready| WebGPU
  Probe -->|failure without GL opt-in; audio unaffected| Fatal
  Analyser -->|visualizer=webgl2 or Settings| WebGL2
  Worklet -->|PCM tap| ProjectM
  WasmEngine -->|shared AudioWorklet graph| ACM
```

## Audio data flow

### Library track (typical path)

```
User selects track in LibraryView / QueuePanel
    ↓
Player.tsx / views → useActions() → PlaybackEngine.load(track) (token, abort, one active path)
    ↓
GET https://storage.noahcohn.com/api/songs  (or REACT_APP_API_URL), synced into the IndexedDB catalog
    ↓
Each song.url is an absolute https:// URL to the audio file
    ↓
createAudioBackend(outputMode) → one of four players
    ↓
AudioContextManager (shared context, EQ chain, analyser, volume)
    ↓
AnalyserNode → VisualizerShell → required WebGPU session or fatal panel / projectM
    ↓
Destination → speakers
```

### Buffered decode path (Web Audio, Worklet, SDL)

```
fetch(url) → ArrayBuffer
    ↓
audio/flacDecoder.ts / audio/audioDecoder.ts / workers/flacDecoderWorker.ts
    ↓
AudioBuffer (or streaming chunks into worklet ring buffer)
    ↓
Backend-specific playback nodes
```

### Streaming path (default)

```
FLAC (any size)                                        other formats / listening rooms
loadFromURL(url, { size, signal })                     loadFromURL(url, { size, signal })
    ↓                                                      ↓
probeMedia: ONE ranged head read (size, format,        HTMLAudioElement.src = url
  duration, STREAMINFO, tags)                              ↓
    ↓                                                  Browser HTTP range requests
one streaming GET → StreamingDecoder → worklet ring    MediaElementAudioSourceNode → GainNode
  (teed into the offline cache; seek = Range: N-)          ↓
    ↓                                                  Optional 3s crossfade via second <audio>
AudioContextManager (shared graph)
```

No full-file download before playback starts. Requires CORS and `206` answers to `Range`; the host should also
send `Access-Control-Expose-Headers: Content-Range, Accept-Ranges` (see [AUDIO_BACKENDS.md](./AUDIO_BACKENDS.md#one-probe-per-file)).
Loads take an `AbortSignal`: choosing another track hangs up the old download.

## Four audio backends

| Mode | Module | Load model | Best for |
|------|--------|------------|----------|
| `streaming` (default) | `audio/backends/StreamingAudioPlayer.ts` | FLAC: streaming GET → hi-fi decoder → worklet ring · other: URL → `<audio>` | Large library, instant start, crossfade (native path) |
| `web-audio` | `audio/backends/WebAudioPlayer.ts` | Full fetch + decode | Simple buffered playback, debugging |
| `worklet` | `audio/backends/worklet/WorkletAudioPlayer.ts` | Fetch/decode → worklet ring | Low latency, projectM PCM tap, EQ |
| `sdl` | `audio/backends/Sdl3AudioPlayer.ts` | Range + play ring (large) or full fetch (small) | Experimental WASM output; 512 MiB heap cap |

Backend factory: `src/audio/createAudioBackend.ts` (dynamic `import()` — WASM chunks load lazily).

Shared lifecycle guards (destroyed checks, volume/ReplayGain, state callbacks) live in `src/audio/backends/BaseAudioBackend.ts`. Playback lifecycle, load tokens, queue advance and the clock are owned by `src/player/PlaybackEngine.ts` (plain TS), which writes a zustand store (`src/player/playerStore.ts`). Views read it through selectors (`src/player/selectors.ts`); only the scrubber, time readouts and the Media Session bridge subscribe to the 4 Hz clock. `Player.tsx` wires settings, rooms and persistence and lays out the views.

See [AUDIO_BACKENDS.md](./AUDIO_BACKENDS.md) for selection guidance.

## Visualizer stack

### Aesthetic modes (`VisualizerShell`)

| Mode | URL / storage | GPU use |
|------|---------------|---------|
| ShaderGUI | `?aesthetic=shadergui` (default) | WebGPU required |
| projectM | `?aesthetic=projectm` | projectM WASM only; ShaderGUI controls-only |
| Split | `?aesthetic=split` | WebGPU ShaderGUI with reduced layout + projectM |

### Renderer selection (`src/visuals/rendererSelection.ts`)

```
preference webgpu (default) → WebGPU boot probe → WebGPUVisualizer
                            ↘ fatal visualizer panel (no auto GL)
preference webgl2 (opt-in)  → WebGL2Visualizer (WAVEFORM_LAYOUT GLSL)
DEBUG_VISUALIZER=canvas2d   → CanvasFallbackVisualizer (debug only)
```

The boot probe is the **only** `requestAdapter` / `requestDevice` call. It uses `powerPreference: 'high-performance'` (`?gpu=low` → `'low-power'`), intersects optional features (`timestamp-query`, `shader-f16`; never required), and configures the canvas via `buildCanvasConfiguration` in `src/visuals/webgpu/canvasConfig.ts`. `WebGPUVisualizer` adopts that device and reuses the same configure factory on init/resize. Inspect `window.webgpuProbe` for status, reason, browser, adapter (including `isFallbackAdapter`), `powerPreference`, `requestedFeatures`, `display`, and live `gpuTimeMs`. The device is labelled `flac-player-visualizer`. `requiredLimits` is left out on purpose: the FFT fits the default limits, and requiring more would exclude Intel iGPUs. `uncapturederror` events are counted on `window.webgpuProbe.uncapturedErrors` (the first one is also logged and kept in `firstUncapturedError`).

**Device lost** (`src/visuals/webgpu/deviceLostRecovery.ts`): for any reason other than `'destroyed'`, ShaderGUI releases the chores device and re-runs `probeWebGPU` on the same canvas **once**. On success it re-initializes `WebGPUVisualizer` and gpu-chores adopts the new device (the `webgpuFft.ts` WeakMap caches are keyed by device). If the re-probe fails, or a second loss happens, the fatal panel shows `reason: 'webgpu-device-lost'`. It never auto-starts WebGL2, and audio is never touched. Manual check: open `chrome://gpucrash` in another tab (or end the GPU process in the Chrome task manager) while playing. The visualizer should come back, and `window.webgpuProbe.deviceLostRecoveries` should be `1`.

**WebGL2 opt-in context:** `buildWebGL2ContextAttributes()` in `canvasConfig.ts` sets `powerPreference` from `?gpu=low`, `antialias: false`, `preserveDrawingBuffer: false`, `desynchronized: true` (retried without it if rejected), `failIfMajorPerformanceCaveat` only with `?gl=strict`, and `xrCompatible: false`. The attributes the browser granted go into `window.webgpuProbe.glAttributes`.

`GPUCanvasConfiguration` fields (`resolveCanvasDisplay` → `buildCanvasConfiguration`):

| Field | Value | When |
|-------|-------|------|
| `format` | `getPreferredCanvasFormat()` | default |
| | `rgba16float` | `?hdr=1` **and** toneMapping supported |
| `alphaMode` | `opaque` | always (ShaderGUI does not composite through the canvas) |
| `colorSpace` | `srgb` | default |
| | `display-p3` | `matchMedia('(color-gamut: p3)')` matches |
| `toneMapping` | omitted | default (SDR) |
| | `{ mode: 'extended' }` | `?hdr=1` and `GPUCanvasContext.prototype.getConfiguration` exists |
| `usage` | `RENDER_ATTACHMENT` | always; compute chores use dedicated `GPUBuffer`s |

If a P3/HDR configure throws, the probe retries plain sRGB before failing closed; that is a display downgrade, not a renderer fallback.

Device features in use:
- **`timestamp-query`**: `GpuPassTimer` (`src/visuals/webgpu/gpuPassTimer.ts`) writes begin/end timestamps around the waveform pass (ShaderGUI, flat, or the 3D waveform-to-texture pass) and resolves them into a ring of 4 readback buffers. The smoothed value appears in the 🎛 HUD and as `window.webgpuProbe.gpuTimeMs`. Without the feature it does nothing and the HUD shows `n/a`.
- **`shader-f16`**: the ShaderGUI glow math compiles as `f16` (`buildWaveformWGSL({ f16: true })`); the f32 module is used when the feature is missing or f16 fails to compile.

WGSL source of truth: `src/shaders/waveform.wgsl` (imported `?raw`; webpack `asset/source`). `src/shaders/waveform.ts` only injects `waveformLayoutTokens('wgsl')` from `waveformContract.ts`; the GLSL port uses the same table with `'glsl'`.

`?visualizer=webgl2` / Settings **Compatibility visualizer** creates WebGL2 ShaderGUI **without** probing WebGPU (no dual-hot GL+WebGPU on one canvas). Failed WebGPU without that opt-in still hard-fails the visualizer; audio continues. Canvas2D is not a product path.

Layout + palette constants for both WGSL and GLSL live in `src/visuals/waveformContract.ts`. `Alt+D` cycles debug modes on the active WGSL/GLSL shader.

### Display chores (`src/gpu-chores/`)

Waveform scrubber peaks and RMS meters are a **gpu-chores** job (`prefer: 'auto'`): adopt the visualizer `GPUDevice` when it exists, otherwise Worker TS, otherwise CPU. Kill switch: `?no_gpu_compute`. See [GPU_CHORES.md](./GPU_CHORES.md).

### PCM to projectM

```
AudioWorkletPlayer.setPCMCallback()
    ↓
createProjectMPCMFeed() in projectMBridge.ts
    ↓
In-app ProjectMHost OR postMessage / BroadcastChannel('projectm-audio')
```

## Shared audio infrastructure

### AudioContextManager (`src/audio/AudioContextManager.ts`)

- Single shared `AudioContext`
- Speaker DSP (ReplayGain + pre-amp → pitch hold → 5-band EQ → true-peak limiter → volume) in the `dsp-chain` AudioWorklet: `src/sdl/dsp_chain.h` (+ `dsp_limiter.h`) compiled to `public/dsp-chain.wasm`; a `GainNode` / `EQChain.ts` / `LimiterNode.ts` are the fallback (see `docs/AUDIO_BACKENDS.md` → Speaker-path DSP)
- Analyser policy (`fftSize`, smoothing, dB range) set explicitly from `analyserPolicy.ts`
- Application-lifetime device: backends connect/disconnect sources and never `suspend()` it
- `connectInput()` / `connectVisualizerFeed()` routing
- The WASM engine's `sdl-engine` AudioWorklet feeds PCM into this shared graph; it does not open a separate audio device

### WASM playback engine (`src/audio/backends/Sdl3AudioPlayer.ts`)

The C++ engine owns buffered PCM and the streaming play ring (`src/sdl/play_ring.h`). The `sdl-engine` AudioWorklet reads that shared memory and connects to `AudioContextManager`; there is no SDL audio device, second context, or ScriptProcessor.

### Analysis ring (`src/audio/analysisRing.ts`)

Broadcast SharedArrayBuffer tap of post-DSP PCM for analysis consumers: written by the `dsp-chain` worklet and read at UI rate by `AnalysisRingReader` (`getAnalysisTap()`). Feeds the `?gpu_fft=1` live spectrum and its `dsp_fft.h` WASM golden (`src/audio/wasmFft.ts`). See `docs/AUDIO_BACKENDS.md` → Analysis ring.

## Library & storage (client)

| Module | Role |
|--------|------|
| `api/songApi.ts` | REST client for songs, tags, share, upload, MusicBrainz |
| `catalog/` | IndexedDB catalog (Dexie): remote sync, local filters/tags/stats, albums/artists, legacy import |
| `storage/trackCache.ts` | Cache API offline track storage (LRU, 500 MB default) |
| `storage/metadataCache.ts` | Parsed tags/specs (localStorage) + cover art (Cache API `flac-player-artwork-v1`); 24 h TTL, 300-entry LRU, cleared on library resync |
| `utils/trackMetadata.ts` | Tag/spec loading via Range reads (FLAC blocks walked, padding/seektable skipped); never downloads the whole file |
| `hooks/useTrackMetadata.ts` | Memory → persisted → network, in-flight dedupe; feeds `MetadataPanel` and the ShaderGUI top screen |
| `storage/queueStorage.ts` | Persisted queue + repeat/shuffle (catalog `state.queue`) |
| `storage/playlistStore.ts` | Local-first playlists (catalog `playlists` table) |
| `storage/localLibrary.ts` | Local folders (#284): directory picker / `webkitdirectory` fallback, handle on the `sources` row, permission re-check, `resolveLocalFile` |
| `catalog/localScan.ts` + `workers/libraryScanWorker.ts` | Folder scan in a worker, incremental by (path, size, mtime); tags only, audio stays on disk |
| `components/library/useWindowedRows.ts` | Windowing for the library grid and list (only rows near the viewport mount) |
| `components/OfflineCache.tsx` | Per-track download / evict UI |

Production API: **`https://storage.noahcohn.com`** (`REACT_APP_API_URL`).

### Track metadata (album, cover art, specs)

```
useTrackMetadata(track)
  → memory cache → storage/metadataCache (localStorage + Cache API) → network
  → local File:  parseBlob (lazy slices)
  → remote URL:  GET Range 0–128 KiB, then only the tag blocks still needed
                 (FLAC: STREAMINFO / VORBIS_COMMENT / PICTURE; the rest is skipped unread)
```

Do not `fetch(url).blob()` to read tags. The `File` the playback controller keeps (`currentFile`) is not cleared
when a remote track starts, so `ownsFile()` only trusts it for `blob:` URLs. For non-FLAC/WAV remote files
duration and bitrate are omitted (they would be extrapolated from the truncated window); callers fall back to
the backend's `duration`. Servers that ignore `Range` are handled: the 200 body is read only up to the needed offset.

## Backend API (FastAPI)

Local/dev: `server/app.py` on port 7860. Production library and static audio files are served from `storage.noahcohn.com`.

Key endpoints: `GET /api/songs`, `POST /api/songs/{id}/play`, `POST /api/share`, `GET /api/share/{id}`. Full contract: [API.md](./API.md).

## Build & WASM artifacts

| Artifact | Build command | Committed in `public/` |
|----------|---------------|------------------------|
| WASM engine (legacy mode `sdl`) | `npm run build:wasm` / `npm run build:wasm:sdl3` or `bash src/sdl/build.sh` (`--debug` via `scripts/build-wasm.sh --debug --sdl3`) | `sdl-audio.js`, `sdl-audio.wasm` |
| projectM | `npm run build:projectm` | `projectm/projectm-host.*` (optional; WebGL2 host, no SDL; presets fetched at runtime via `projectm/presets.json`) |

CI runs `npm run verify:wasm` against `public/wasm-source.sha256`. Production webpack uses `--env skipWasm=true` and copies prebuilt binaries.

### Bundle budget

The production entry chunk (`bundle.<hash>.js`, the script `dist/index.html` loads first) has a ceiling of
500 KiB, checked in CI by `npm run check:bundle` (`BUNDLE_BUDGET_KIB` overrides it locally). Tailwind and the
component CSS are extracted to `styles.<hash>.css` in production (style-loader stays in development for HMR).
Everything that is not needed to show the library and start playback loads on demand with `React.lazy` /
`import()` and a `webpackChunkName`: the visualizer renderers (`shader-gui`), projectM (`projectm-host`), the
generate / convert / settings / playlists tabs, the queue drawer, the tag editor, the keyboard help, room panel
and embed view, the tag parser (`music-metadata`, `tag-parser`), the local-folders panel and the WebGPU compute
chores. Remaining unnamed chunks take their module path as their name (`optimization.chunkIds: 'named'`).
Webpack only transpiles (`ts-loader` `transpileOnly`); a type error fails `npm run typecheck`, not the build.

### Type-checking

`npm run typecheck` is `tsc -b` over `tsconfig.json`'s references: one project per runtime, so a DOM global in a
worker, a Node global in page code or a type error in a test or config fails the check. `tsconfig.base.json`
holds the shared options. `tsconfig.worker.json` lists the files its entry points import (project references
need every imported file in `include`; tsc says which one is missing). Nothing is emitted for use: declaration
output and build info go to `node_modules/.cache/tsc`.

## Cross-origin isolation

Required for SharedArrayBuffer and the `sdl` WASM engine (disabled in the picker without it). The regular worklet ring falls back to `postMessage`, and analysis-ring consumers fall back to the `AnalyserNode`. Streaming and projectM work without cross-origin isolation. Every deploy target's headers are in `docs/DEPLOYMENT.md`:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Configured in `webpack.config.js` (dev), `netlify.toml`, and `vercel.json`.

## Testing

```bash
npm run test:decoder   # libflac decode unit test
npm run test:e2e       # Playwright smoke tests (tests/smoke.spec.ts)
npm run typecheck && npm run lint
```

## Listening rooms (MVP — #209)

Static playlist share (`POST /api/share`, `/playlist/{id}`) loads a track list once per client. **Synced listening rooms** add a host-authoritative WebSocket layer so guests follow the same track and playhead.

```
Host Player                    rooms.py (WS)                  Guest Player(s)
 PlaybackEngine                    │                     PlaybackEngine
   └ SyncClock (<audio>)           │                       └ SyncClock (<audio>)
 HostPublisher.observe ─ TRACK_CHANGE / PLAY / PAUSE / SEEK ─► GuestSync.reconcile
                       ─ QUEUE_UPDATE / HEARTBEAT (5 s) ─────►   load · play/pause ·
                       ◄─ TIME_SYNC (server clock) ──────────►   nudge rate · seek
```

`useListeningRoomBridge({ engine, store })` is called from `Player.tsx`. Rooms force the streaming backend's native `<audio>` path; measured drift between two tabs is tens of ms. Protocol, server, and production port: [LISTENING_ROOMS.md](./LISTENING_ROOMS.md).

## Related docs

- [AUDIO_BACKENDS.md](./AUDIO_BACKENDS.md) — backend selection guide
- [API.md](./API.md) — REST + projectM embed contract
- [LISTENING_ROOMS.md](./LISTENING_ROOMS.md) — synced listening rooms (MVP, #209)
- [DEVELOPER_CONTEXT.md](./DEVELOPER_CONTEXT.md) — complexity hotspots for agents
- [GPU_CHORES.md](./GPU_CHORES.md) — display-only peak/RMS reduce (WebGPU / Worker / CPU)
- [ROADMAP.md](./ROADMAP.md) — current open GitHub issues and priorities
