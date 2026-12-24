# flac_player

A high-quality React application for playing FLAC and WAV audio files with WebGPU shader-based visualization.

## Features

- **Two audio outputs, one contract**: the Engine (default) and Native streaming (`<audio>`) — see [docs/AUDIO_BACKENDS.md](docs/AUDIO_BACKENDS.md)
- **Engine**: a worker streams and decodes FLAC (WASM) into a ring that a two-deck C++/WASM mixer plays in an AudioWorklet; sample-exact **gapless** across sample-rate and channel changes, equal-power **crossfade**, **beat-synced** transitions, windowed-sinc varispeed; other formats go through `decodeAudioData` into the same ring
- **Instant start**: remote files play while they download (HTTP range requests, no full download); a busy page cannot starve playback
- **5-band EQ** (60 / 250 / 1k / 4k / 12k Hz) and playback-rate control (`EQPanel`; speed is disabled on backends that cannot honor it)
- **DSP rack** (Settings): parametric EQ with AutoEQ import, bs2b crossfeed, impulse-response convolution and loudness-matched A/B, ahead of a true-peak limiter; presets are remembered per output device
- **ReplayGain** loudness normalization (track or album gain, with peak protection)
- **Track analysis**: a background worker fills in tags, artwork, EBU R128 loudness, scrubber waveforms, tempo and key (`?analysis=off` disables it); BPM / key columns and filters, harmonic "next track" suggestions and tap tempo ([docs](docs/TEMPO_AND_KEY.md))
- **Local folders**: play FLAC and other files from your own disk without uploading them
- **Listening rooms**: host-controlled synced playback — see [docs/LISTENING_ROOMS.md](docs/LISTENING_ROOMS.md)
- **Embeddable mini player** for other sites — see [docs/EMBED.md](docs/EMBED.md)
- **Offline track cache**: Download tracks for offline playback via Cache API (`OfflineCache` UI)
- **Convert (MP3 ↔ FLAC)**: Client-side convert & download in the **Convert** tab (ffmpeg.wasm; files never leave the browser)
- **WebGPU Visualization**: Real-time ShaderGUI hardware panel with audio-reactive WGSL shaders
- **WebGL2 / Canvas2D**: opt-in compatibility renderers (`?webgl2=1` or the Compatibility toggle), always labeled with an on-screen badge and in the page title; WebGPU fails closed instead of silently falling back (#202)
- **projectM Milkdrop** (optional): In-app visualizer — `?aesthetic=projectm|split`; build with `npm run build:projectm`
- **Library management**: Ratings, tags, smart mix, queue, saved (local-first) and shareable playlists
- **Multiple Audio Sources**: Load audio from:
  - Google Cloud Storage buckets
  - FTP servers (via HTTP/HTTPS proxy)
  - Direct HTTP/HTTPS URLs
- **Full Playback Controls**:
  - Load audio from URL
  - Play/Pause
  - Seek to any position
  - Real-time progress tracking
- **Modern UI**: Beautiful gradient interface with responsive design
- **Static Hosting Ready**: Compiled to static files for easy deployment

## Technology Stack

- React 18
- TypeScript
- WebGPU API (primary visualization)
- WebGL2 API (reference fallback, shader-debug friendly)
- Web Audio API
- Webpack 5
- CSS3 with modern gradients

## Installation

Use Node 22, the version CI runs (`.nvmrc`; `nvm use`).

```bash
npm install
```

## Development

Start the development server:

```bash
npm start
```

Optional verbose logging (`[FLAC:*]` tags in the console):

```bash
# .env
REACT_APP_DEBUG=true
```

### Tests

```bash
npm run test:unit       # Vitest unit tests
npm run test:decoder    # libflac decode unit test
npm run test:streaming  # engine + audio pipeline tests in a real browser (Vitest browser mode, tests/browser/)
npm run test:e2e        # Playwright e2e tests (tests/*.spec.ts)
npm test                # all four, in that order
```

If you change the C++ under `src/engine/` (Emscripten build), rebuild the WASM first:

```bash
# One-time: install and activate the PINNED Emscripten (from repo root).
# Never `latest`: the version in scripts/emsdk-version is what CI uses, and the
# build scripts refuse any other emcc (different LLVM → different .wasm bytes).
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk && ./emsdk install "$(cat ../scripts/emsdk-version)" && ./emsdk activate "$(cat ../scripts/emsdk-version)"
source ./emsdk_env.sh
# scripts/emsdk-env.sh tries $EMSDK before ./emsdk: if $EMSDK points at an older
# release the build refuses with "emcc X != pinned Y" — `export EMSDK=$PWD` here.

# Build WASM artifacts into public/
cd ..   # back to repo root
npm run build:wasm              # = build:wasm:dsp
npm run build:wasm:dsp          # src/engine/*.h → public/dsp-chain.* (speaker DSP, engine mixer, sinc converter, FFT, loudness, tempo and key)
npm run build:projectm          # optional projectM host (slow: builds libprojectM)

npm start
```

**WASM policy:** compile flags live in one file, `scripts/wasm-flags.sh` (profiles `standalone-dsp`, `projectm`; see `docs/WASM_TOOLCHAIN.md`), and every build prints the emsdk release it used. Two WASM graphs are committed prebuilt: `public/dsp-chain.*` (`src/engine/` + `src/dsp/`: the speaker DSP chain, the engine's two-deck mixer and its sinc converters, FFT and loudness — one module, one instance per role) and the projectM host (`src/projectm/` → `public/projectm/`). Both are built with the emsdk version in `scripts/emsdk-version`. CI runs `npm run verify:wasm`, which checks each graph's source hash (`public/dsp-source.sha256`, `public/projectm/projectm-source.sha256`; every hash also covers the emsdk pin and `scripts/wasm-flags.sh`). PRs that touch a graph (or the pin) rebuild it with the pinned emsdk and fail if the committed artifacts differ. To bump the pin, see the header of `scripts/emsdk-env.sh`. The projectM host is plain WebGL2 and fetches presets at runtime.

**Production webpack build** does not compile WASM (no emsdk required). It copies prebuilt artifacts from `public/`:

```bash
npm run build                   # webpack only (--env skipWasm=true in CI)
npm run build:all               # build:wasm + webpack
```

The engine's worker, worklet and WASM are **not** in the main JS bundle — they load on the first play.

This will open the app at `http://localhost:3000`

## Production Build

Build for production (uses pre-committed WASM in `public/`; no emsdk needed):

```bash
npm run build
```

Full rebuild including WASM:

```bash
npm run build:all
```

The compiled files will be in the `dist/` directory, ready for static hosting.

## Usage

1. Open the app — the **Engine** output starts tracks quickly from the library (`storage.noahcohn.com` by default)
2. Switch the output in settings if needed (Native streaming uses the browser's `<audio>`; listening rooms always do)
3. Use Play/Pause, seek, queue, EQ panel, gapless and crossfade
4. Toggle visualizer aesthetic: ShaderGUI, projectM Milkdrop, or split view
5. Download tracks for offline playback from the library row actions

For manual URL loading: enter a FLAC/WAV URL, click Load, then play.

### Documentation

| Doc | Contents |
|-----|----------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System diagram, data flows |
| [docs/AUDIO_BACKENDS.md](docs/AUDIO_BACKENDS.md) | When to use each output |
| [docs/API.md](docs/API.md) | REST + projectM embed |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Open-issue backlog and shipped foundation |

### Visualization Backends

ShaderGUI is **fail-closed on WebGPU** by default (fatal visualizer panel; audio still plays). WebGL2 is an **opt-in** compatibility path — not an automatic fallback ladder.

| Backend | When used | Debug |
|---------|-----------|-------|
| `webgpu` | Default | Alt+D; `window.webgpuProbe`; `?gpu=low` for low-power adapter |
| `webgl2` | Opt-in: `?webgl2=1` (or `?visualizer=webgl2`) or Settings → Compatibility visualizer. Shows a “WebGL2 compatibility renderer — not WebGPU” badge | Alt+D; same `WAVEFORM_LAYOUT` as WGSL |
| `canvas2d` | Debug only (`window.DEBUG_VISUALIZER='canvas2d'`) | Basic bars + waveform |

**Force WebGL2:**

```
?webgl2=1
?visualizer=webgl2
?renderer=webgl2          # alias (sibling-project compat)
```

Failed WebGPU without that opt-in does **not** start WebGL2 (keeps Chrome vs Edge adapter bugs visible).

**From devtools:**

```js
window.DEBUG_VISUALIZER = 'webgl2';
window.currentVisualizer.setDebugMode('uv');
window.currentVisualizer.readPixels();
```

### Storage & Library Management

- Use **⬆️ Add Music** in the player UI to open the storage admin in a new tab: `https://storage.noahcohn.com/admin`
- Use **🔄 Rescan Library** in the player UI after uploads to trigger `POST /api/admin/sync-music?type=music` and refresh `songs.json` indexing.
- The player now prefers `storage.1ink.us` for streaming for tracks served from `storage.noahcohn.com`, and safely falls back to the original URL if the fast mirror is unavailable.
- In HTML mode, use the **Storage Source** selector to browse all tracks or only fast-mirror tracks from `storage.1ink.us`.
- For reliable cataloging, upload through the storage admin workflow (not direct mirror/FTP writes), then run a rescan if tracks do not appear immediately.
- Cloud playlist workflows are backed by `https://github.com/ford442/contabo_storage_manager` (linked from the Playlists tab).

### Supported URL Formats

**Google Cloud Storage:**
```
https://storage.googleapis.com/your-bucket-name/path/to/file.flac
```

**Direct URLs:**
```
https://example.com/audio/sample.flac
https://example.com/audio/sample.wav
```

**FTP (via HTTP proxy):**
```
https://your-ftp-proxy.com/path/to/file.flac
```

## Browser Requirements

- Modern browser with WebGPU support (Chrome 113+, Edge 113+) for full GPU visuals
- WebGL2 for reference fallback visualization (most modern browsers)
- Web Audio API support (all modern browsers)
- CORS-enabled audio sources

If WebGPU is not available, the visualizer shows an error panel and audio keeps playing; WebGL2 is opt-in (`?webgl2=1`).

## Deployment

The application is designed for static hosting. After building, upload the contents of the `dist/` directory to any static web host:

- Apache/Nginx web servers
- GitHub Pages
- Netlify
- Vercel
- AWS S3 + CloudFront
- Any shared hosting with static file support

### CORS Configuration

Ensure your audio sources have proper CORS headers configured:

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET
```

### AudioWorklet / Cross-Origin Isolation

AudioWorklet and workers require a secure context. Cross-origin isolation enables SharedArrayBuffer rings for the engine and the post-DSP analysis tap; without it the engine falls back to MessagePort chunks. To enable it during development and in production, the server must send these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

- Development: the dev server (`webpack-dev-server`) adds these headers automatically when running `npm start`.
- Production: configure your hosting provider to emit the headers above. For example:
  - Netlify: use `_headers` file or Netlify headers config
  - Vercel: configure headers in `vercel.json` or platform settings
  - S3/CloudFront: configure CloudFront response headers or Lambda@Edge

Without these headers `SharedArrayBuffer` is unavailable; the engine still plays, moving its rings as transferred chunks over a `MessagePort` instead of shared memory, and the post-DSP analysis tap (projectM PCM, live spectrum) falls back to the `AnalyserNode`.

## Project-M Visualizer Integration

The player includes an **in-app projectM host** (Milkdrop mode) plus external embed/popup feeding. Toggle aesthetics in the UI or via `?aesthetic=projectm|split|shadergui`. Build WASM with `npm run build:projectm` — see [docs/API.md](docs/API.md#projectm-visualizer-integration).

The player can also feed raw PCM audio data to an external [projectM](https://github.com/projectM-visualizer/projectm) visualizer in a popup window or iframe on the same page.

### How it works

Whichever output plays, the `dsp-chain` worklet writes post-DSP PCM into the analysis ring (a `SharedArrayBuffer`). `createProjectMPCMFeed` (`src/utils/projectMBridge.ts`) reads what is new once per animation frame (at most 2048 frames, interleaved, with the channel count and sample rate) and forwards it to an in-app projectM host, or else to the visualizer via:

1. `window.opener.postMessage` / `window.parent.postMessage` – cross-origin safe; works for popups opened with `window.open` and for `<iframe>` embeds.
2. `BroadcastChannel('projectm-audio')` – same-origin fallback for multi-tab or worker usage.

Without cross-origin isolation (no analysis ring), the AnalyserNode time-domain data is sent instead (~60 fps, mono).

### Receiving PCM in projectM

On the visualizer side listen for `message` events and pass the PCM data to projectM's audio input:

```js
// Popup / iframe approach
window.addEventListener('message', (e) => {
  if (e.data?.type === 'pcm') {
    // e.data.buffer  – Float32Array of interleaved samples
    // e.data.channels – number of channels (1 or 2)
    projectM.addPCMfloat(e.data.buffer, e.data.channels);
  }
});

// BroadcastChannel approach (same origin only)
const bc = new BroadcastChannel('projectm-audio');
bc.onmessage = (e) => {
  if (e.data?.type === 'pcm') {
    projectM.addPCMfloat(e.data.buffer, e.data.channels);
  }
};
```

### Opening as a popup

```js
const player = window.open('https://<your-flac-player-url>', 'flac_player');
// Now listen for 'message' events as shown above.
```

### Embedding as an iframe

```html
<iframe src="https://<your-flac-player-url>" id="flac_player"></iframe>
<script>
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'pcm') {
      projectM.addPCMfloat(e.data.buffer, e.data.channels);
    }
  });
</script>
```

> **Note:** Cross-origin isolation (`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`) is required for the post-DSP analysis ring that feeds this PCM.  See the [AudioWorklet / Cross-Origin Isolation](#audioworklet--cross-origin-isolation) section above.



MIT

## Author

ford442
