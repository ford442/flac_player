# DEVELOPER CONTEXT

Last updated: December 2026

## 1. High-Level Architecture & Intent

*   **Core Purpose:** High-performance in-browser audio player for FLAC/WAV and library-backed streaming. Features **two audio outputs behind one contract** (a buffered engine: worker-fed rings into a two-deck C++/WASM mixer worklet; and native `<audio>` streaming), a fail-closed WebGPU ShaderGUI, and an optional projectM Milkdrop host.
*   **Tech Stack:**
    *   **Frontend:** React 18, TypeScript, CSS3.
    *   **Build:** Webpack 5, Babel, lazy dynamic imports for each audio output.
    *   **Audio Engines:** See [AUDIO_BACKENDS.md](./AUDIO_BACKENDS.md). Default is the engine (`src/audio/engine/EngineBackend.ts`); native streaming (`NativeStreamingBackend.ts`) is the other output and the listening-room path.
    *   **Visualization:** WebGPU is required for ShaderGUI. `src/visuals/webgpuProbe.ts` validates the adapter, device, and canvas context; failure produces a fatal visualizer panel without blocking audio. WebGL2 is an **opt-in** fallback (`?visualizer=webgl2` / Compatibility toggle) and is never selected automatically; projectM WASM remains optional.
    *   **Backend API:** FastAPI (`server/app.py`); production at `storage.noahcohn.com`.
*   **Design Patterns:**
    *   **Strategy Pattern:** `createAudioBackend(mode)` returns a `ConfigurableAudioBackend` implementation.
    *   **Observer Pattern:** Players call `setStateChangeCallback` for UI updates.
    *   **Shared context:** `AudioContextManager` owns one `AudioContext`, EQ chain, and analyser routing.

## 2. Feature Map

| Feature | Entry point |
|---------|-------------|
| Player orchestration | `src/components/Player.tsx` |
| Playback engine + store | `src/player/PlaybackEngine.ts` (+ `loadPipeline.ts`, `queueCursor.ts`, `outputSwitch.ts`), `src/player/playerStore.ts`, `src/player/selectors.ts` |
| Backend factory | `src/audio/createAudioBackend.ts` |
| Engine output (default) | `src/audio/engine/EngineBackend.ts` (control; + `engineInstance.ts`, `engineSources.ts`, `deckBook.ts`, `preloadScheduler.ts`), `src/workers/engineWorker.ts` (reads, decode, conversion), `src/audio/worklets/engineProcessor.ts` (mixer) |
| Engine rings / messages | `src/audio/engine/engineRing.ts` (SAB + Atomics, MessagePort chunks), `src/audio/engine/engineProtocol.ts` |
| Engine C++ | `src/engine/engine_mixer.h` (two decks, gapless, crossfade, beat sync, varispeed), `src/engine/dsp_sinc.h` (converter), `src/engine/dsp_features.h` (tempo, beat grid, key; offline) |
| Native streaming | `src/audio/backends/NativeStreamingBackend.ts` |
| projectM PCM feed | `createProjectMPCMFeed` (`src/utils/projectMBridge.ts`), an analysis-ring reader |
| Library / API client | `src/api/http.ts`, `src/api/songApi.ts`, `src/api/library.ts` (TanStack Query) |
| Offline cache | `src/storage/trackCache.ts`, `src/components/OfflineCache.tsx` |
| Queue persistence | `src/storage/queueStorage.ts` |
| Playlist share (static) | `src/api/songApi.ts` (`createShare`, `fetchSharedPlaylist`) |
| Listening rooms (planned) | [LISTENING_ROOMS.md](./LISTENING_ROOMS.md) — `useListeningRoom`, `/room/{id}` |
| EQ / crossfade settings | `src/audio/EQChain.ts`, `src/hooks/useAudioSettings.ts` |
| Visualizer shell | `src/components/VisualizerShell.tsx` |
| ShaderGUI | `src/components/ShaderGUI/ShaderGUI.tsx` |
| gpu-chores (peaks / RMS) | `src/gpu-chores/`, `src/hooks/useGpuChoresOverview.ts` |
| projectM host | `src/components/ProjectMHost.tsx`, `src/projectm/ProjectMEngine.ts` |
| Renderer selection | `src/visuals/rendererSelection.ts` |

