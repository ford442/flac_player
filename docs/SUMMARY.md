# FLAC Player - Implementation Summary

Last updated: December 2026

## Project Overview

A React/TypeScript high-fidelity audio player with **two audio outputs behind one contract** (a buffered engine and native streaming), a **fail-closed WebGPU visualization session**, optional **projectM Milkdrop host**, and **library management** backed by `storage.noahcohn.com`.

## Key Features

### Audio
- **Two outputs:** Engine (default: worker-fed rings into a two-deck C++/WASM mixer worklet) and Native streaming (`<audio>`, listening rooms)
- **FLAC/WAV/MP3**: FLAC decoded in WASM in the engine worker while it streams; other formats via `decodeAudioData` into the same ring
- **5-band EQ**, playback rate (sinc varispeed, pitch hold), volume
- **Gapless** (sample-exact across rate / channel changes) and **equal-power crossfade**
- **Offline track cache** via Cache API (`trackCache.ts`)

### Library & playback
- Full library from `GET /api/songs` with filter, sort, pagination
- Ratings, tags, inline editing, smart mix by shared tags
- Queue with drag-reorder, repeat/shuffle, shareable playlists (TinyURL)
- MusicBrainz metadata lookup, AI-generated track fields
- Upload workflow via storage admin + rescan

### Visualization
- **ShaderGUI** — hardware-panel WebGPU shader (waveform, knobs, queue screen)
- **Renderer policy:** WebGPU is the default and fails closed: probe failure produces a fatal visualizer panel while audio continues (no automatic GL ladder, #202). WebGL2 is **opt-in** (`?webgl2=1` / Compatibility toggle) and always badged + reflected in the page title.
- **projectM** — optional in-app Milkdrop WASM (`?aesthetic=projectm|split`)
- Beat-sync preset switching, `.milk` import

### Build & quality
- TypeScript strict mode, ESLint, `npm run typecheck`
- Playwright smoke tests (`npm run test:e2e`)
- WASM artifacts (`dsp-chain.wasm`: speaker DSP + engine mixer + converters; optional projectM) committed to `public/`
- CI: lint, typecheck, verify:wasm, production build

## Project Structure (abbreviated)

```
flac_player/
├── src/
│   ├── components/       Player, LibraryView, QueuePanel, ShaderGUI, VisualizerShell, ProjectMHost
│   ├── audio/            createAudioBackend, AudioContextManager, EQChain, analysisRing, mediaProbe
│   │   ├── engine/       EngineBackend (default output), engine rings / messages / WASM loader
│   │   └── backends/     BaseAudioBackend + NativeStreamingBackend
│   ├── engine/           engine_mixer.h, dsp_sinc.h, dsp_chain.h … (C++ → public/dsp-chain.wasm)
│   ├── workers/          engineWorker (reads, FLAC decode, conversion), libraryScanWorker
│   ├── player/           PlaybackEngine, zustand store, selectors, persistence
│   ├── hooks/            usePlayerActions, useLibraryState, useAudioSettings
│   ├── api/              http.ts, schemas.ts, songApi.ts, library.ts
│   ├── catalog/          IndexedDB library catalog (Dexie): sync, query, aggregates
│   ├── storage/          trackCache, queueStorage, playlistStore
│   ├── visuals/          WebGPU probe + canvas policy; opt-in WebGL2; gpu resource modules, webgpuVisualizer, math
│   └── projectm/         ProjectMEngine, projectm_host.cpp
├── scripts/              build-dsp-wasm.sh, build-projectm-wasm.sh, verify-wasm-artifacts.sh
├── docs/                 ARCHITECTURE.md, AUDIO_BACKENDS.md, API.md
└── tests/                smoke.spec.ts (Playwright)
```

## Build Commands

```bash
npm install
npm start                    # dev server, COOP/COEP headers
npm run build                # production (prebuilt WASM in public/)
npm run build:all            # rebuild WASM modules + webpack
npm run build:wasm           # = build:wasm:dsp: public/dsp-chain.wasm (DSP chain + engine mixer)
npm run build:projectm       # optional Milkdrop WASM
npm run verify:wasm          # CI artifact freshness check
npm run typecheck && npm run lint
npm test                     # decoder unit + Playwright e2e
```

## Current Working State (July 2026)

Live against **`https://storage.noahcohn.com`**:

- **Library** — full catalog, CORS, tags, ratings, search, smart mix
- **Engine playback** — default output; one streaming GET per load / seek (range requests) against Contabo/static files
- **Gapless / crossfade / ReplayGain** — sample-exact gapless and equal-power crossfade in the engine mixer (#294); ReplayGain in the shared dsp-chain
- **Uploads** — storage admin → FLAC conversion → `songs.json` index

Foundation refactor ([#193](https://github.com/ford442/flac_player/issues/193)) is **done**: playback backends live under `src/audio/backends/` with shared `BaseAudioBackend`, and playback lifecycle is owned by `usePlaybackController`. Native-rate `AudioContext` ([#194](https://github.com/ford442/flac_player/issues/194)) is **done**. WASM dual-backend hardening ([#212](https://github.com/ford442/flac_player/issues/212)) is **done** (512 MiB heap cap, configure ABI, SDL2 playback retired). Stream-seek ABI, SIMD DSP and SDL playback rate ([#219](https://github.com/ford442/flac_player/issues/219)) and hi-fi seek/gapless ([#220](https://github.com/ford442/flac_player/issues/220)) are **done**, as is the GPU FFT / WebGPU pass work ([#221](https://github.com/ford442/flac_player/issues/221)). The four backends those issues built were replaced by one engine and native streaming in [#294](https://github.com/ford442/flac_player/issues/294). See [ROADMAP.md](./ROADMAP.md).
- **Shareable playlists** — `?share=<id>` loads from `/api/share/<id>`
- **Two audio outputs** — user-selectable; the engine's worker, worklet and WASM load lazily
- **Visualizer** — required WebGPU ShaderGUI + optional projectM split mode
- **Offline cache** — per-track download via Cache API
- **Tests** — Playwright smoke suite + decoder unit test

## Browser Requirements

- Modern browser (Chrome 90+, Firefox 88+, Safari 14+)
- Web Audio API (required)
- WebGPU (required for ShaderGUI; audio remains available on probe failure)
- HTTPS + COOP/COEP for shared-memory AudioWorklet transport and the WASM engine

## Documentation Map

| Doc | Purpose |
|-----|---------|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | System diagram, data flows, WASM build |
| [AUDIO_BACKENDS.md](./AUDIO_BACKENDS.md) | When to use each backend |
| [API.md](./API.md) | REST endpoints + projectM embed |
| [DEVELOPER_CONTEXT.md](./DEVELOPER_CONTEXT.md) | Agent-oriented complexity notes |
| [ROADMAP.md](./ROADMAP.md) | Open-issue backlog and shipped foundation |

## Deployment

Static hosting after `npm run build` → `dist/`. Configure COOP/COEP in production. Set `REACT_APP_API_URL=https://storage.noahcohn.com` for production API.

See root `README.md` and `DEPLOYMENT.md` for platform-specific steps.
