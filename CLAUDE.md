# flac_player — Agent Guide

## Backend: storage.noahcohn.com

The API backend is **storage.noahcohn.com** (not a local server).
`REACT_APP_API_URL=https://storage.noahcohn.com` in `.env` and `.env.production`.
webpack loads `.env.<mode>` then `.env` (shell variables win). The dev server's
`/api → localhost:7860` proxy only matters with `REACT_APP_API_URL=` empty, i.e. when
running the optional local backend in `server/` (see `server/README.md`).

Songs come from `GET /api/songs` on that host. Audio files are served as static files
from `https://storage.noahcohn.com/files/audio/music/{filename}`.

## How songs load (catalog/ → api/songApi.ts → api/http.ts)

```
useLibraryCatalog(filters)            // api/library.ts
  → useLibrarySync: TanStack query ['library','sync'] → syncRemoteLibrary(fetchSongPage)
      → GET /api/songs?limit=1000&offset=N&sort_by=date&sort_desc=false, every page
        (apiFetch + valibot; no host supports updated_since, so the walk diffs locally)
      → IndexedDB `flac_player` (Dexie, catalog/db.ts): tracks keyed [source+sourceId]
  → useLiveQuery over the catalog → filter / sort / tags / stats locally (catalog/libraryQuery.ts)
  → each item.url is already an absolute https:// URL (set by the backend)
  → resolveTrackUrl(url, id): the only resolver; relative → API_BASE_URL + path

engine.load(track)                    // player/PlaybackEngine.ts; every call below gets loadAbort.signal
  → backend from createAudioBackend(outputMode), built once per output mode
  → backend.load({ url, size } | { blob, name }, { signal, key, expectedDuration, startAt })   // one contract
  → engine, FLAC: probeMedia(url, size?) → ONE ranged head read (audio/mediaProbe.ts)
      → engine worker: one streaming GET from the start frame → WASM FLAC decode → sinc resample → deck ring;
        teed into the offline cache  ← 404s surface here
  → engine, other formats: fetchTrackBytes(url) → decodeAudioData → PCM to the worker → same ring  ← 404s surface here
  → native: HTMLAudioElement.src = url (range requests)
```

**One probe, one signal.** `probeMedia({url, size?}, signal)` (`src/audio/mediaProbe.ts`) is the only thing that
asks a host about a file: size, range support, container, rate/channels/bit depth/duration, FLAC STREAMINFO +
SEEKTABLE and the head bytes (tags and ReplayGain parse from those bytes). It is memoized per URL (mirror and
primary share a key), in-flight calls are shared, and a caller that aborts only leaves — the request is
cancelled when the last waiter goes. Never add a `HEAD`, `bytes=0-0` or header fetch beside it. Range support is
read from the `206` status and the size from the catalog `size`, else a `HEAD` `Content-Length`, because the host
does not send `Access-Control-Expose-Headers: Content-Range, Accept-Ranges` (a host-side fix). Every backend
`load()` and `preload()` takes an `AbortSignal`; `stop()` and the next `load()` abort the old one, which rejects
with `AbortError` promptly.
ReplayGain never blocks a load: no probe when the mode is `off`, otherwise the gain applies when the tags arrive.

`track.url` is always set by the backend. If you see a 404:
1. Open Network tab — note the exact URL that 404s
2. `GET https://storage.noahcohn.com/api/songs/debug` — shows each song's resolved URL
   and whether the file exists on disk

## API_BASE_URL usage

Defined once in `src/api/http.ts`. Catalog requests go through `apiFetch(path, schema, {signal})`.
`API_BASE_URL` is used for:
- `GET /api/songs` (catalog sync; tags and stats are computed from the catalog)
- `POST /api/songs/{id}/play`
- Fallback audio proxy: `/api/music/{id}` (only when song has no filename)

Do **not** change `API_BASE_URL` without also updating the backend CORS origins list
in `contabo_storage_manager/packages/python-bridge/app/config.py`.

## Audio pipeline