## 3. Complexity Hotspots

*   **WASM memory (`public/dsp-chain.wasm`, `src/audio/engine/engineWasm.ts`):**
    *   One module, one compile of `dsp_chain.h`, one instance per role: speaker chain, engine mixer, each worker converter, main-thread analysis. Memory is a fixed 10 MiB (growth off), so views never go stale; only `configure_stretch` and `configure_rack` allocate.
    *   PCM lives in JS rings (16 s per deck, capped at 16 MiB), never in WASM memory beyond one render quantum.
    *   **Toolchain pin:** every WASM artifact is built with the emsdk in `scripts/emsdk-version` (`scripts/emsdk-env.sh` refuses another emcc). Flags come from the profiles in `scripts/wasm-flags.sh` (`standalone-dsp`, `projectm`). Audio C++ uses `-fno-exceptions -fno-rtti`.
    *   **projectM heap:** default 16 MiB initial, **256 MiB `MAXIMUM_MEMORY`** (measured: stays at 16 MiB rendering at 4K with preset switching), no SDL (WebGL2 context via `emscripten_webgl_create_context`), exception catching on (libprojectM throws on bad presets), WebGL2-only (`FULL_ES3`, which implies `FULL_ES2`), `-O2`, no pthread; hashed in `public/projectm/projectm-source.sha256`.
*   **Engine worker → processor (`engineWorker.ts` → `engineProcessor.ts`):**
    *   The worker writes each deck ring; with a SharedArrayBuffer it waits on `Atomics.waitAsync` when the ring is full, otherwise it sends transferred chunks and waits for `ring-consumed` credit. The main thread only sends control, so blocking it cannot starve playback.
    *   A seek is a new ring epoch numbered by the main thread; stale `pos` / `ended` messages are dropped.
    *   The processor chunk must not depend on a webpack split chunk (an `AudioWorkletGlobalScope` has no `importScripts`): keep the `/* webpackChunkName: "engine-processor" */` comment on its `addModule`.
*   **Cross-origin isolation (`webpack.config.js`, hosting headers):**
    *   COOP/COEP enables SharedArrayBuffer rings and the analysis tap; without it the engine uses MessagePort chunks and still plays. Per-host header blocks: `docs/DEPLOYMENT.md`.
*   **WebGPU lifecycle (`src/visuals/webgpuVisualizer.ts`):**
    *   `GpuDeviceService` (`src/visuals/webgpu/deviceService.ts`) requests the adapter (compatibility-mode retry; fallback adapters refused unless `?webgpu=fallback-ok`) and device **once** per session and lends it to `WebGPUVisualizer` and gpu-chores. Borrowers never destroy it; only `device.lost` drops it (`deviceLostRecovery.ts`). A new analyser reaches the live visualizer through `setAnalyser()`, so sample-rate or graph changes keep the device. `window.webgpuProbe.deviceRequests` counts requests.
    *   gpu-chores **adopts** that same device for peak/RMS compute and never calls `requestDevice()`. Kill switch: `?no_gpu_compute`.
    *   Manual resource cleanup in `destroy()`; 60 fps rAF loop. Probe/init/device-loss failures remain local to the GPU surface.
*   **ShaderGUI layout contract (`src/visuals/waveformContract.ts`):**
    *   Knob/LED glow UVs, palette colors, and intensity scales live in `WAVEFORM_LAYOUT`.
    *   Both WGSL (`src/shaders/waveform.wgsl`, injected by `waveform.ts`) and GLSL (`src/visuals/webgl2/shaders/waveform.ts`) inject these constants — change positions in **one** place.
    *   `Alt+D` debug modes (`uv`, `waveform-only`, `audio-bins`, `spectrum`) remain available for the active WebGPU or WebGL2 shader.
    *   Guard: `npm run test:visualizer` asserts layout injection parity + debug mode helpers.

## 4. Inherent Limitations & "Here be Dragons"

