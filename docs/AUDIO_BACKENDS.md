# Audio Backends Guide

Choose the output mode in the player footer `<select>` (session-only in the player store, `src/player/playerStore.ts`; not persisted). Switching resumes the loaded track on the new backend. Default: **`streaming`**.

Factory entry point: `src/audio/createAudioBackend.ts`.

## Quick decision tree

```
Need instant playback of remote FLAC files (any size)?
  └─ YES → streaming (default)

Need projectM PCM tap at audio-clock rate (~86 blocks/s)?
  └─ YES → worklet

Need full in-memory buffer + simplest Web Audio graph?
  └─ YES → web-audio

Experimenting with C++ WASM playback?
  └─ YES → sdl (WASM engine; legacy mode name)
```

## Gapless / crossfade matrix

Queue transition mode is configured in **Settings → Queue transitions** (`flac_player_gapless_mode`, `flac_player_crossfade_ms`).

| Mode | Streaming (native `<audio>`) | Streaming (hi-fi worklet path) | Web Audio | Worklet | WASM engine |
|------|-------------------------------|-------------------------------|-----------|---------|--------|
| **Gapless** | ✓ Header-parsed duration, dual `<audio>` handoff | ✓ Decode-ahead splice into the worklet ring (same rate/channels) | ✓ Scheduled `BufferSourceNode` | ✓ Worklet buffer queue (buffered) / ring splice (hi-fi) | ✓ Hi-fi stream: splice into the play ring (same rate/channels) · buffered: — |
| **Crossfade** | ✓ Dual `<audio>` + gain ramps | Gapless handoff (no overlap) | Gapless handoff when overlap minimal | Gapless handoff | Gapless handoff on hi-fi stream (no overlap) |
| **Off** | — | — | — | — | — |

**Notes**