Two outputs, one contract (`AudioBackend` in `src/types/audio.ts`), via `src/audio/createAudioBackend.ts`
(#294). See `docs/AUDIO_BACKENDS.md`.

**Engine (`engine`, default):** `src/audio/engine/EngineBackend.ts` is the façade (load / promote / transport / clock)
over `engineInstance.ts` (worker + processor: creation, both message switches), `engineSources.ts` (what the worker
reads: probe, FLAC vs whole decode), `deckBook.ts` (deck generations, ring epochs, playhead) and
`preloadScheduler.ts` (the gapless / crossfade slot). Every message between main thread, worker and processor is in
`engineProtocol.ts`, and every receiver ends its `switch` with `default: … satisfies never`.
```
engine worker (workers/engineWorker.ts)            engine processor (audio/worklets/engineProcessor.ts)
  fetch / Blob slices / decodeAudioData PCM          deck A ring ─┐
  → FLAC decode → sinc converter (dsp_sinc.h)  ──►               ├─ two-deck mixer (engine_mixer.h, WASM)
  → deck ring (SAB + Atomics, or MessagePort chunks)  deck B ring ─┘   → AudioContextManager → dsp-chain → speakers
```
The main thread only sends control; a blocked page cannot starve playback. Gapless is sample-exact across
rate and channel changes (the worker converts to the context rate, the mixer maps channels); crossfade is
equal-power in the mixer; beat sync (`beatSync.ts` plans, `engine_mix_queue_beats` mixes) reads only the incoming deck
through its own sinc at the outgoing tempo, bars on bars, then glides back to 1×, and falls back to the crossfade without two
sure beat grids; varispeed is the mixer's windowed sinc (1× bit-exact). A seek is a new ring epoch
numbered by the main thread (`seek` carries it; stale `pos` / `ended` are dropped). Without cross-origin
isolation the rings travel as transferred chunks over a worker ↔ processor `MessagePort`
(`EngineBackend(manager, { sharedRing: false })` forces it). The processor chunk is excluded from webpack's
`splitChunks` (an `AudioWorkletGlobalScope` has no `importScripts`): keep the
`/* webpackChunkName: "engine-processor" */` comment on its `addModule` (`engineInstance.ts`). FLAC never takes a whole-file path,
so `getDecodedPcm()` is null. No AudioWorklet or module workers → loads reject; there is no fallback engine.

**Native streaming (`native`):** `src/audio/backends/NativeStreamingBackend.ts` — one `<audio>` per track →
MediaElementSource → the same graph; gapless / crossfade start a second element. URLs only (no local files).
Listening rooms play here (`getSyncClock`).

Speaker DSP for both outputs (ReplayGain + pre-amp → pitch hold → EQ → rack → true-peak
limiter → volume) is the `dsp-chain` AudioWorklet running `src/engine/dsp_chain.h` as WASM. The limiter
(`src/engine/dsp_limiter.h`: 4× true peak, 5 ms look-ahead, per-frame channel-linked gain, −1 dBTP) stays
after the EQ; its latency is reported next to the stretch latency (`getDspLatency()`). Gain changes ramp
and EQ coefficient changes crossfade over a render quantum. A `GainNode` / `EQChain` / `LimiterNode`
(same order, no true peak) is the fallback when it fails to load (`?dsp=webaudio` forces the fallback).
Keep `DEFAULT_EQ_BANDS` the single band layout. ReplayGain selection (`utils/replayGain.ts`): album mode
uses the track's own album gain, the peak comes from the same tag, peak protection never depends on the
limiter toggle. `npm run test:native` (host) covers the limiter and the mixer; CI runs it.

**Speed vs varispeed (#283):** the engine's mixer plays varispeed; with "Keep pitch" (default) the chain's
`dsp_stretch.h` (Signalsmith Stretch, pinned in `scripts/dsp-third-party.sh`) transposes by 1/rate.
Backends report `setSourceRate(rate, preservePitch, 'graph' | 'element')`; native `<audio>` is
`'element'` (holds pitch itself, chain stays 1× — rooms' nudges never touch the stretcher). Only
`configure_stretch` (worklet constructor) allocates; `dsp-chain.wasm` memory is fixed (10 MiB, growth off).

**DSP rack (listening studio):** `src/engine/dsp_graph.h` runs ordered, bypassable modules between the tone EQ
and the limiter (the limiter stays last): parametric EQ (`dsp_peq.h`, 16 RBJ bands, AutoEQ shapes), bs2b
crossfeed (`dsp_crossfeed.h`), uniformly partitioned convolution (`dsp_convolver.h`, block 128, Signalsmith
Linear `RealFFT`; never `dsp_fft.h`, which is not real-time safe). Fixed capacity: `configure_rack` (worklet
constructor, beside `configure_stretch`) is its only allocation, `DSP_CONV_HEAP_BUDGET` 3.53 MiB = 131072
channel-taps (stereo 65536); raise the budget in `wasm-flags.sh` with it, never turn growth on. A settled-off
module is skipped, so all-off is bit-exact; bypass and A/B fade over 20 ms; IR swaps crossfade.
```
RackPanel (Settings) → RackController (audio/rack/rackController.ts, started from Player)
  preset: RackPreset v1 (rackPreset.ts) → encodeRackPreset → AudioContextManager.setRack → worklet `rack`
  IR: WAV → workers/rackWorker.ts (decode, dsp_sinc resample, fit) → setRackIr → worklet `rackIr` (staged, prepared on the audio thread)
  A/B: loudnessMatch.ts in the worker (pink noise, program_* BS.1770-4) → trim dB → `ab` + `abTrimDb`
  storage: Dexie v3 `rackPresets`, `impulseResponses`; current preset per device at state `rack:device:<sinkId|default>`
```
Wire format (`DspRackWire`) lives in `worklets/dspChainMessages.ts`; `dspChainProcessor.js`'s `applyRack` and
`audio/rack/rackWasm.ts`'s `writeRack` must stay in step with it. Without the WASM chain
`getRackStatus()` is `unavailable` with a reason and the panel says so. `npm run test:native` and
`test:dsp-golden` (`dsp_rack_*`) pin the acceptance numbers; see `docs/AUDIO_BACKENDS.md` → DSP rack.

**Analysis ring (shared post-DSP PCM tap):** the dsp-chain worklet (`dspChainProcessor.js`) writes
an 8 × u32 header + data layout into a SharedArrayBuffer; `src/audio/analysisRing.ts` reads it
(`getAnalysisTap()`; `readLatest` snapshots, `readSince` cursors). Keep the two in sync. Writers only
memcpy — FFT / analysis runs on reader threads (`src/engine/dsp_fft.h` via `src/audio/wasmFft.ts`, the
EBU R128 meter `src/engine/dsp_loudness.h` via `src/audio/loudnessMeter.ts`, or gpu-chores WebGPU),
never in an audio callback. The projectM feed reads it too (`createProjectMPCMFeed` in `projectMBridge.ts`),
whichever output plays.

**`AudioContextManager`** is the façade over `contextLifecycle.ts` (watch / resume / unlock / idle suspend),
`audioGraph.ts` (nodes, dsp-chain attach, WebAudio fallback) and `rackTap.ts` (rack preset and IRs, analysis ring,
latency). It alone constructs the context.

**Context lifecycle (#259):** one shared `AudioContext` at the device rate for the session
(decision record in `docs/AUDIO_BACKENDS.md`; `?ctxrate=native` restores per-file-rate rebuilds).
The engine calls `unlock()` synchronously from user play commands and reports
`setPlaybackActive(playing|loading)`; the manager resumes on gesture / visibility / `statechange`
(incl. iOS `interrupted`) and suspends after 10 s idle. Never open throwaway contexts.
The output contract (AudioContext / WebGPU device / WebGL2 options and who may construct them) is the
comment block in `src/audio/contextContract.ts`; `openAudioContext` there is the only `new AudioContext`.

## Visualizer pipeline

```
AnalyserNode → VisualizerShell
  → ShaderGUI: WebGPU → WebGL2 → Canvas2D (rendererSelection.ts)
  → projectM: optional WASM host (?aesthetic=projectm|split)
```

- One `GPUDevice` per session from `GpuDeviceService` (`visuals/webgpu/deviceService.ts`), lent to the
  visualizer and gpu-chores; analyser changes go through `setAnalyser()`, never a re-init.
- WebGL2 survives `webglcontextlost`/`restored`. projectM: `ProjectMEngine` owns one canvas + main loop
  (SDL-free `emscripten_webgl_create_context` host); presets come from `public/projectm/presets.json`
  at runtime (`?preset=`).

## Playback engine (#258)

```
React views ─ selectors (useTransport / useQueue / useClock …) ─┐
            └ useActions() → usePlayerActions (room-aware) ──┐   │
                                                            ▼   │
PlaybackEngine (player/PlaybackEngine.ts) ── writes ──► player store (zustand, playerStore.ts)
  façade: transport commands, transport state machine (transport.ts), honest clock (clock.now())
  ├─ loadPipeline.ts  load token + AbortController, serialized backend loads
  ├─ queueCursor.ts   queue order, shuffle / repeat neighbours, the preloaded next track
  └─ outputSwitch.ts  backend (one per output mode), output mode and room sync switching
```

- One active audio path; every load gets a token and stale results are dropped; backend loads are serialized
- Graph rebuild → engine reloads the current track at `clock.now()` and keeps playing
- `'ended'` counts only from the current backend for the current load
- Only the scrubber / time readouts / MediaSessionBridge subscribe to `useClock()` (≤4 Hz); `Player` never does.
  rAF code (ShaderGUI) reads `engine.clock.now()` directly
- Persistence (`player/persistence.ts`): position every 5 s + `pagehide` from the clock, queue/volume on change
- Errors → store toasts (`PlayerToasts`) + top-level `ErrorBoundary` (`src/index.tsx`)
- Engine unit tests use `tests/helpers/fakeEngine.ts` (fake backend + clock)

## Listening rooms (#209)

```
Player.tsx → useListeningRoomBridge({ engine, store }) → useListeningRoom
  host:  HostPublisher.observe(SyncClock) → WS → server/rooms.py → guests
  guest: GuestSync.reconcile → engine.load({autoplay:false}) / play / seek / nudgeRate
```

- Join links are `?room={id}` (relative asset paths break deep `/room/{id}` reloads); host token in sessionStorage only
- Rooms play through the `native` output (`PlaybackEngine.setSyncMode` switches the effective mode; `getSyncClock`);
  leaving restores the user's output
- Server: `server/rooms.py` router mounted in `server/app.py` (in-memory → one uvicorn worker); production bridge port pending
- Details: `docs/LISTENING_ROOMS.md`

## Styling and accessibility

Tailwind CSS v4: `src/index.css` (imported by `src/index.tsx`) → `postcss.config.mjs` → `postcss-loader`. Palette tokens
live in its `@theme static` block (`bg-surface`, `--color-gui-*`); don't add arbitrary `bg-[#…]` colors. ShaderGUI keeps
hand-written CSS: `ShaderGUI.layout.css` (mirrored by `WAVEFORM_LAYOUT`) and `ShaderGUI.overlays.css`.

Shortcuts come from one map (`hooks/keyboardShortcutMap.ts`); the help dialog renders it, so add keys there. Custom
controls are ARIA sliders (`utils/sliderKeys.ts`). `eslint-plugin-jsx-a11y` runs in lint and `tests/a11y.spec.ts` runs axe.

## Library catalog (IndexedDB, phase 1)

- One Dexie database `flac_player` (`src/catalog/db.ts`): `tracks`, `albums`, `artists`, `artwork`,
  `sources`, `scanState`, `playlists`, `state` (the saved queue lives at `state.queue`); version 2 adds
  `analysis` and `analysisData` (track analysis, kept apart so a sync never overwrites them); version 3 adds
  `rackPresets` and `impulseResponses` (the DSP rack); version 4 adds `trackOverrides` (tapped tempo, this device only).
  Schema changes are a new `db.version(n)` with an upgrade — never edit an existing version.
- The catalog is the offline source of truth for the library view; `trackCache` stays the audio store.
  Remote rows are `source: 'library'`; host-trashed rows stay with `trashed: true` and are hidden.
- Edits mirror into the catalog after the host accepts them (`catalog/libraryRows.ts`).
- `migrateLegacyStorage` moves the pre-catalog `flac_player_playlists` DB and localStorage queue in once.
- Local folders (#284, `storage/localLibrary.ts`): `sources` rows of kind `folder` (Chromium, the
  `FileSystemDirectoryHandle` is stored on the row) or `files` (`webkitdirectory` fallback, this page only).
  Rows are `source: 'local'`, `sourceId` `<folderId>:<path>`, id `local-<folderId>:<path>`, `url` `local:…`
  (an identity key, never fetched) and a `local` `LocalFileRef`. Scans run in `workers/libraryScanWorker.ts`
  (`catalog/folderScanCore.ts` stays free of Dexie for the worker bundle).
- Local tracks play through `resolveLocalFile` → `backend.load({ blob, name })` on the engine (FLAC: the
  worker's range reader over the `Blob`; other formats: whole decode). Never put `local:` or `blob:` in a
  `{ url }` source; native streaming refuses local tracks (`PlaybackEngine` switches to the engine). Both library layouts are windowed (`components/library/useWindowedRows.ts`); no paging.
- Tests get a fresh `fake-indexeddb` factory per test (`tests/setup.ts`); pass a `CatalogDb` on its own
  `IDBFactory` where a test needs isolation.

## Track analysis (#295)

```
Player (5 s after mount) → import('analysis/instance') → TrackAnalysisScheduler (main thread)
  plans from IndexedDB (rows without a current analysis), one job at a time, results in batches
  → workers/trackAnalysisWorker.ts
      tags:  probeMedia + readProbeMetadata (ranged head reads) | parseBlob for folder files
      full:  offline cache / File / streamBody(priority low) → FLAC (wasm-audio-decoders) or WAVE
             → ProgramMeter (dsp-chain.wasm program_*: BS.1770-4 integrated, EBU 3342 LRA, true peak)
             + features_* (dsp_features.h: onset envelope → tempo, beat grid; pitch classes → key, Camelot)
             + WaveformCollector (min/max pairs → Int8, gpu-chores pyramid on read)
  → catalog `analysis` (small, merged into rows) + `analysisData` (waveform, gating histogram, beats) + `artwork` (SHA-256)
```

- Order: full pass for folder and cached tracks (no network), tags pass for every other library row, full
  pass for played rows, then (Settings → "Analyze whole library") the rest. Resumable: the queue is derived
  from the tables, valid while `ANALYZER_VERSION` (`analysis/protocol.ts`) and the file signature
  (`analysisSignature`: url + size, or folder size + mtime) hold. Bump the version when results change;
  rows from `ANALYZER_USABLE_VERSION` on keep serving their fields until the new full pass (a bump must not re-read the
  whole library's tags). Beat sync asks for the successor's grid (`PlaybackEngine.setBeatGridRequester` →
  `TrackAnalysisScheduler.request`): that one track gets a full pass first, over the network if need be.
- Playback first: `hold` while the transport is `loading` or for 30 s after an engine underrun, `background`
  (half a core, ≤ 4× real time, so a download stays near CD-FLAC 4× ≈ 5.6 Mbit/s) while playing; the current track is never analysed while it is current.
- Merge (`catalog/trackAnalysis.ts`, `applyAnalysis`): analysis fills only fields the host / scan left empty;
  a title equal to the file name is replaced by the tag title. ReplayGain: host > file tags > derived
  ReplayGain 2.0 (−18 LUFS). Album gain merges the tracks' gating histograms (`refreshAlbumGains`), only when
  every track of the album has a full pass. Tempo: tapped (`trackOverrides`, `effectiveTempo`) > host > measured; key: host >
  measured; the beat grid is only ever measured. `analysis/musical.ts` holds keys, Camelot distance, harmonic matches, taps. The library view, the aggregates and playback all see merged rows.
- `dsp_loudness.h` `DspLoudnessProgram` matches libebur128 1.2.6 (exact mode) to < 1e-4 LU integrated and
  < 0.01 LU LRA; `tests/native/dsp_loudness_test.cpp` pins the EBU Tech 3341 / 3342 cases.
- The scrubber falls back to the stored waveform (`useStoredWaveform`) when the output has no decoded PCM.
- `?analysis=off` disables it. Results are never written back to the host.

## Debug logging

Off by default. Enable with `REACT_APP_DEBUG=true` in `.env` (webpack DefinePlugin).
Helper: `src/utils/debug.ts` — used by `api/http.ts` and `api/songApi.ts`.

## Key invariants to maintain

- `resolveTrackUrl()` (`api/http.ts`): fallback URL is `${API_BASE_URL}/api/music/${encodeURIComponent(id)}`
  — this only fires when the backend sends a song with no URL (shouldn't happen normally)
- A `{ url }` source is `http`, `https` or `gs://` — don't pass relative paths
- The backend must always return absolute `https://` URLs in the `url` field
- Default output mode is `engine` (`DEFAULT_OUTPUT_MODE`, `types/audio.ts`); saved pre-#294 modes migrate to it
  (`normalizeOutputMode`, `player/persistence.ts`)
- Only `source: 'library'` tracks reach library endpoints, share links and rooms
  (`isLibraryTrack()`, `types/track.ts`); playlists and the saved queue also keep local-folder ids
  (`isResolvableTrack()`); ids in paths are `encodeURIComponent`-ed

## Deployment base path

Root-hosted by default. For a subpath (e.g. `https://host/flac-player/`) build with
`PUBLIC_PATH=/flac-player/ npm run build`. It feeds webpack `publicPath`, the HTML
template, the SW precache/scope, and runtime asset URLs (`src/utils/publicPath.ts`).
Server rewrites must serve `<base>/service-worker.js` as JS, not the SPA fallback.

## WASM builds

```bash
npm run build:wasm:dsp     # public/dsp-chain.wasm: dsp_chain.h (+ dsp_graph.h rack) + dsp_fft.h + dsp_loudness.h + engine_mixer.h + dsp_sinc.h + dsp_features.h
npm run build:projectm     # optional Milkdrop host
npm run verify:wasm        # CI artifact check
```

Flags come from named profiles in `scripts/wasm-flags.sh` (`standalone-dsp`, `projectm`); a new C++
library gets a profile there, never an inline `em++` line. `standalone-dsp` builds with `-Wall -Wextra -Werror`
(third-party headers via `-isystem`). The fixed budgets are `static_assert`ed (`dsp_stretch.h`, `dsp_convolver.h`,
total memory in `dsp_wasm_entry.cpp`): raise the profile's memory with a budget. `-flto` is off (measured, no gain;
`docs/WASM_TOOLCHAIN.md`). Both are built with the emsdk in
`scripts/emsdk-version` (the build refuses any other emcc; if `$EMSDK` points at another release,
`export EMSDK=$PWD/emsdk`). Only `dsp-chain` compiles `src/engine/dsp_chain.h`: one module, one
instance per role (speaker chain, engine mixer, engine worker converters, main-thread analysis, track
analysis worker, rack worker).
Every source hash covers `wasm-flags.sh`, so a flag change rebuilds both. Never merge `public/*.wasm`
or `*.sha256` textually; rebuild them.

Production webpack (`npm run build`) copies prebuilt artifacts from `public/` — no emsdk required.

## Embeddable mini player

`src/embed/` (`<FlacMiniPlayer>`, `mountMiniPlayer`, script/iframe entry `standalone.tsx`) is a
separate, small entry built by `npm run build:embed` (`webpack.embed.config.js` → `dist-embed/`).
It plays through one native `<audio>` and must not import the engine, store, catalog, projectM,
ffmpeg, WebGPU or Tailwind. Its only links into the app are `DEFAULT_EQ_BANDS` and
`openAudioContext` (for a non-flat `eq` preset). Props contract: `docs/EMBED.md`.

## Related docs

- `docs/ARCHITECTURE.md` — system diagram
- `docs/AUDIO_BACKENDS.md` — backend selection
- `docs/TEMPO_AND_KEY.md` — tempo, beat grid, key: accuracy, tap tempo, harmonic next, library decision
- `docs/API.md` — REST + projectM embed
- `docs/LISTENING_ROOMS.md` — synced listening rooms
- `docs/EMBED.md` — embeddable mini player
- `AGENTS.md` — full agent reference