*   **Engine vs native:** Native streaming plays URLs only (no local files) and is the listening-room path; the engine needs AudioWorklet and module workers (no fallback engine). Switching outputs reloads the track at the current position.
*   **Test coverage:** Playwright smoke tests plus a real decode→playback→analyser integration harness (`tests/browser/audioPipeline.test.ts`, shipped via [#196](https://github.com/ford442/flac_player/issues/196)).
*   **Deploy credentials:** `scripts/deploy.py` contains environment-specific SFTP config.
*   **HTTPS + isolation:** AudioWorklet and workers need a secure context; COOP/COEP adds SharedArrayBuffer rings and the analysis tap.
*   **WebGPU fail-closed default:** ShaderGUI probes WebGPU unless the user opts into WebGL2 (`?visualizer=webgl2` or Settings → Compatibility visualizer). Failed probes do not auto-start GL. Canvas2D is `DEBUG_VISUALIZER=canvas2d` only. Inspect `window.webgpuProbe` for reason, `powerPreference`, `requestedFeatures`, browser brand, and adapter data; audio playback is independent.

## 5. Key Flows

**Load and play (engine — default)**

1. User selects track → `useActions().playTrack` → `PlaybackEngine.load(track)` (URL already resolved by `resolveTrackUrl`).
2. Backend built once per mode by `createAudioBackend('engine')` → `backend.load({ url, size }, { signal, key, expectedDuration, startAt })`.
3. FLAC: `probeMedia` (one ranged head read) → engine worker: streaming GET → WASM decode → sinc → deck ring → `engine-processor` mixer → `AudioContextManager` → dsp-chain → analyser → visualizer.
4. `preload` fills the other deck; the mixer joins it sample-exactly (gapless) or with an equal-power crossfade.

**projectM PCM**

1. The dsp-chain worklet writes post-DSP PCM into the analysis ring (either output).
2. `createProjectMPCMFeed()` reads it → `projectMBridge` → in-app `ProjectMHost` or external embed.

**Library fetch**

1. `songApi.fetchSongs()` → `GET /api/songs` on `REACT_APP_API_URL` (default `storage.noahcohn.com`).
2. Every page is synced into the IndexedDB catalog (`src/catalog/`); the library view reads from it. Each item includes absolute `https://` `url`.

## 6. Debug logging

Set `REACT_APP_DEBUG=true` in `.env`. Central helper: `src/utils/debug.ts` (used by `api/http.ts`, `api/songApi.ts`). **Off by default** in production builds.

## 7. Related docs

- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [AUDIO_BACKENDS.md](./AUDIO_BACKENDS.md)
- [ROADMAP.md](./ROADMAP.md)

## 8. Audio pipeline test fixtures and commands

Audio fixtures under `tests/fixtures/` must be synthetic, original, or otherwise
clearly licensed for repository use. Keep them short and small so pull-request
tests remain fast. Fixture sample rate and channel layout are part of the test
contract: prefer 44.1 kHz stereo and do not change either without updating the
assertions and documenting why a different layout is needed. Analyser fixtures
must contain intentional, non-silent signal; silence cannot prove graph routing.

ReplayGain fixtures must retain explicit track and album metadata. In particular,
`replaygain-loud.flac` is expected to expose `REPLAYGAIN_TRACK_GAIN=-6.5 dB` plus
album gain and peak metadata. The deterministic graph test parses those real tags,
applies the same application helper used by playback, and records the resulting
gain and limiter node settings.

Run the audio validation layers with:

```bash
npm run test:decoder    # committed FLAC bytes through the WASM decoder
npm run test:unit       # deterministic jsdom graph, scheduling, and helper tests
npm run test:streaming  # native Web Audio and AudioWorklet in headless Chromium
```

The browser-audio suite uses Vitest's own local server and imports
`createAudioBackend()` directly. It does not require the remote API, a local
FastAPI process, physical speakers, WebGPU, or the React application UI.
Chromium is authoritative for the native Web Audio graph, AudioWorklet execution,
and analyser DSP; jsdom is used only for deterministic graph and scheduling
assertions.