- **Sample-accurate duration:** FLAC `STREAMINFO` / WAV `fmt`+`data` come from the shared media probe's single ranged head read (first 128 KiB, see [One probe per file](#one-probe-per-file)); `src/utils/audioHeader.ts` only parses the bytes.
- **Pre-buffering:** The player calls `preloadNext()` ~8 s before track end (or immediately when the queue changes). The queue panel shows **pre-buffering next** while decode/fetch is in progress.
- **Internal transitions:** When a backend has already started the next track, `onEnded` receives `{ alreadyPlayingNext: true }` so the UI advances the queue index without reloading audio.
- **Hi-fi paths (worklet ring / WASM-engine play ring):** see [Hi-fi stream seek and gapless](#hi-fi-stream-seek-and-gapless). **Crossfade overlap stays native-streaming + web-audio only**: the hi-fi rings hold one timeline, so crossfade mode is treated as gapless there. Buffered WASM-engine tracks load individually.
- **Sample-rate policy (#259 A8, was #194):** `AudioContextManager` opens **one** shared graph at the **output device's rate** and keeps it for the page's lifetime; tracks at other rates are converted into it (see [One context at the device rate](#decision-record-one-context-at-the-device-rate)). Only a latency-hint or render-quantum change rebuilds the graph (ReplayGain, master volume, EQ, analyser, `externalPlaybackActive` restored), with a brief gap. `?ctxrate=native` (or `setPolicy({ recreateOnSampleRateMismatch: true })`) restores the old open-at-file-rate behavior for A/B. Latency hint is Settings → **Output latency** (`flac_player_latency_mode`, default `playback`).
  - **streaming (native `<audio>`):** media-element clock; the browser's media pipeline converts to the context rate.
  - **web-audio:** a file-rate decode goes through the SpeexDSP resampler into an `AudioBuffer` at the context rate (Chromium's `AudioBufferSourceNode` would otherwise resample by linear interpolation). `decodeAudioData` results are already at the context rate.
  - **worklet:** PCM is consumed 1:1 with the context callback rate at 1× (see [Worklet transport and playback rate](#worklet-transport-and-playback-rate) for other speeds). The processor is given the file (or context) rate via `processorOptions`; when the file rate differs from the context's, the SpeexDSP WASM resampler (`resampler.ts`, stateful across stream chunks) converts PCM, with linear interpolation as the load-failure fallback — see [Sample-rate conversion](#sample-rate-conversion). No resampler is created when the context already runs at the file rate. Seek uses the processor's own `this.sampleRate`.
  - **sdl:** PCM is resampled to the shared `AudioContext` rate, then the C++ engine feeds the `sdl-engine` AudioWorklet from its play ring (`play_ring.h`). Speaker DSP and analysis use the shared graph. `_set_audio_data` / `_set_stream_format` return `1` on success; TypeScript rejects the load on `!== 1`. WASM heap is capped at 512 MiB (`MAXIMUM_MEMORY`).
- **ReplayGain / loudness matching:** Settings → **Loudness (ReplayGain)** (`flac_player_replaygain_mode` = `off` / `track` / `album` / `auto`, `flac_player_replaygain_limiter`, `flac_player_replaygain_preamp`, `flac_player_replaygain_untagged_preamp`). `src/utils/replayGain.ts` `resolveReplayGain()` picks the gain: **track** = the track gain (album gain if the track has none); **album** = the track's *own* album gain, then its track gain; **auto** = album gain while a queue neighbour shares the track's album (same album gain and album peak tags), track gain otherwise. The tag gain is clamped to ±12 dB, the **pre-amp** (±12 dB) is added for tagged tracks, and untagged tracks get the **untagged** pre-amp instead. The peak always comes from the same tag as the gain, and **peak protection** (gain × peak ≤ 0 dBFS) applies whether or not the limiter is on. The result is one linear gain, the first stage of every backend's `dsp_chain.h` — see [Speaker-path DSP](#speaker-path-dsp-eq--replaygain). The gain comes from the catalog row when it has one; otherwise the tags are read out of the shared probe's head bytes (no extra request) and **only when ReplayGain is on**. A load never waits for them: the track starts at unity gain and the gain is applied when the tags arrive (`PlaybackEngine.enrichReplayGainLater`). Crossfade overlap may briefly mismatch levels when adjacent tracks have very different tags ([#184](https://github.com/ford442/flac_player/issues/184)).

## Backend reference

### 1. Streaming (`streaming`) — **default**

**File:** `src/audio/backends/StreamingAudioPlayer.ts`

**How it works:** Selects one of two paths per URL:

1. **Native** — `HTMLAudioElement` + HTTP range (WAV/MP3/… and every format in a listening room)
2. **Hi-fi stream** — **every FLAC, whatever its size**: one streaming GET → WASM decoder → worklet ring buffer. Playback starts while the file is still downloading; nothing waits for the whole body. The same download is teed into the offline cache (`createTrackCacheWriter`) when it runs from byte 0 to the end and the file is under the cache cap (`STREAMING_THRESHOLD_BYTES`, 32 MiB), so there is no second request for the bytes. A cached file streams from the Cache API instead.

There is no buffered (whole-file decode) path for remote tracks any more; `buffered` only remains for a local non-FLAC file (#284), which the worklet decodes whole. A seek re-requests the body from the target frame (`Range: bytes=N-`); a connection that drops mid-play (an idle `send_timeout` while paused, a flaky network) is resumed from the next unread byte.

**Use when:**
- Playing from `storage.noahcohn.com` or any CORS-enabled CDN with `Accept-Ranges`
- You want **gapless or crossfade** between queue tracks on the native path
- Memory should stay low on long FLAC files

**Avoid when:**
- Loading from a URL that blocks range requests or CORS
- You need the worklet PCM tap for projectM (use `worklet` instead)
- You need offline ArrayBuffer-only sources without a URL

**Gapless API:** `setGaplessSettings()`, `preloadNext({ url, duration?, size?, signal? })`, `clearPreload()`.

**Cancellation:** `loadFromURL`, `loadFromURLStreaming`, `loadFromArrayBuffer`, `loadFromBlob` and `preloadNext` take an `AbortSignal`. The engine passes its load token's signal, and `stop()` / the next `load()` aborts it: the old request is hung up (response body cancelled, probe waiter released, `<audio>` element released) and the superseded call rejects with an `AbortError` at once. Backend loads are still serialized, but because the superseded one ends promptly the next track does not queue behind a slow download.

**Listening rooms:** `setNativeOnly(true)` skips path selection and loads every URL (FLAC included) on the native path; `getSyncClock()` exposes that element's `currentTime` / paused / seeking / rate (null on the hi-fi and buffered paths). Rooms are streaming-only for now — see [LISTENING_ROOMS.md](./LISTENING_ROOMS.md).

**Requirements:** the audio host must send `Access-Control-Allow-Origin` and answer `Range` requests with `206`. It **should** also send `Access-Control-Expose-Headers: Content-Range, Accept-Ranges` (a change on the host, outside this repo): without it a cross-origin page cannot read either header. The player copes — a `206` status is readable and proves Range support, and the size comes from the catalog row (`size`), else from a `HEAD`'s `Content-Length` — but with the headers exposed it needs no `HEAD` and no catalog size.

#### One probe per file

`src/audio/mediaProbe.ts` — `probeMedia({ url, size? }, signal)` — is the only thing that asks a host about a file before it plays. One `GET Range: bytes=0-131071` yields the size, whether ranges work, the container, sample rate, channels, bit depth, duration, the FLAC `STREAMINFO`/`SEEKTABLE` and the head bytes themselves. Everything that needs to know the file reads this one probe: the engine, `ensureContextForUrl` (context policy), the hi-fi session (header, seek table), ReplayGain, the metadata overlay (`probeTrackMetadata` parses tags from the same bytes) and gapless preload.

- Memoized per URL (the `storage.1ink.us` mirror and the primary host share one entry), bounded and expiring; callers that arrive together share the in-flight request; a failure is not remembered.
- A caller that aborts only ends its own wait. The request is cancelled when the last waiter leaves.
- The catalog row's `size` (`CatalogSongSchema.size`) answers the size question without a request. Only a host that hides `Content-Range`, with no catalog size, costs one extra `HEAD`.

A track start therefore costs **at most one probe request plus the media request** (`tests/streamingNetwork.spec.ts`).

#### What the buffered path gave, and what replaces it

In streaming mode every FLAC under `STREAMING_THRESHOLD_BYTES` (32 MiB — in practice most tracks) used to be fetched and decoded whole before the first sample. Auditing what that gave:

| Buffered path | Streaming mode now |
|---|---|
| Whole file in memory: instant seek anywhere | Seek re-requests from the target frame (seek table or estimate): one ranged request, exact first sample |
| Offline cache fill (`getOrFetchTrack`) | Same, from the streaming download's tee (one request instead of two) |
| Duration from the decode | Exact from `STREAMINFO` in the probe |
| **Gapless into a successor with a different sample rate or channel count** (the worklet buffer queue resampled it) | **Not preserved on the hi-fi path**: a successor is spliced only with the same channels and rate; otherwise the queue reloads it (a short gap while the next stream opens, the shared graph is not rebuilt, #259). Same-format queues — an album — stay gapless |
| **Decoded PCM for the scrubber waveform** (`getDecodedPcm`) | **`null` while streaming**; the waveform shows no decoded shape for any streamed track. The library-analysis work is meant to supply the waveform from stored analysis instead |

The last two rows are real behaviour changes for most tracks in the default mode, not edge cases: they are the price of starting playback before the download ends, and are **not worked around here**. Both are follow-ups: a decode-ahead splice that converts rate/channels for a differing successor, and waveform data from library analysis (stored per track) instead of from the playing decode.

---

### 2. Web Audio buffered (`web-audio`)

**File:** `src/audio/backends/WebAudioPlayer.ts`

**How it works:** `fetch(url)` → decode to `AudioBuffer` → `BufferSourceNode` playback. Gapless mode schedules the next `BufferSourceNode` at the exact end time of the current buffer.

**Use when:**
- Debugging decode issues
- Small files or local blobs
- You want the simplest Web Audio graph with full `AnalyserNode` fidelity

**Avoid when:**
- Files are large (full file held in RAM)
- You need streaming start time

**Gapless:** Pre-decodes the next queue track; target handoff gap &lt; 50 ms on local FLACs when the next track is pre-buffered before the current track ends.

---

### 3. AudioWorklet (`worklet`)

**Files:** `src/audio/backends/worklet/` — `WorkletAudioPlayer.ts` (graph + orchestration), `hifiStreamFeeder.ts` (hi-fi ring writer + backpressure), `pcmTapReader.ts` (projectM tap). Processor: `src/audio/worklets/flacProcessor.ts`, bundled as its own worklet entry; it imports `flacProcessorMessages.ts` (protocol) and `playRingSAB.ts` (ring layout) like the main thread does.

**How it works:** Decodes via `flacDecoder` / worker, feeds the `flac-processor` AudioWorklet. Buffered tracks are handed over whole; hi-fi streams go through a ring — shared memory under COOP/COEP, `chunk` messages otherwise (see [Worklet transport and playback rate](#worklet-transport-and-playback-rate)). Pause on the hi-fi path is a `pause` / `resume` port message — the shared `AudioContext` is never suspended — and the decoder is held while paused or while the ring is above 75 % full.

**AudioWorklet is required.** There is no ScriptProcessor fallback: without `AudioWorklet` (insecure context, very old browser) every load rejects with an error the player shows, and `getCapabilities()` reports `playbackRate: false` / `gapless: false`.

**Use when:**
- **projectM integration** — `setPCMCallback()` provides audio-clock-synchronized PCM
- EQ / ReplayGain (the `dsp-chain` WASM worklet) + analyser on the shared `AudioContextManager` graph
- **Gapless queue playback** on buffered (fully decoded) tracks
- Playback rate on the hi-fi decode path (varispeed in the processor)

**Avoid when:**
- The browser has no AudioWorklet — use `streaming` or `web-audio`
- You only need URL streaming with zero decode — prefer `streaming`

**Gapless:** Buffered: posts `queueBuffer` to the worklet processor; at the sample boundary the processor emits `segmentEnded` and continues into the next buffer without stopping the audio graph. Hi-fi stream: the next track is decoded into the same ring after a `markSegment` message — see [Hi-fi stream seek and gapless](#hi-fi-stream-seek-and-gapless).

**COOP/COEP:** Needed for the shared-memory transport (without it hi-fi PCM falls back to `chunk` messages). Dev server sets headers automatically.

---

### 4. WASM engine (`sdl`)

**Files:** `src/audio/backends/Sdl3AudioPlayer.ts`, `src/sdl/audio_engine.cpp`, `src/sdl/engine_state.h`, `src/sdl/play_ring.h`, `src/audio/worklets/sdlEngineProcessor.js`, `public/sdl-audio.*`

**How it works:**

- **Small files (buffered):** full fetch → decode → `_create_audio_buffer` / `_set_audio_data`.
- **Large files or `forceStream`:** `HifiStreamSession` (`hifiStreamPipeline.ts`) → `_set_stream_format` → `_push_pcm` into the C++ **play ring** (`PLAY_RING_CAPACITY` = 384000 floats). JS pauses decode when fill &gt; 75% (`get_play_ring_fill`). The `sdl-engine` AudioWorklet reads PCM from shared WASM memory and feeds it into the shared audio graph; the `dsp-chain` worklet handles speaker DSP and the analysis tap.

**Stream-mode seek:** `seek(t)` calls `_seek_stream(t)`, which clears the play ring and sets the clock to `t`; the session then restarts the decoder at the frame containing `t` (HTTP Range). An epoch handoff keeps the AudioWorklet and main thread in sync, and a push loop parked on a full ring exits on its next check. See [Hi-fi stream seek and gapless](#hi-fi-stream-seek-and-gapless).

**Playback rate:** `_set_playback_rate(r)` is clamped to 0.25–4; the AudioWorklet interpolates source frames at that ratio, so pitch follows speed. The engine clock remains in media seconds.

**Audio graph:** PCM is played by the shared AudioWorklet and flows through the shared `AudioContextManager` graph. Output-device and latency settings apply to this mode too.

The engine uses a bounded play ring for streaming and rejects buffered allocations above 384 MiB of f32 PCM. Allocation or engine setup failures are returned to JavaScript instead of aborting or hanging.

**Gapless:** Hi-fi stream only — the successor is pushed into the play ring behind the current track; a rate/channel change is not spliced (`ensureForTrack` reload). Buffered tracks load individually.

**Requirements:** AudioWorklet and cross-origin isolation are required. If either is unavailable, the mode is disabled or loads reject before fetching audio. There is no SDL audio device and no ScriptProcessor fallback; the internal `sdl` mode name is retained for compatibility.

**Build:** `npm run build:wasm` / `npm run build:wasm:sdl3` or `bash src/sdl/build.sh`. The legacy build target name `sdl3` remains; the playback module itself links no SDL. Release uses `-O3 -DNDEBUG -msimd128`, `INITIAL_MEMORY=64 MiB`, and `MAXIMUM_MEMORY=512 MiB`. `npm run build:projectm` builds the separate WebGL2 projectM host.

---

## Shared features (all backends)

| Feature | Streaming | Web Audio | Worklet | WASM engine |
|---------|-----------|-----------|---------|--------|
| EQ (5-band) | ✓ | ✓ | ✓ | ✓ |
| Analyser → visualizer | ✓ | ✓ | ✓ | ✓ (shared graph) |
| projectM PCM tap | Analyser fallback | Analyser fallback | ✓ native | Analyser fallback |
| Gapless queue | ✓ (native + worklet paths) | ✓ | ✓ | ✓ hi-fi stream / — buffered |
| Crossfade | ✓ (native path) | ✓ | — | — |
| Offline cache (`trackCache`) | URL fetch | ArrayBuffer | ArrayBuffer | ArrayBuffer |
| Playback rate | ✓ (native + worklet paths) | ✓ | ✓ (varispeed in the processor) | ✓ (AudioWorklet) |
| Seek | ✓ (native, buffered, hi-fi) | ✓ | ✓ buffered + hi-fi | ✓ buffered + hi-fi (`_seek_stream`) |

The UI reads these from `AudioBackend.getCapabilities()` (`AudioBackendCapabilities`) and disables controls the live backend cannot honor.

## Hi-fi stream seek and gapless

Applies to the hi-fi paths — `worklet` (and `streaming`'s hi-fi path, which delegates to it) and `sdl` — where a WASM FLAC decoder fills a bounded ring. Default native `<audio>` streaming seeks and crossfades on its own.

```
storage.noahcohn.com ──Range GET──► StreamingDecoder (flac worker) ──► worklet ring / SDL play ring
                                          ▲
seek(t)     = reset ring (seekStream msg / _seek_stream) + restart decoder at the frame holding t
gapless     = after the last PCM of A, decode B into the same ring (markSegment / JS splice list)
```

**Seek** (`flacSeek.ts`, `hifiStreamPipeline.ts`):

1. `openHifiTrack` calls `probeMedia` (memoized, see [One probe per file](#one-probe-per-file)): `STREAMINFO` + `SEEKTABLE` come from its head bytes, and `STREAMINFO` also gives the exact duration. No separate HEAD, `bytes=0-0` or header request is made.
2. `locateFrame` picks a byte offset: the last seek point ≤ target, else a constant-bitrate estimate that backs off until the frame found starts at or before the target. A frame is accepted only if the sync code, reserved bits, CRC‑8 and the channel/rate/depth fields match `STREAMINFO`; its coded number gives the frame's first sample.
3. The decoder is fed a synthetic `fLaC` + `STREAMINFO` prefix, then bytes from that frame; the leading `target − frameStart` frames are dropped. The first sample played is the target sample.
4. No Range support (or unreadable header): skip-decode from byte 0 (correct, slower).

Each restart takes a pre-warmed decoder worker, so a seek does not pay worker/WASM startup. The shared `AudioContext` is never suspended.

- **Worklet:** `seekStream { position, epoch, readFrom }` drops the ring up to `readFrom` — the writer's position at the moment of the seek, so PCM the restarted decoder writes before the message lands survives — and restarts the clock at `position`. `position`, `segmentEnded` and `ended` messages carry the epoch, so late messages from before the seek are ignored by the UI and by `HifiStreamFeeder` backpressure. Positions are posted every ~100 ms of media time.
- **WASM engine:** `_seek_stream(t)` (see above). JS tracks samples pushed on the C++ engine clock so splice points line up with `get_current_time`.

**Gapless** (`HifiStreamSession`): `preloadNext()` on a hi-fi stream queues the successor and probes its header right away. When the current decode ends, a successor with the **same channels and sample rate** is decoded straight into the same ring; otherwise the stream ends normally and the queue reloads through `ensureForTrack`. When playback crosses the splice, the backend fires `onEnded({ alreadyPlayingNext: true })` and restarts its clock at 0 with the successor's `STREAMINFO` duration. Only one decoder runs at a time and nothing holds a whole decoded track; memory is bounded by the ring (worklet 30 s, SDL `PLAY_RING_CAPACITY`). A successor shorter than the ring may end before the app queues the one after it — that transition then reloads normally.

| Bound | Target | Measured (`tests/browser/hifiSeek.test.ts`, headless Chromium) |
|-------|--------|------------------------------------------------------------------|
| First sample after seek | = target sample | exact, worklet (index-coded fixture) |
| UI clock vs audible output after settle | ± 100 ms | within bound, worklet + WASM engine, seeks to 30 s / 39.5 s / 0 / 12.345 s |
| Gapless handoff gap (same rate/channels) | ≤ 20 ms (≤ one render quantum of extra silence) | 0 samples, worklet + WASM engine |
| Seek while the push loop is parked on a full ring | no deadlock | WASM engine: pause → fill > 70 % → seek × 2 → play · worklet (`hifiWorkletRing.test.ts`, both transports): fill > 65 % → pause → seek × 2 → play, fill reads 0 right after the seek |

With a resampler active (worklet at a non-native context rate) the splice marker lands within the filter latency (< 3 ms) of the true boundary; the audio itself stays continuous because the resampler keeps its state across the join.

Fixtures come from `scripts/make-seek-fixtures.mjs`: every frame encodes its own sample index, so positions and gaps are asserted exactly. Unit coverage: `tests/flacSeek.test.ts` (both estimate and `SEEKTABLE` paths, real WASM decode).

## Worklet transport and playback rate

Mirrors the SDL play ring (`src/sdl/play_ring.h`) in TypeScript: `src/audio/worklets/playRingSAB.ts` is an SPSC float ring with an Int32 header `[writePos, readPos, capacity, ended]` followed by interleaved PCM. Positions wrap at a multiple of `capacity` (< 2³¹), so `pos % capacity` stays continuous. The main thread owns `writePos`/`ended`; the processor owns `readPos`.

```
Shared transport (crossOriginIsolated):
decode worker ─► HifiStreamFeeder.push ─► SharedArrayBuffer play ring ─► flac-processor process()
                                                                           ├─► outputs (varispeed at rate ≠ 1)
                                          SharedArrayBuffer tap ring ◄─────┘ (512-frame `pcmTap` notify)
                                                  └─► PcmTapReader ─► setPCMCallback (projectM)
Chunk fallback (no SAB):
decode worker ─► `chunk` postMessage ─► processor-local ring (same layout) ─► …
                                        `projectm-pcm` transferred blocks ─► setPCMCallback
```

- **Shared (COOP/COEP):** hi-fi PCM and the projectM tap never travel in `postMessage` — the port carries control only (`startStreaming` hands over the ring's `SharedArrayBuffer`; `markSegment { at }` and `seekStream { readFrom }` name ring positions; end-of-stream is the header's `ended` flag). The main thread cannot `Atomics.wait`, so the feeder re-checks the ring counters on each ~100 ms `position` message; the 30 s ring is far deeper than that tick.
- **Chunk fallback** (`SharedArrayBuffer` unavailable, or `new WorkletAudioPlayer(manager, { sharedRing: false })`): the processor builds the same ring in its own memory and fills it from `chunk` messages; the tap posts transferred 512-frame blocks. Seek, gapless splice and playback rate behave the same.
- **Processor build:** `flacProcessor.ts` is loaded with `context.audioWorklet.addModule(new URL('…/flacProcessor.ts', import.meta.url))`. Webpack turns that call into a bundled worklet entry (`module.parser.javascript.worker` in `webpack.config.js`; `output.publicPath: '/'` because a worklet cannot auto-detect it); Vite serves the module directly in tests. No blob URLs.

**Playback rate** (`setPlaybackRate`, clamped 0.25–4 like `useAudioSettings.ts` and the WASM engine): the processor consumes its source at `rate ×` the callback rate through a 4-point Hermite interpolator — varispeed, so pitch follows tempo. At 1× the interpolator is bypassed and output is bit-exact; returning to 1× snaps to the next whole frame. Applies to hi-fi streams and buffered tracks. `position` stays in **media seconds** at any rate (it counts source frames, minus the few carried in the interpolator), and position messages tick every 100 ms of media time. Rate changes are independent of the feeder: while paused nothing is consumed and the decoder stays parked. SpeexDSP remains the fixed-ratio *sample-rate* converter (below); it is not used for tempo. The processor stays varispeed; keeping the pitch is the `dsp-chain` worklet's job ([Pitch hold](#pitch-hold-speed-vs-varispeed-283)).

| Bound | Target | Measured (`tests/browser/hifiWorkletRing.test.ts`, headless Chromium) |
|-------|--------|------------------------------------------------------------------|
| Hi-fi PCM in `postMessage` (shared transport) | none | none — no `chunk`, no sample payloads, tap via `pcmTap` only |
| Audible tempo at 1.5× / 0.5× / 1× | = rate | tap source-index slope within 0.005; UI clock advances rate × ± 0.12 s/s |
| UI clock vs audible output at any rate | ± 100 ms | within bound (median of 9 samples) |
| Seek / gapless / tap on the chunk fallback | as shared | exact first sample, 0-sample splice, 512-frame blocks |

## Sample-rate conversion

Used whenever a file's rate differs from the context's (the device rate, see the decision record below) on buffered and streaming paths, including the `sdl` WASM engine.

| Converter | Source | When |
|-----------|--------|------|
| **SpeexDSP resampler**, quality 10 | `public/speex-resampler.{js,wasm}` (~26 KiB wasm, `-msimd128`, 16 MiB heap cap) — SpeexDSP 1.2.1 `resample.c`, BSD-3-Clause, pinned tarball SHA-256; ABI `src/resampler/speex_resampler_wasm.c` | Default |
| Linear interpolation | `linearResampler.ts` | The WASM module fails to load |

SpeexDSP rather than soxr: soxr is LGPL, needs its CMake build and FFT code, and would add a much larger module next to `sdl-audio.wasm`; SpeexDSP's float path is one file and already far past 16/24-bit noise floors for this use.

THD+N of a 0.5 FS sine (least-squares fit of the ideal output, residual = noise + distortion; `tests/resampler.test.ts`):

| Tone | Conversion | SpeexDSP q10 | Linear |
|------|-----------|--------------|--------|
| 1 kHz | 44.1 → 48 kHz | 137 dB | 50 dB |
| 10 kHz | 44.1 → 48 kHz | 136 dB | 20 dB |
| 1 kHz | 96 → 48 kHz | 152 dB | 35 dB |
| 15 kHz | 96 → 48 kHz | 149 dB | 11 dB |

The stream resampler is stateful (chunked output equals one-shot output), is reset on seek, and flushes its filter tail at end of stream so output length is exactly `round(in × to / from)`.

Build: `npm run build:wasm:resampler` (downloads + verifies the SpeexDSP tarball into `.build/`, writes `public/resampler-source.sha256`); `npm run verify:wasm` checks the SDL, resampler, DSP chain and projectM hashes. The module is capped at 16 MiB (`MAXIMUM_MEMORY`): `resampler.ts` stages at most ~1 MiB of in+out per `rs_process` slice, so the one-shot whole-file path never copies the file into the heap. `rs_create` returns 0 for > 8 channels or out-of-range rates, which selects the linear fallback. Release uses `-msimd128` (bit-identical to scalar, 1.25–1.85× faster at q10); `--debug` is scalar `-O0 -g`. Pitch-preserving tempo is not the resampler's job: it is the `dsp-chain` pitch-hold stage (Signalsmith Stretch, MIT; Rubber Band is GPL and stays out).

## Speaker-path DSP (EQ / ReplayGain)

Every backend feeds the shared `AudioContextManager` graph. The `dsp-chain` AudioWorklet runs the same C++ DSP implementation (`src/sdl/dsp_chain.h`, compiled to `public/dsp-chain.wasm`) for all backends; a `GainNode`, `EQChain.ts` and `LimiterNode.ts` provide the Web Audio fallback, in the same order.

| Backend | Where DSP runs | Speaker path |
|---------|----------------|--------------|
| streaming / web-audio / worklet / `sdl` | `dsp-chain` AudioWorklet (`dspChainProcessor.js` + `public/dsp-chain.wasm`) on the shared graph | `input → dsp-chain (ReplayGain + pre-amp → pitch hold → EQ → true-peak limiter → volume) → analyser → speakerGain → destination` |
| all backends — **fallback** | Web Audio nodes, when the WASM module or AudioWorklet is unavailable, or `?dsp=webaudio` | `input → ReplayGain Gain → EQChain → LimiterNode → master Gain → analyser → speakerGain → destination` |

**Why this order.** The limiter is after the EQ so an EQ boost cannot push the output past the ceiling (with the limiter first, a +12 dB low shelf under a 50 Hz sine at 0.89 came out at +11 dBFS and hard-clipped at the destination; now it stays at −1 dBTP). Volume is last so the fader lowers the level instead of only reducing gain reduction.

Settings → **Output latency** shows the live DSP engine (`Worklet WASM` or `Web Audio nodes`).

- **One band layout:** `DEFAULT_EQ_BANDS` (type / frequency / Q) is the single JS source of truth. `DspChainNode` sends these values to the worklet's `set_eq_band` export. Coefficients follow the Web Audio `BiquadFilterNode` formulas (shelves use S = 1 and ignore Q), recomputed at the context rate. `set_replaygain(linear, limiter)` takes ReplayGain with the pre-amp as one linear gain plus the limiter switch. Volume is the fader only and sits after the limiter.
- **True-peak limiter (`src/sdl/dsp_limiter.h`):** ceiling **−1 dBTP**; channel-linked with one detector value and one gain per **frame** (all channels of a frame get the same gain, and the time constants do not depend on the channel count); **5 ms look-ahead** (`DSP_LIMITER_LOOKAHEAD_S`, valid 1.5–5 ms) with a sliding-window minimum of the required gain, so the gain falls before a peak reaches the output; attack τ **1 ms** (five per look-ahead; a per-frame clamp takes the last e⁻⁵), release τ **100 ms**, starting once the peak has left the window. Inter-sample peaks come from **4× polyphase oversampling** (32-tap Kaiser sinc per phase) with each local maximum refined by a parabola through its 4× neighbours (a 4× grid alone reads a tone near Nyquist up to 0.7 dB low). It aims 0.05 dB under the ceiling for meter ripple. Fixed storage (~0.17 MiB of static data: delay line, window, deque) inside the 6 MiB module, no allocation. Latency while on: look-ahead + 16 frames of detector lag + 1 = **257 frames at 48 kHz** (`limiter_latency_frames`, reported in the worklet's `ready` message next to `stretchLatencyFrames`; `AudioContextManager.getLimiterLatency()` / `getDspLatency()`, Settings → Limiter look-ahead). Off, the limiter is a bit-exact bypass with no delay (the input still goes into its delay line so switching on has history); on/off crossfades over 128 frames.
- **No zipper:** ReplayGain and volume changes ramp linearly over one render quantum (128 frames, one step per frame, the same on every channel); a new EQ coefficient set runs in parallel with the old one and crossfades over the same span. A reset (seek, new stream) snaps to the targets.
- The `sdl` mode's `sdl-engine` AudioWorklet feeds PCM into this shared DSP path; it does not open a separate device or apply DSP a second time.

### DSP worklet (`dsp-chain`)

- **Module:** `scripts/build-dsp-wasm.sh` (`npm run build:wasm:dsp`) compiles `src/dsp/dsp_wasm_entry.cpp` (thin C exports: `scratch_ptr`, `scratch_floats`, `set_eq_band`, `set_replaygain`, `request_reset`, `process`, `set_playback_rate`, `configure_stretch`, `stretch_engaged`, `limiter_latency_frames`, plus `fft_spectrum` / `fft_out_ptr` / `fft_lines_ptr` over `dsp_fft.h` and `loudness_reset` / `loudness_push` / `loudness_momentary` / `loudness_short_term` over `dsp_loudness.h`) over the headers-only `dsp_chain.h` — no SDL, no pthread — with the SDL release flags (`-O3 -DNDEBUG -msimd128`, no fast-math, so the float ops are the same as SDL's). It also compiles the pinned, MIT, header-only Signalsmith Stretch 1.4.0 + Linear 0.6.4 (`scripts/dsp-third-party.sh` fetches them by SHA-256 into `.build/dsp-third-party/`). `STANDALONE_WASM`, fixed **6 MiB** memory (budget in `scripts/wasm-flags.sh`), ~120 KiB `.wasm`, **no imports**. `MODULARIZE` / `createDspChainModule` glue (`dsp-chain.js`) ships for tooling; the worklet does not use it.
- **Loading:** `DspChainNode.create()` fetches and compiles `/dsp-chain.wasm` once per page, `addModule`s the processor once per context, and passes the compiled `WebAssembly.Module` (raw bytes if the module is not cloneable) plus the current EQ / ReplayGain / volume in `processorOptions`. The processor instantiates synchronously (empty import object) and applies those settings **before the first render quantum**; later changes are port messages. The node is fixed-width (`channelCount` = destination channels, 2…8, `'explicit'` / `'speakers'`) and is rebuilt when a track changes the destination width.
- **Wiring:** `AudioContextManager` builds the fallback chain synchronously, then swaps `inputGain` onto the worklet once it reports `ready`. `ensureForTrack` waits up to 1.5 s for that swap so playback starts on the final path. Any failure (no AudioWorklet, 404, compile error, 3 s ready timeout) logs one warning and keeps the fallback — the same pattern as SpeexDSP → linear resampling. The fallback has no pitch hold: the speed control is then varispeed, and Settings says so.

### Pitch hold (speed vs varispeed, #283)

Before #283 the speed control was three behaviours: `<audio>` held pitch (`preservesPitch`), `BufferSourceNode` and the worklet / `sdl` engines were varispeed. Now the default on every backend is **Speed** — tempo changes, pitch stays — and **Keep pitch** off in Settings is **Varispeed** (the old frequency-ratio, "chipmunk" behaviour). `AudioBackend.setPlaybackRate(rate, preservePitch = true)`; the setting persists as `flac_player_preserve_pitch`.

- **How:** graph sources (`BufferSourceNode.playbackRate`, the `flac-processor` Hermite interpolator, the `sdl` engine's `_set_playback_rate`) keep playing varispeed. A Web Audio node has as many frames out as in, so the time-stretch cannot happen in the chain; the pitch shift can. The `dsp-chain` worklet's pitch-hold stage (`src/sdl/dsp_stretch.h`, after ReplayGain and before EQ) transposes by `1/rate` at a 1:1 time ratio — together that is time ratio `1/rate` at pitch ratio 1. Backends report `setSourceRate(rate, preservePitch, 'graph')` to `AudioContextManager`, which forwards it as the worklet's `playbackRate` message (`set_playback_rate`). The streaming facade's native `<audio>` path reports `'element'`: the element holds pitch itself and the chain is told 1×. No JS reimplementation exists for the Web Audio fallback.
- **Engine:** Signalsmith Stretch, default preset (120 ms block, 30 ms interval) with split computation, so the spectral work is spread over render quanta. **150 ms** of extra latency while engaged (`ready.stretchLatencyFrames`; Settings → Pitch hold shows it). At exactly 1× (and in varispeed) the stage is bypassed: output is **bit-identical** to the chain without it. Engaging primes the stretcher from the last ~seekLength frames and crossfades 64 ms (equal power); disengaging crossfades back. Rate changes while engaged only retune the transpose — they never reset the window.
- **Memory:** `configure_stretch(channels, sampleRate)` is the only allocating call; the processor makes it in its constructor (its channel count and the context rate are fixed for its life), so `process()` never allocates (`dsp_stretch_golden.cpp` counts `operator new` across engage / retune / disengage / reset). Formats up to 2 ch × 192 kHz or 8 ch × 48 kHz (`DSP_STRETCH_MAX_CHANNEL_HZ`, ≤ 192 kHz) fit `DSP_STRETCH_HEAP_BUDGET` (4.5 MiB; measured peak 3.74 MiB at stereo 192 kHz, ~0.9 MiB at stereo 48 kHz). Above that `configure_stretch` returns 0 and the speed control stays varispeed (Settings: "Unavailable (varispeed)").
- **Listening rooms:** rooms force the native `<audio>` path, so guest drift nudges (`syncEngine.ts` ×0.96 / ×1.04 via `engine.nudgeRate`) change only the element's rate; the chain stays at 1× and the stretcher never engages or resets. Drift thresholds are unchanged.
- **Clock:** position stays in media seconds; the 150 ms stretch latency (and the limiter's 5 ms look-ahead while it is on) is in the audible output only, like `outputLatency`. `AudioContextManager.getDspLatency()` returns both for anything that aligns to the audible output.

### Analysis ring (shared PCM tap)

The `dsp-chain` worklet writes a SharedArrayBuffer tap of post-DSP PCM for analysis consumers. `AnalysisRingReader.readLatest` snapshots the newest frames; `readSince(cursor)` hands a meter every frame once and flags a `gap` when the writer lapped the cursor or reset (seek, stop). Analysis runs on reader threads at UI rate, not in the audio callback. The tap is available when `crossOriginIsolated`; consumers otherwise use the `AnalyserNode`.

**Loudness meter (EBU R128).** `src/audio/loudnessMeter.ts` follows the ring with `readSince` on the main thread (every 100 ms; faster when the ring holds less than three polls, e.g. 8 ch at 192 kHz) and feeds `loudness_push` on the shared main-thread analysis instance of `dsp-chain.wasm` (`dspAnalysisInstance.ts`, also used by `wasmFft.ts`). `src/sdl/dsp_loudness.h` is BS.1770-4: the two-biquad K-weighting re-derived at the stream rate (libebur128's constants), channel weights 1.0 / 1.41 surround / LFE excluded, mean square in 100 ms blocks, momentary = last 4 blocks (400 ms), short-term = last 30 (3 s), fixed memory. The audio callback only copies into the ring; it never calls the meter. Lost frames restart the windows (they read `—` until refilled); the meter runs only while Settings shows it, and nothing waits on it. Settings → Output latency shows Momentary / Short-term LUFS. ReplayGain tags stay the gain source; the meter only reports. libebur128 itself is not linked: its short-term mode buffers 3 s × channels of doubles (2.2 MiB at stereo 192 kHz, far more at 8 ch), and a fixed-memory meter on the same filters reads within 3e-8 LU of it.

### A/B tolerance (WASM DSP vs fallback)

| Comparison | Result | Test |
|-----------|--------|------|
| `dsp_chain.h` native golden vs worklet `dsp-chain.wasm` | **Bit-identical.** `npm run test:dsp-golden` prints an FNV-1a hash of its SIMD output (8 bands, 1 kHz / 440 Hz stereo, ReplayGain 2.5 + limiter, odd chunk sizes); the test replays those vectors through `dsp-chain.wasm` and expects the same hash | `tests/dspChainWasm.test.ts`, `tests/native/dsp_simd_golden.cpp` |
| `dsp-chain.wasm` vs analytic `BiquadFilterNode` response, 60 Hz–12 kHz tones, all 5 bands non-zero | **< 0.01 dB** | `tests/dspChainWasm.test.ts` |
| `dsp-chain` worklet vs Chromium `EQChain` (`BiquadFilterNode` × 5), same tones | **< 0.01 dB** (measured ~1e-4 dB) | `tests/browser/dspChain.test.ts` |
| Analysis ring vs worklet output (Chromium `OfflineAudioContext`) | **Bit-exact** frames | `tests/browser/analysisTap.test.ts` |
| Pitch hold at 1.0× vs bypass (and varispeed at any rate) | **Bit-identical** | `tests/native/dsp_stretch_golden.cpp`, `tests/dspChainWasm.test.ts` |
| Pitch hold at 1.25× on a 1250 Hz tone (1 kHz played varispeed) | **1 kHz ± 0.05 Hz**, worst 20 ms residual after a sinusoid fit **< −50 dB** of the tone (measured 999.9965 Hz, −58.1 dB); 1250 Hz left < 0.005. Native golden FNV-1a replayed through `dsp-chain.wasm` | `tests/native/dsp_stretch_golden.cpp`, `tests/dspChainWasm.test.ts` |
| Pitch hold in Chromium: worklet (`BufferSourceNode` 1.25×) and `sdl` engine (440 Hz fixture at 1.25×) | held → original frequency; varispeed → × 1.25 | `tests/browser/dspChain.test.ts`, `tests/browser/sdlEngine.test.ts` |
| Loudness meter vs EBU Tech 3341 cases 1–2 (−23 / −33 dBFS stereo sine), 44.1–192 kHz | **± 0.1 LU** momentary and short-term | `tests/native/dsp_loudness_test.cpp`, `tests/dspChainWasm.test.ts`, `tests/loudnessMeter.test.ts` |
| Limiter ballistics at 1, 2, 6, 8 channels (step input through `dsp_process`) | attack τ **1.000 ms**, release τ **100.0 ms** at every channel count (acceptance: within 10%) | `tests/native/dsp_limiter_test.cpp` |
| Limiter channel linking (6 channels, one hot; whole, 1-, 7- and 1000-float chunks) | every channel of a frame gets the same gain (relative mismatch ≈ 1e-7, float rounding) | `tests/native/dsp_limiter_test.cpp` |
| Limiter on, all five bands +12 dB, full-scale noise / square / 20 Hz–20 kHz sweep / 50 Hz (stereo 48k, 5.1 44.1k, stereo 96k) | output true peak per ITU-R BS.1770-4 (4×, Annex 2 filter) **≤ −1 dBTP** (measured −1.04). A stricter 8× / 64-tap sinc reading is printed too: full-band white noise up to Nyquist reads up to ~0.3 dB higher there, as it would on any short 4× detector | `tests/native/dsp_limiter_test.cpp` |
| Limiter: worklet vs fallback `DynamicsCompressorNode` | **Not matched.** The fallback is a compressor at ratio 20 with no look-ahead the spec guarantees (Chromium's fixed pre-delay is an implementation detail), no true-peak (inter-sample) detection and no hard ceiling. The WASM limiter is the reference. | — |

Flat EQ, unity ReplayGain and volume with the limiter off are a bit-exact pass-through in the worklet, with no delay. The scalar and SIMD EQ paths are bit-identical with the limiter off and on.

### Crossfade and multichannel (later phases)

- Worklet / WASM-engine "crossfade" is still a **gapless splice**: the hi-fi rings hold one timeline. An overlap fade in the processor waits on the SharedArrayBuffer play ring (crossfading `postMessage` chunks is fragile). Native `<audio>` streaming remains the only overlap fade.
- `DSP_MAX_CHANNELS = 8`. The worklet follows the destination width, so a 5.1 file on a stereo device is folded down by Web Audio's `'speakers'` mix before the DSP; there is no surround / HRTF Settings UI yet. On a surround device the fallback chain keeps full width too: its limiter is out of the chain while off, and while on it runs one `DynamicsCompressorNode` per channel pair (the node is clamped to 2 channels), split and merged around them (`LimiterNode.ts`). `tests/browser/multichannel.test.ts` checks 5.1 / 7.1 on both engines.

## AudioContext lifecycle and output (`AudioContextManager`)

- **One context, created in the gesture.** The engine calls `unlock()` synchronously from user play commands (play, track click, next / previous), before any network await, so the context is created and resumed inside the gesture (WebKit otherwise starts it `suspended`). `ensureForTrack({ sampleRate, channels })` then reuses it. Volume / EQ / ReplayGain / sink setters, `getAnalyser()` (returns `null` before a graph) and `resume()` never open a graph. No throwaway context is ever opened to test a rate: `isSampleRateAccepted()` asks `AudioContext.isSampleRateSupported` where it exists, and the constructor relaxation below catches the rest.
- **State machine.** `getState()` / `subscribeState()` report `none | running | suspended | interrupted | closed` from the context's `statechange`. `resume()` handles both `suspended` and WebKit's `interrupted` (a call or Siri took the session) and never rejects. The engine reports `setPlaybackActive(status is playing or loading)`. While playback is wanted, a suspended or interrupted context is resumed on `statechange`, on the next `pointerdown` / `pointerup` / `keydown` / `touchend` (installed once, capture + passive), and when the page becomes visible. `navigator.audioSession.type = 'playback'` is set where Safari's Audio Session API exists.
- **Idle suspend.** Paused, stopped or ended for `IDLE_SUSPEND_MS` (10 s), the context is `suspend()`ed: the speaker DSP worklet / biquads, the analyser and the output stop rendering and the iOS audio session is released. The next play resumes it before the backend starts. A gesture alone does not wake an idled context.
- **Constructor fallbacks.** If `new AudioContext(options)` throws, options are relaxed in order: numeric `latencyHint → 'interactive'`, drop `sinkId` (re-applied live via `setSinkId`), drop `renderSizeHint`, drop `sampleRate`. A rejected rate is remembered so later tracks at that rate do not retry. A rejected `renderSizeHint` is not retried either, until the setting changes.
- **Render quantum.** Settings → **Output latency → Render quantum** persists `flac_player_render_size` (`default` = option omitted / 128 frames, `hardware`, `256`, `512`). It is sent as `AudioContextOptions.renderSizeHint` only when `AudioContext.prototype.renderQuantumSize` exists (Chromium). Elsewhere the buttons are disabled. Changing it recreates the graph. Larger quanta mean fewer worklet wakeups per second; `FlacProcessor` resizes its varispeed scratch for quanta above 128. The readout shows the live `renderQuantumSize`.
- **Channels.** `destination.channelCount` follows the track (`max(2, channels)`, capped at `maxChannelCount`), `channelCountMode = 'explicit'`, `'speakers'` interpretation.
- **Output device.** Settings → **Output device** persists `flac_player_output_device` (`{ id, label }`, `''` = default). Uses `navigator.mediaDevices.selectAudioOutput` where present, otherwise an `enumerateDevices()` list, applied with `AudioContext.setSinkId` (Chromium 110+) and passed as `sinkId` to future constructors. Chromium may blank output ids until the page holds a media permission; the list then offers **Show devices…**, which takes a microphone permission, stops the stream at once and lists again. Browsers without `setSinkId` keep the default sink. A rejected device falls back to default with a toast; a context `error` event (device unplugged) falls back to default too, and `sinkchange` refreshes the readout.
- **WASM engine (`sdl` mode).** Its AudioWorklet feeds the shared graph, so output-device, latency, and render-quantum settings apply. It requires cross-origin isolation for shared WASM memory and is disabled when that requirement is unavailable.
- **Latency readout.** Settings → **Output latency** shows context rate, `baseLatency`, `outputLatency`, destination channels, and the speaker DSP engine (`useAudioOutputInfo`, polled each second, refreshed on graph recreate).

### Decision record: one context at the device rate

**Status:** adopted in #259 (A8). Supersedes the per-rate rebuild from #194.

**Context.** Until #259 the shared graph was opened at each file's sample rate and rebuilt when the next track's rate differed. Each rebuild closed the context and recreated every node, which replaced the analyser (and so tore down the visualizer's `GPUDevice`, #259 W1), forced the engine to reload the track at `clock.now()`, left an audible gap between mixed-rate tracks, and, with `probeSampleRateSupported`, opened a throwaway context per track (#259 A2).

**What a native-rate context buys.** Less than it seems. A context's `sampleRate` is not the device's: Chromium, Firefox and WebKit resample a context to the output device's rate (none of them switches the hardware rate for a page). So a 44.1 kHz context on a 48 kHz device is converted by the browser's output stage, and the result is bit-exact only when the device already runs at the file's rate. In that case a context opened at the device rate is bit-exact too. A native-rate context therefore only changes *which* resampler runs (the browser's output stage instead of ours), and it runs EQ and analysis at the file rate.

**Options.**

| | Rebuild per file rate (old) | One context at the device rate (chosen) |
|---|---|---|
| Bit-exact when device rate = file rate | yes | yes |
| Resampler when they differ | browser output stage | SpeexDSP q10 (worklet, web-audio), media pipeline (streaming) |
| Mixed-rate queue | gap + graph rebuild + engine reload per change | no rebuild; web-audio and native streaming stay gapless across rates (the hi-fi rings still splice only same-format successors) |
| Visualizer / analyser | replaced per rate change | stable for the session |
| Contexts per session | one per rate change (+ probes) | one |
| Analyser bin width | varies with the file rate | fixed by the device rate |

**Decision.** One context at the device rate. The stability gains are concrete, and the bit-exact path is unchanged where it ever existed. `?ctxrate=native` keeps the old behavior for listening tests. Revisit if a browser ever lets a page switch the device rate.

**Consequences.** `tests/audioContextManager.test.ts` asserts a 10-track mixed-rate session constructs exactly one context, and the e2e smoke counts every constructed context (closed ones included). Hz-aware analyser bands (#259 A6) still matter: the device rate decides the bin width.

## Switching backends

`Player.tsx` destroys the current backend and calls `createAudioBackend(mode)` on change. Expect playback to reset; queue position is preserved in UI state. Pre-buffer state is cleared on backend switch — the player re-schedules `preloadNext` for the new backend.

## Visualizer interaction

| Backend | ShaderGUI | projectM in-app |
|---------|-----------|-----------------|
| streaming | Analyser (~60 fps) | Analyser PCM |
| web-audio | Analyser | Analyser PCM |
| worklet | Analyser + optional PCM | Worklet PCM tap (best) |
| sdl | Analyser via PCM bridge | Analyser PCM |

In **split** aesthetic mode, ShaderGUI keeps the required WebGPU renderer with a reduced visual layout alongside projectM. If the WebGPU boot probe fails, only the ShaderGUI surface hard-fails; audio and projectM remain independent.

## Debugging

Enable verbose loader/API logs:

```bash
# .env
REACT_APP_DEBUG=true
```

Logs appear as `[FLAC:label]` from `src/utils/debug.ts` (used by `api/http.ts` and `api/songApi.ts`). Off by default in production builds.

## Further reading

- [ARCHITECTURE.md](./ARCHITECTURE.md) — full system diagram
- [API.md](./API.md#projectm-visualizer-integration) — projectM embed contract
- `src/types/audio.ts` — `AudioBackend` interface
- `src/types/gapless.ts` — gapless mode types

## Media Session (OS media controls)

`src/hooks/useMediaSession.ts` (wired in `Player.tsx`) adapts the playback controller to
`navigator.mediaSession`: lock-screen metadata/artwork (`cover_url`, else `/icons/icon-*.png`),
hardware/Bluetooth play-pause/next/previous, and OS scrubber seek (only when the backend reports
`capabilities.seek`). Position state is pushed from backend state updates, throttled to ~1 Hz — no
extra rAF loop. Muted playback still reports `playing`. Handlers and metadata are cleared on unmount.

Support: Chromium and Safari are full; Firefox is partial (metadata + play/pause, seek varies).
`setPositionState` is only as accurate as the backend clock (see #205 for worklet sample-rate honesty).
