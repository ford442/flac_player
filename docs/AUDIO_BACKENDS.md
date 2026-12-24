# Audio Backends Guide

Two outputs behind one contract (#294). Choose in Settings or the player footer `<select>`
(**Engine** / **Native streaming**); the choice persists as `flac_player_output_mode`
(`src/player/persistence.ts`). Switching resumes the loaded track on the new output.
Default: **`engine`**. Saved values from before #294 are migrated in place: `streaming`,
`web-audio`, `worklet` and `sdl` all become `engine`.

Factory entry point: `src/audio/createAudioBackend.ts` (dynamic import per output).

| Output | Mode | File | Plays |
|--------|------|------|-------|
| **Engine** (default) | `engine` | `src/audio/engine/EngineBackend.ts` | every format, URLs and local files; gapless and crossfade sample-accurate |
| **Native streaming** | `native` | `src/audio/backends/NativeStreamingBackend.ts` | URLs through `<audio>`; listening rooms use it for the element clock |

Both feed the same `AudioContextManager` graph (`dsp-chain` speaker DSP → analyser →
destination), so EQ, ReplayGain, pitch hold, the limiter, the analyser and the analysis ring
are the same whichever plays.

## One contract

```ts
interface AudioBackend {
  load(source: AudioSource, { signal, key, expectedDuration, startAt }): Promise<void>;
  preload({ source, key, duration }, { signal }): void;   // the successor (gapless / crossfade)
  clearPreload(): void;
  play / pause / stop / seek / setVolume / setPlaybackRate(rate, preservePitch) / setEQGains …
  getCapabilities(); getPlaybackPath(); getDecodedPcm(); getSyncClock();
}
type AudioSource = { url: string; size?: number } | { blob: Blob; name: string } | { bytes: ArrayBuffer; name?: string };
```

`PlaybackEngine` never branches on the mode. A load starts at `startAt` (restored position,
graph rebuild, output switch) instead of seeking afterwards. `key` is the track's catalog URL:
a preloaded source with the same key is promoted, not loaded again. `signal` covers the loading
phase: aborting it (`stop()`, the next `load()`) ends the requests and rejects with an
`AbortError` at once. Capabilities differ only where the output does: native streaming reports
`localFiles: false` (the engine plays local files; `PlaybackEngine` switches to it when files
are dropped). Without AudioWorklet or module workers the engine reports `playable: false` and
every load rejects before any fetch or context (`ENGINE_UNSUPPORTED`); there is no main-thread
fallback and no ScriptProcessor anywhere.

## Gapless / crossfade / beat sync

Queue transition mode is configured in **Settings → Queue transitions** (`flac_player_gapless_mode`, `flac_player_crossfade_ms`, `flac_player_beat_sync_bars`). `GaplessMode` is `off` / `gapless` / `crossfade` (the equal-power one) / `beat-sync`.

| Mode | Engine | Native streaming |
|------|--------|------------------|
| **Gapless** | ✓ Sample-exact in the mixer: the successor's first frame follows the current track's last, **across rate and channel changes** (the worker converts every file to the context rate, the mixer maps channels) | ✓ Second `<audio>` element started ≤ 50 ms before the measured end (the element API has no sample-accurate start) |
| **Crossfade** | ✓ Equal-power (cos/sin) over the current track's tail, in the same render | ✓ Second element + equal-power gain ramps |
| **Beat sync** | ✓ The successor enters on a downbeat at the current track's tempo, equal-power over 2 / 4 / 8 / 16 bars; crossfade when the beats cannot be matched | Crossfade |
| **Off** | — | — |

- **Pre-buffering:** `PlaybackEngine` hands the successor to `preload()` once a track is loaded and whenever the queue changes. The engine opens it at once in the other deck (the worker decodes until that deck's ring is full, then waits); native streaming arms the second element `PRELOAD_AHEAD_S` before the end. The queue panel shows **pre-buffering next** meanwhile.
- **Internal transitions:** when the successor is audible (the boundary, or the start of a crossfade), `onEnded` receives `{ alreadyPlayingNext: true }` and the queue advances without reloading audio; the next `load()` with that key promotes the preload.
- **Sample-accurate duration:** FLAC `STREAMINFO` / WAV `fmt`+`data` come from the shared media probe's single ranged head read (see [One probe per file](#one-probe-per-file)); `src/utils/audioHeader.ts` only parses the bytes.
- **ReplayGain / loudness matching:** Settings → **Loudness (ReplayGain)** (`flac_player_replaygain_mode` = `off` / `track` / `album` / `auto`, `flac_player_replaygain_limiter`, `flac_player_replaygain_preamp`, `flac_player_replaygain_untagged_preamp`). `src/utils/replayGain.ts` `resolveReplayGain()` picks the gain: **track** = the track gain (album gain if the track has none); **album** = the track's *own* album gain, then its track gain; **auto** = album gain while a queue neighbour shares the track's album (same album gain and album peak tags), track gain otherwise. The tag gain is clamped to ±12 dB, the **pre-amp** (±12 dB) is added for tagged tracks, and untagged tracks get the **untagged** pre-amp instead. The peak always comes from the same tag as the gain, and **peak protection** (gain × peak ≤ 0 dBFS) applies whether or not the limiter is on. The result is one linear gain, the first stage of `dsp_chain.h` — see [Speaker-path DSP](#speaker-path-dsp-eq--replaygain). The gain comes from the catalog row when it has one; otherwise the tags are read out of the shared probe's head bytes (no extra request) and **only when ReplayGain is on**. A load never waits for them: the track starts at unity gain and the gain is applied when the tags arrive (`PlaybackEngine.enrichReplayGainLater`). The gain is the output's, not the deck's, so during a crossfade (for longer in a beat-synced one) both tracks pass the same gain and adjacent tracks with very different tags may briefly mismatch ([#184](https://github.com/ford442/flac_player/issues/184)).

### Beat sync

`planBeatSync` (`src/audio/engine/beatSync.ts`) turns two beat grids into one plan; the mixer
(`engine_mix_queue_beats`) carries it out on the audio thread.

```
beat grids (catalog, analysis/ + tapped tempo) ─► PlaybackEngine ─► setTransitionBeats(key, { current, next })
  ─► PreloadScheduler ─► planBeatSync ─► queue { beats } ─► mixer
                       startAt            + fade (N bars)          + glide
 outgoing  ────────────┬───────────────────▼
 incoming              └─ rate × (bars on bars) ─► ─ back to 1× ─► bit-exact copy again
```

- **Tempo:** the *incoming* deck alone is read through its own windowed sinc at
  `rate = successor's period / ours`, so its pitch moves with it, as on a turntable (8 % is 1.3 semitones).
  Half and double time lock as well; the smallest bend wins. After the fade it glides back to its own tempo
  (1.5 s per percent, at least 2 s) and lands on a whole frame, so 1× is bit-exact again.
- **Phase:** the successor's first downbeat falls on one of ours, as late as the last beat allows. If it is
  not decoded in time the start slips by whole bars; when none is left, the usual crossfade over the tail.
- **Falls back to the equal-power crossfade** when a grid is missing, below confidence 0.4 or drifting, the
  tempi are more than 8 % apart, the outro without a beat is longer than 16 s, either track is short for the
  chosen length, or the output is native streaming.
- **Where the grids come from:** when the successor has none, the engine asks the track analysis for it
  (`setBeatGridRequester` → `TrackAnalysisScheduler.request`), which measures that track before anything else,
  downloading it if it has to (once per track, only in this mode). The playing track is never analysed while it
  plays, so the first transition out of a track that was never measured is a crossfade. With `?analysis=off` or
  the analysis paused only grids already in the catalog are used, and tracks from outside the library or a
  folder have none.
- The outgoing track's worker job runs until its deck is released, because a long fade reads more than its
  ring holds.
- Accuracy of the grids, the weak spot (downbeats) and the tap-tempo correction:
  [`TEMPO_AND_KEY.md`](./TEMPO_AND_KEY.md).

## Engine (`engine`) — default

```
                 main thread (EngineBackend)          probe, pick a deck, start / queue / play / rate / seek
                        │ control only
   ┌────────────────────┼──────────────────────────────────────────────────────────────┐
   │ engine worker      ▼                              engine processor (AudioWorklet)  │
   │ fetch / Blob slices / decodeAudioData PCM         deck A ring ─┐                    │
   │   → FLAC decode (@wasm-audio-decoders/flac)                    ├─ two-deck mixer ──┼─► AudioContextManager input
   │   → windowed-sinc converter (file rate → context)  deck B ring ─┘  (WASM)          │   → dsp-chain → analyser → speakers
   │   → deck ring (SharedArrayBuffer, or chunks over a MessagePort)                     │
   └────────────────────────────────────────────────────────────────────────────────────┘
```

**Files:** `src/audio/engine/EngineBackend.ts` (main thread façade: load, transport, clock) over
`engineInstance.ts` (creates worker and processor, handles their messages), `engineSources.ts` (probe
and resolve a source), `deckBook.ts` (deck generations, ring epochs, playhead) and
`preloadScheduler.ts` (gapless / crossfade preload); `src/workers/engineWorker.ts`,
`src/audio/worklets/engineProcessor.ts`, `src/audio/engine/engineRing.ts` (ring layout, imported by
both ends), `engineProtocol.ts` (every message between the three; each receiver's `switch` ends in
`satisfies never`), `engineWasm.ts` (typed exports),
`src/engine/engine_mixer.h` and `src/engine/dsp_sinc.h` (compiled into `public/dsp-chain.wasm`).

**The main thread is not in the data path.** The worker writes a deck's ring and the processor
reads it directly; the main thread only says what to do. A page blocked for 2 s does not
starve playback (measured: 0 underruns, both transports).

- **Sources.** FLAC by URL: one streaming GET from the start frame (`Range: bytes=N-` for a seek
  or a resumed connection), teed into the offline cache when it runs from byte 0 and the file is
  under `STREAMING_THRESHOLD_BYTES` (32 MiB); a cached file streams from the Cache API. Local FLAC:
  slices of the `Blob` through the same range reader. Other formats (MP3, WAV, AAC, Ogg…):
  `decodeAudioData` of the whole file on the main thread, handed to the worker once as PCM at the
  context rate, into the same ring and mixer. FLAC files that `@wasm-audio-decoders/flac` cannot
  read (frame headers that take rate / depth from `STREAMINFO`) continue from a browser decode at
  the first frame not yet written.
- **Sample-rate conversion** happens once, in the worker, before the ring: a fixed-ratio
  Kaiser-windowed sinc (`DspSincConverter`, 32 zero crossings, β 8, cutoff 0.93 of the lower
  Nyquist) running in the worker's own instance of `dsp-chain.wasm`. When the file's rate is the
  context's it is skipped and PCM is copied bit-exact. N input frames give exactly
  ⌈N · out / in⌉ output frames, and a seek starts on the frame where the output grid meets the
  input grid (every `out / gcd(in, out)` frames: 160 at 44.1 → 48 kHz) with the kernel's history
  pre-rolled, so the frames after a seek are the frames the continuous stream would have had.
  Residual of a 1 kHz sine after 44.1 → 48 kHz: −105 dB (`engine_mixer_test`).
- **Rings** (`engineRing.ts`): one per deck, sized for 16 s at the context rate (capped at 16 MiB).
  **Cross-origin isolated:** a `SharedArrayBuffer` with an Int32 header (write / read positions,
  capacity, channels, ended, epoch, read-from) and a Float64 origin; the worker parks on the read
  counter with `Atomics.waitAsync` when it is full and the processor `Atomics.notify`s after it
  reads. **Not isolated:** the worker posts transferable chunks to the processor over their own
  `MessagePort` and the processor posts back what it consumed, which is the writer's credit. Both
  carry the same epochs, so seek, gapless, crossfade and varispeed behave the same.
  `new EngineBackend(manager, { sharedRing: false })` forces the port transport.
- **Backpressure** reaches the network: a full ring parks the worker, which stops reading the
  response body, and TCP holds the download back.
- **Seek** = a new epoch in the same ring. The main thread numbers epochs (1 = the load, +1 per
  seek) and sends the number with the seek; the worker publishes it before the first frame of the
  epoch; position and `ended` messages carry it, and anything from an older epoch is dropped. A
  seek superseded before it published leaves no trace. FLAC seeks locate the frame from
  `SEEKTABLE` or a bitrate estimate (`flacSeek.ts`: sync code, reserved bits, CRC‑8 and the
  rate / depth / channel fields must match `STREAMINFO`), feed the decoder a synthetic
  `fLaC` + `STREAMINFO` prefix, and drop the frames before the target: the first frame played is
  the target sample.
- **Mixer** (`engine_mixer.h`, the processor's instance of `dsp-chain.wasm`). Stage 1 builds the
  mixed stream in source time: the current deck, then the queued deck from the frame after the
  current one's last (any channel count, mapped to the output width), or with a fade length both
  decks under cos/sin gains once the current deck's remaining frames fit the fade. Stage 2 reads
  that stream at `rate` frames per output frame through the same windowed sinc (stretched for
  speed-ups, so a faster rate does not alias), or copies it untouched at 1× on a whole frame:
  **1× is bit-exact**. Events (boundary, crossfade, released, ended, started, underrun) are stamped
  in stage 1 and emitted when stage 2's playhead reaches them, so they line up with what is
  audible. A deck buffers `PRIME_SECONDS` (0.25 s) before it starts or fades in; a primed deck with
  nothing to give is an **underrun** (silence, counted in `getEngineStats()`), before priming the
  silence is expected and not counted. Nothing in the audio thread allocates.
- **Varispeed** (`setPlaybackRate(rate, false)`, 0.25–4×) is the mixer's stage 2; with **Keep
  pitch** the chain's pitch-hold stage transposes by 1/rate ([Pitch hold](#pitch-hold-speed-vs-varispeed-283)).
  Residual of a sine through stage 2: −103 to −138 dB at 0.5–2× (`engine_mixer_test`).
- **Clock.** The processor reports the playhead (`mixer_position`) with the context time of its
  render ~20× a second; the main thread extrapolates between reports and holds the last
  position while paused or after a seek until the new epoch reports.
- **Multichannel.** Up to 8 channels per deck, mapped to the processor's output width, which is the
  graph's (`AudioContextManager` sizes the destination for the track; a width change makes a new
  processor and worker). 5.1 and 7.1 reach the destination at full width
  (`tests/browser/multichannel.test.ts`).
- **No whole-file decode for FLAC:** `getDecodedPcm()` is `null` (the scrubber shows no decoded
  waveform); stored library analysis is meant to supply it.

**Processor build:** `engineProcessor.ts` is loaded with
`context.audioWorklet.addModule(/* webpackChunkName: "engine-processor" */ new URL('…/engineProcessor.ts', import.meta.url))`.
Webpack turns that call into a bundled worklet entry (`module.parser.javascript.worker`;
`output.publicPath` fixed because a worklet cannot detect it). The chunk is excluded from
`splitChunks`: an `AudioWorkletGlobalScope` has no `importScripts`, so the processor's chunk must
carry every module it shares with the worker (`engineRing.ts`). The worker is
`new Worker(new URL('…/engineWorker.ts', import.meta.url), { type: 'module' })`. Vite serves both
directly in the browser tests.

### Measured (`tests/browser/engine.test.ts`, headless Chromium)

Fixtures come from `scripts/make-seek-fixtures.mjs`: every frame encodes its own sample index,
so positions and splices are asserted exactly on the processor's output tap (before the DSP).

| Case | Result |
|------|--------|
| FLAC URL from the start, seeks to 30 / 39.5 / 0 / 12.345 s (both transports) | first frame = target sample; UI clock within ± 100 ms of the audible frame; 0 underruns |
| Two seeks while paused, then play | starts at the last target; nothing of the first |
| Gapless A → B, same format (both transports) | B's frame 0 directly after A's last frame; no discontinuity |
| Gapless 44.1 kHz → 48 kHz in a 48 kHz context | A's converted 1 s is exactly 48000 frames, then B bit-exact from frame 0 |
| Crossfade FLAC → FLAC, 500 ms | 22050 ± 2 overlapped frames, then B alone |
| Beat sync 122 → 120 BPM over 2 bars (both transports) | starts within ± 2 frames of the plan; after the glide bit-exact at the expected frame ± 3; clock follows |
| Beat fade longer than the 16 s ring, at 4× | 0 underruns; a seek inside a fade frees the deck for the next preload |
| Main thread blocked for 2 s while playing (both transports) | 0 underruns |
| 96 kHz in a 96 kHz context | bit-exact; seek to 1.5 s lands on frame 144000 |
| 96 kHz in a 48 kHz context | exactly 96000 output frames for 2 s, then the end |
| Local FLAC `Blob`, seek to 20 s | first frame = target sample |
| MP3 by URL, index-coded WAV as bytes and as a `Blob` | through the `engine-decoded` path; WAV bit-exact |
| A superseded load | rejects with `AbortError`; the newer track plays from its `startAt` |
| Varispeed 2× (no pitch hold), then 1× | clock speed 1.9–2.1×; bit-exact again at 1× |

Native (`tests/native/engine_mixer_test.cpp`): gapless across a channel change, crossfade
equal-power over the tail and waiting for the writer, beat sync (beats ≤ 0.01 frames apart, a bent tone's
residual −105 dB, slipping by bars, falling back, varispeed), 1× bit-exact and back, varispeed residuals,
underrun accounting, channel matrices, converter frame counts and pre-roll.

### Decision record: the mixer beside the speaker chain, one module

**Status:** adopted in #294.

**Question.** Should the two-deck mixer run inside the `dsp-chain` worklet (one node, one WASM
instance on the audio thread) instead of in its own `engine-processor` node?

**Decision.** Keep two nodes, one module. `dsp_chain.h`, `engine_mixer.h`, `dsp_sinc.h`,
`dsp_fft.h` and `dsp_loudness.h` are compiled together into `public/dsp-chain.wasm`
(`scripts/build-dsp-wasm.sh` is the only build that compiles `dsp_chain.h`), and each role
instantiates the same compiled `WebAssembly.Module` with its own fixed memory (10 MiB since the
rack): the speaker chain (`dspChainProcessor.js`), the mixer (`engineProcessor.ts`), the converters
(engine worker), the main-thread analysis instance (FFT, loudness), the track analysis worker and
the rack worker (loudness matching, IR resampling).

**Why.** The speaker chain is the shared output stage of *both* outputs: native streaming feeds it
from a `MediaElementSource`, the engine from the mixer. Folding the mixer into it would either put
the `<audio>` path through a mixer it does not use or give each output its own chain, and the
chain's state (EQ crossfades, limiter history, the stretcher window, the analysis ring) would be
rebuilt on every output switch. Two worklet nodes in one graph cost no extra latency (both run in
the same render quantum) and one extra copy of 128 frames per channel; the modules' code is
shared and each memory is fixed, so nothing grows at run time.

## Native streaming (`native`)

**File:** `src/audio/backends/NativeStreamingBackend.ts`

One `HTMLAudioElement` per track (HTTP range requests, the browser's decoders) →
`MediaElementSource` → the shared graph. The element holds pitch itself (`preservesPitch`), so the
backend reports its rate as `'element'` and the chain's stretcher stays at 1×. Gapless and
crossfade use a second element (see the table above); the successor becomes the current track
when it starts and the old element is released once it is silent. It plays URLs only: a `blob` or
`bytes` source is refused (`localFiles: false`), and `blob:` / `local:` URLs never reach it.

**Listening rooms** play here: `getSyncClock()` exposes the element's `currentTime` / paused /
seeking / rate, and room nudges change only the element's rate. See [LISTENING_ROOMS.md](./LISTENING_ROOMS.md).

**Requirements:** the audio host must send `Access-Control-Allow-Origin` and answer `Range`
requests with `206`. It **should** also send `Access-Control-Expose-Headers: Content-Range, Accept-Ranges`
(a change on the host, outside this repo): without it a cross-origin page cannot read either
header. The player copes — a `206` status is readable and proves Range support, and the size comes
from the catalog row (`size`), else from a `HEAD`'s `Content-Length` — but with the headers exposed
it needs no `HEAD` and no catalog size. The same applies to the engine's ranged reads.

## One probe per file

`src/audio/mediaProbe.ts` — `probeMedia({ url, size? }, signal)` — is the only thing that asks a host about a file before it plays. One `GET Range: bytes=0-131071` yields the size, whether ranges work, the container, sample rate, channels, bit depth, duration, the FLAC `STREAMINFO`/`SEEKTABLE` and the head bytes themselves. Everything that needs to know the file reads this one probe: both outputs, `ensureContextForUrl` (context policy), the engine worker (header, seek table: the head bytes are handed to it), ReplayGain, the metadata overlay (`probeTrackMetadata` parses tags from the same bytes) and gapless preload.

- Memoized per URL (the `storage.1ink.us` mirror and the primary host share one entry), bounded and expiring; callers that arrive together share the in-flight request; a failure is not remembered.
- A caller that aborts only ends its own wait. The request is cancelled when the last waiter leaves.
- The catalog row's `size` (`CatalogSongSchema.size`) answers the size question without a request. Only a host that hides `Content-Range`, with no catalog size, costs one extra `HEAD`.

A track start therefore costs **at most one probe request plus the media request** (`tests/streamingNetwork.spec.ts`).

## Shared features

| Feature | Engine | Native streaming |
|---------|--------|------------------|
| EQ, ReplayGain, limiter, volume (`dsp-chain`) | ✓ | ✓ |
| Analyser → visualizer, analysis ring, projectM feed | ✓ | ✓ |
| Gapless queue | ✓ sample-exact, any rate / channels | ✓ ≤ 50 ms early start |
| Crossfade | ✓ equal power in the mixer | ✓ equal-power gain ramps |
| Playback rate | ✓ mixer varispeed + chain pitch hold | ✓ element (`preservesPitch`) |
| Seek | ✓ sample-exact | ✓ element |
| Local files (`blob` / `bytes`) | ✓ | — |
| Offline cache (`trackCache`) | ✓ teed from the stream | browser HTTP cache only |
| Listening rooms | — | ✓ |

The UI reads these from `AudioBackend.getCapabilities()` (`AudioBackendCapabilities`) and disables controls the live output cannot honor.

## Speaker-path DSP (EQ / ReplayGain)

Both outputs feed the shared `AudioContextManager` graph. The `dsp-chain` AudioWorklet runs the C++ DSP (`src/engine/dsp_chain.h`, compiled to `public/dsp-chain.wasm`) for both; a `GainNode`, `EQChain.ts` and `LimiterNode.ts` provide the Web Audio fallback, in the same order.

| Output | Where DSP runs | Speaker path |
|--------|----------------|--------------|
| `engine` / `native` | `dsp-chain` AudioWorklet (`dspChainProcessor.js` + `public/dsp-chain.wasm`) on the shared graph | `input → dsp-chain (ReplayGain + pre-amp → pitch hold → EQ → rack → true-peak limiter → volume) → analyser → destination` |
| both — **fallback** | Web Audio nodes, when the WASM module or AudioWorklet is unavailable, or `?dsp=webaudio` | `input → ReplayGain Gain → EQChain → LimiterNode → master Gain → analyser → destination` (no pitch hold, no rack) |

**Why this order.** The limiter is after the EQ so an EQ boost cannot push the output past the ceiling (with the limiter first, a +12 dB low shelf under a 50 Hz sine at 0.89 came out at +11 dBFS and hard-clipped at the destination; now it stays at −1 dBTP). Volume is last so the fader lowers the level instead of only reducing gain reduction.

Settings → **Output latency** shows the live DSP engine (`Worklet WASM` or `Web Audio nodes`).

- **One band layout:** `DEFAULT_EQ_BANDS` (type / frequency / Q) is the single JS source of truth. `DspChainNode` sends these values to the worklet's `set_eq_band` export. Coefficients follow the Web Audio `BiquadFilterNode` formulas (shelves use S = 1 and ignore Q), recomputed at the context rate. `set_replaygain(linear, limiter)` takes ReplayGain with the pre-amp as one linear gain plus the limiter switch. Volume is the fader only and sits after the limiter.
- **True-peak limiter (`src/engine/dsp_limiter.h`):** ceiling **−1 dBTP**; channel-linked with one detector value and one gain per **frame** (all channels of a frame get the same gain, and the time constants do not depend on the channel count); **5 ms look-ahead** (`DSP_LIMITER_LOOKAHEAD_S`, valid 1.5–5 ms) with a sliding-window minimum of the required gain, so the gain falls before a peak reaches the output; attack τ **1 ms** (five per look-ahead; a per-frame clamp takes the last e⁻⁵), release τ **100 ms**, starting once the peak has left the window. Inter-sample peaks come from **4× polyphase oversampling** (32-tap Kaiser sinc per phase) with each local maximum refined by a parabola through its 4× neighbours (a 4× grid alone reads a tone near Nyquist up to 0.7 dB low). It aims 0.05 dB under the ceiling for meter ripple. Fixed storage (~0.17 MiB of static data: delay line, window, deque) inside the module's fixed memory, no allocation. Latency while on: look-ahead + 16 frames of detector lag + 1 = **257 frames at 48 kHz** (`limiter_latency_frames`, reported in the worklet's `ready` message next to `stretchLatencyFrames`; `AudioContextManager.getLimiterLatency()` / `getDspLatency()`, Settings → Limiter look-ahead). Off, the limiter is a bit-exact bypass with no delay (the input still goes into its delay line so switching on has history); on/off crossfades over 128 frames.
- **No zipper:** ReplayGain and volume changes ramp linearly over one render quantum (128 frames, one step per frame, the same on every channel); a new EQ coefficient set runs in parallel with the old one and crossfades over the same span. A reset (seek, new stream) snaps to the targets.
- The engine's mixer feeds PCM into this shared DSP path; it does not apply DSP a second time.

### DSP worklet (`dsp-chain`)

- **Module:** `scripts/build-dsp-wasm.sh` (`npm run build:wasm:dsp`) compiles `src/dsp/dsp_wasm_entry.cpp` (thin C exports: `scratch_ptr`, `scratch_floats`, `set_eq_band`, `set_replaygain`, `request_reset`, `process`, `set_playback_rate`, `configure_stretch`, `stretch_engaged`, `limiter_latency_frames`, plus `fft_spectrum` / `fft_out_ptr` / `fft_lines_ptr` over `dsp_fft.h` and `loudness_reset` / `loudness_push` / `loudness_momentary` / `loudness_short_term` / `program_*` over `dsp_loudness.h`, and the rack's `configure_rack` / `rack_*` / `rack_ir_*` over `dsp_graph.h`) over the headers-only `dsp_chain.h` — no pthread — with `-O3 -DNDEBUG -msimd128` (no fast-math). The same module carries the engine's exports (`mixer_*` over `engine_mixer.h`, `converter_*` over `dsp_sinc.h`); each role instantiates it with its own memory (see the [decision record](#decision-record-the-mixer-beside-the-speaker-chain-one-module)). It also compiles the pinned, MIT, header-only Signalsmith Stretch 1.4.0 + Linear 0.6.4 (`scripts/dsp-third-party.sh` fetches them by SHA-256 into `.build/dsp-third-party/`). `STANDALONE_WASM`, fixed **10 MiB** memory (budget in `scripts/wasm-flags.sh`), ~169 KiB `.wasm`, **no imports**. `MODULARIZE` / `createDspChainModule` glue (`dsp-chain.js`) ships for tooling; the worklet does not use it.
- **Loading:** `DspChainNode.create()` fetches and compiles `/dsp-chain.wasm` once per page, `addModule`s the processor once per context, and passes the compiled `WebAssembly.Module` (raw bytes if the module is not cloneable) plus the current EQ / ReplayGain / volume in `processorOptions`. The processor instantiates synchronously (empty import object) and applies those settings **before the first render quantum**; later changes are port messages. The node is fixed-width (`channelCount` = destination channels, 2…8, `'explicit'` / `'speakers'`) and is rebuilt when a track changes the destination width.
- **Wiring:** `AudioContextManager` builds the fallback chain synchronously, then swaps `inputGain` onto the worklet once it reports `ready`. `ensureForTrack` waits up to 1.5 s for that swap so playback starts on the final path. Any failure (no AudioWorklet, 404, compile error, 3 s ready timeout) logs one warning and keeps the fallback. The fallback has no pitch hold: the speed control is then varispeed, and Settings says so.

### Pitch hold (speed vs varispeed, #283)

Before #283 the speed control was three behaviours: `<audio>` held pitch (`preservesPitch`), the graph sources were varispeed. Now the default on both outputs is **Speed** — tempo changes, pitch stays — and **Keep pitch** off in Settings is **Varispeed** (the old frequency-ratio, "chipmunk" behaviour). `AudioBackend.setPlaybackRate(rate, preservePitch = true)`; the setting persists as `flac_player_preserve_pitch`.

- **How:** the engine's mixer plays varispeed (its sinc stage 2). A Web Audio node has as many frames out as in, so the time-stretch cannot happen in the chain; the pitch shift can. The `dsp-chain` worklet's pitch-hold stage (`src/engine/dsp_stretch.h`, after ReplayGain and before EQ) transposes by `1/rate` at a 1:1 time ratio — together that is time ratio `1/rate` at pitch ratio 1. The engine reports `setSourceRate(rate, preservePitch, 'graph')` to `AudioContextManager`, which forwards it as the worklet's `playbackRate` message (`set_playback_rate`). Native streaming reports `'element'`: the element holds pitch itself and the chain is told 1×. No JS reimplementation exists for the Web Audio fallback.
- **Engine:** Signalsmith Stretch, default preset (120 ms block, 30 ms interval) with split computation, so the spectral work is spread over render quanta. **150 ms** of extra latency while engaged (`ready.stretchLatencyFrames`; Settings → Pitch hold shows it). At exactly 1× (and in varispeed) the stage is bypassed: output is **bit-identical** to the chain without it. Engaging primes the stretcher from the last ~seekLength frames and crossfades 64 ms (equal power); disengaging crossfades back. Rate changes while engaged only retune the transpose — they never reset the window.
- **Memory:** `configure_stretch(channels, sampleRate)` is the only allocating call; the processor makes it in its constructor (its channel count and the context rate are fixed for its life), so `process()` never allocates (`dsp_stretch_golden.cpp` counts `operator new` across engage / retune / disengage / reset). Formats up to 2 ch × 192 kHz or 8 ch × 48 kHz (`DSP_STRETCH_MAX_CHANNEL_HZ`, ≤ 192 kHz) fit `DSP_STRETCH_HEAP_BUDGET` (4.5 MiB; measured peak 3.74 MiB at stereo 192 kHz, ~0.9 MiB at stereo 48 kHz). Above that `configure_stretch` returns 0 and the speed control stays varispeed (Settings: "Unavailable (varispeed)").
- **Listening rooms:** rooms play through native streaming, so guest drift nudges (`syncEngine.ts` ×0.96 / ×1.04 via `engine.nudgeRate`) change only the element's rate; the chain stays at 1× and the stretcher never engages or resets. Drift thresholds are unchanged.
- **Clock:** position stays in media seconds; the 150 ms stretch latency (and the limiter's 5 ms look-ahead while it is on) is in the audible output only, like `outputLatency`. `AudioContextManager.getDspLatency()` returns both for anything that aligns to the audible output.

### DSP rack (listening studio, phases 1–2)

Ordered, bypassable modules between the tone EQ and the limiter: `ReplayGain + pre-amp → pitch hold → EQ → rack → true-peak limiter → volume`. The limiter stays last, so no module can push the output past −1 dBTP. C++ in `src/engine/`: `dsp_graph.h` (order, bypass fades, A/B), `dsp_peq.h` + `dsp_biquad.h` (parametric EQ), `dsp_crossfeed.h`, `dsp_convolver.h`; JS in `src/audio/rack/`, UI in Settings (`components/rack/RackPanel.tsx`).

| Module | What | Limits |
|--------|------|--------|
| Parametric EQ | pre-amp + up to 16 RBJ biquads: peak, low / high shelf (with Q, the AutoEQ / Equalizer APO `LSC` / `HSC` form), low-pass, high-pass, notch; per-band Q and on/off. A change crossfades over a render quantum like the tone EQ | Q 0.025–40, ±24 dB, 5 Hz–40 kHz (clamped below Nyquist) |
| Crossfeed | bs2b (Bauer) for headphones on channels 0/1; presets default 700 Hz / 4.5 dB, Chu Moy 700 / 6, Jan Meier 650 / 9.5 | 300–2000 Hz, 1–15 dB |
| Convolver | uniformly partitioned overlap-save, block 128 (FFT 256), frequency-domain delay line; IR swaps crossfade over 8 blocks; the IR's spectra are prepared on the audio thread 16 partitions per block, so a load never spikes a quantum | 131072 channel-taps: stereo 65536 taps (1.37 s at 48 kHz). Latency 128 frames while on |

- **Bypass and A/B.** Each module has a 20 ms dry/wet fade; a module that is off and settled is not run, so **everything off is bit-exact** and costs nothing. A/B fades every module out and a trim gain in, so the unprocessed signal plays at the processed signal's loudness. Reordering applies at the next quantum (the modules are linear).
- **One preset object.** `RackPreset` (`src/audio/rack/rackPreset.ts`, `version: 1`; `normalizeRackPreset` clamps anything stored or imported) holds the order, the switches and every parameter; `encodeRackPreset` turns it into the worklet's `rack` message, which the processor writes into one settings snapshot (`rack_set_*`, then `rack_commit`) applied as a whole at the next quantum. IRs travel separately (`rackIr`: staged into wasm memory, committed, then prepared on the audio thread).
- **Memory.** `configure_rack(channels, sampleRate)` (worklet constructor, next to `configure_stretch`) is the rack's only allocation: the convolver's 2 IR slots + FDL + staging at 28 bytes per channel-tap, plus the FFT tables and block buffers: `DSP_CONV_HEAP_BUDGET` 3.53 MiB (the rack golden measures 3.52 MiB at 8 channels). The PEQ, crossfeed and dry buffer are ~0.03 MiB of static data. `dsp-chain.wasm` memory went from 6 to **10 MiB** (budget in `scripts/wasm-flags.sh`); growth stays off. The shipped module's static data + stack end at 1.37 MiB; with 4.50 MiB for the stretcher and 3.53 MiB for the rack that is 9.4 MiB, and `tests/dspChainWasm.test.ts` sizes both at their largest formats in one instance.
- **IRs.** WAV (PCM 8/16/24/32-bit, float 32/64, up to 8 channels) is decoded, resampled to the context rate with the `dsp_sinc.h` converter (the converter's half-length of zeros is padded in front so the IR's pre-ringing is kept: magnitude within 0.001 dB), reduced to 1 channel or the processor's channel count, and truncated with a 10 ms raised-cosine fade when longer than the cap (Settings says how much). Graph channel c uses IR channel c mod IR channels. The original is stored; preparation reruns for a new rate or channel count.
- **Where the work runs.** WAV decode, resampling and loudness matching run in `workers/rackWorker.ts` on its own `dsp-chain.wasm` instance (`rackWorkerClient.ts`; inline without `Worker`). The audio thread only copies and processes.
- **Loudness-matched A/B.** `loudnessMatch.ts` runs 6 s of seeded pink noise (stereo, correlation 0.6; 0.5 s warm-up not measured) through a rack on the worker's instance, dry and processed, with the limiter off, and measures both with `program_*` (BS.1770-4 integrated, the #295 meter). The trim is `L(processed) − L(dry)`, clamped to ±24 dB. A preset change while A/B is on re-matches; the old trim plays until the new one is ready.
- **Presets and devices (Dexie v3).** `rackPresets` (named presets) and `impulseResponses` (the decoded original IR as planar float32) are new tables; the current preset per output device is `state` key `rack:device:<sinkId>` (`'default'` for the system device), saved 300 ms after an edit. Switching the output device flushes the old device's preset and loads the new one's; a device with no memory starts with every module off. AutoEQ `ParametricEQ.txt` (`Preamp`, `Filter n: ON PK|LSC|HSC|LP|HP|NO …`, `BW Oct`, comma decimals; more than 16 filters are cut with a note) imports into the parametric EQ and exports back as text.
- **Without the WASM chain** (`?dsp=webaudio`, no AudioWorklet / WebAssembly, an outdated cached module, a load failure) the rack is disabled and Settings states the reason (`AudioContextManager.getRackStatus()`). There is no Web Audio fallback for it.

**Measured** (`npm run test:native`, `npm run test:dsp-golden`, vitest):

| Acceptance | Result | Test |
|-----------|--------|------|
| Each module within 0.1 dB of reference | PEQ: every band type and 16 bands at once vs the cookbook design recomputed in long double, worst **0.00000 dB**; crossfeed direct / crossed vs the bs2b design within 0.1 dB, mono DC at unity | `tests/native/dsp_rack_test.cpp` |
| Partitioned convolution equals direct within 1e-5 | worst **2.8e-7** (stereo, mono, 6 channels, IR lengths off the block grid, odd call sizes, the 65536-tap cap); wasm SIMD path vs direct **1.6e-6** | `dsp_rack_test.cpp`, `dsp_rack_golden.cpp` |
| Zero allocations in process | **0** `operator new` across enable / disable, IR loads and swaps, A/B, reorder, reset | `dsp_rack_test.cpp` |
| Full rack at 96 kHz stereo < 30% of the quantum | 16-band PEQ + crossfeed + 65536-tap stereo IR + tone EQ + ReplayGain + limiter: **149–160 µs mean = 11–12%** of the 1333 µs quantum (p99 25–26%; runs vary), wasm SIMD under node 22 | `dsp_rack_golden.cpp` |
| Everything bypassed is bit-exact | **bit-identical**, before and after modules ran; the wasm ABI scenario's FNV-1a replays through `public/dsp-chain.wasm` | `dsp_rack_test.cpp`, `tests/dspChainWasm.test.ts` |
| An AutoEQ file imports and matches its published curve | Sennheiser HD 650 (AutoEq `ParametricEQ.txt` + its CSV): the imported PEQ's response vs the published `parametric_eq` column, 20 Hz–20 kHz, **max 0.15 dB, mean < 0.03 dB** (the text file rounds Fc / Q / gain to 1–2 decimals); the processed chain end to end in wasm matches too | `tests/rackAutoEq.test.ts`, `tests/rackWasm.test.ts` |
| Without the WASM chain the rack is disabled with a stated reason | `Rack disabled: …` in Settings, controls disabled | `tests/rackPanel.test.tsx`, `tests/audioContextManager.test.ts` |

**Decision record: Signalsmith Linear FFT, not PFFFT.** The convolver needs a real-time-safe FFT (`dsp_fft.h` allocates per size and is not). Signalsmith Linear's `RealFFT<float>` is already pinned for the stretcher (`scripts/dsp-third-party.sh`), so it adds no dependency; PFFFT would be a new vendored C library. Measured in wasm SIMD (`-O3 -msimd128`, node 22, forward + inverse at N = 256): Signalsmith `RealFFT` 4.0–6.8 µs, PFFFT 0.6–0.9 µs (5–8× faster; Signalsmith Linear's own `SIGNALSMITH_USE_PFFFT` backend for `Pow2RealFFT`: 1.3 µs). Round-trip error is the same (3.6e-7). But at block 128 a stereo stream makes two FFT pairs per 128 frames, ~8–13 µs of a 1333 µs quantum at 96 kHz; the rest of the rack's time is the spectral multiply-accumulate over the partitions (the same chain with a 128-tap IR measures 52 µs, with the 65536-tap cap 152 µs). PFFFT would save < 1% of the quantum, and the full rack is already at 11–12%. Revisit if the block shrinks or a non-uniform partitioning makes the FFT dominant: Signalsmith Linear's PFFFT backend is a define plus the vendored library, with no change to the convolver's code if it moves to `Pow2RealFFT`.

### Analysis ring (shared PCM tap)

The `dsp-chain` worklet writes a SharedArrayBuffer tap of post-DSP PCM for analysis consumers. `AnalysisRingReader.readLatest` snapshots the newest frames; `readSince(cursor)` hands a meter every frame once and flags a `gap` when the writer lapped the cursor or reset (seek, stop). Analysis runs on reader threads at UI rate, not in the audio callback. The tap is available when `crossOriginIsolated`; consumers otherwise use the `AnalyserNode`.

**Loudness meter (EBU R128).** `src/audio/loudnessMeter.ts` follows the ring with `readSince` on the main thread (every 100 ms; faster when the ring holds less than three polls, e.g. 8 ch at 192 kHz) and feeds `loudness_push` on the shared main-thread analysis instance of `dsp-chain.wasm` (`dspAnalysisInstance.ts`, also used by `wasmFft.ts`). `src/engine/dsp_loudness.h` is BS.1770-4: the two-biquad K-weighting re-derived at the stream rate (libebur128's constants), channel weights 1.0 / 1.41 surround / LFE excluded, mean square in 100 ms blocks, momentary = last 4 blocks (400 ms), short-term = last 30 (3 s), fixed memory. The audio callback only copies into the ring; it never calls the meter. Lost frames restart the windows (they read `—` until refilled); the meter runs only while Settings shows it, and nothing waits on it. Settings → Output latency shows Momentary / Short-term LUFS. ReplayGain tags stay the gain source; the meter only reports. libebur128 itself is not linked: its short-term mode buffers 3 s × channels of doubles (2.2 MiB at stereo 192 kHz, far more at 8 ch), and a fixed-memory meter on the same filters reads within 3e-8 LU of it.

### A/B tolerance (WASM DSP vs fallback)

| Comparison | Result | Test |
|-----------|--------|------|
| `dsp_chain.h` native golden vs worklet `dsp-chain.wasm` | **Bit-identical.** `npm run test:dsp-golden` prints an FNV-1a hash of its SIMD output (8 bands, 1 kHz / 440 Hz stereo, ReplayGain 2.5 + limiter, odd chunk sizes); the test replays those vectors through `dsp-chain.wasm` and expects the same hash | `tests/dspChainWasm.test.ts`, `tests/native/dsp_simd_golden.cpp` |
| `dsp-chain.wasm` vs analytic `BiquadFilterNode` response, 60 Hz–12 kHz tones, all 5 bands non-zero | **< 0.01 dB** | `tests/dspChainWasm.test.ts` |
| `dsp-chain` worklet vs Chromium `EQChain` (`BiquadFilterNode` × 5), same tones | **< 0.01 dB** (measured ~1e-4 dB) | `tests/browser/dspChain.test.ts` |
| Analysis ring vs worklet output (Chromium `OfflineAudioContext`) | **Bit-exact** frames | `tests/browser/analysisTap.test.ts` |
| Pitch hold at 1.0× vs bypass (and varispeed at any rate) | **Bit-identical** | `tests/native/dsp_stretch_golden.cpp`, `tests/dspChainWasm.test.ts` |
| Pitch hold at 1.25× on a 1250 Hz tone (1 kHz played varispeed) | **1 kHz ± 0.05 Hz**, worst 20 ms residual after a sinusoid fit **< −50 dB** of the tone (measured 999.9965 Hz, −58.1 dB); 1250 Hz left < 0.005. Native golden FNV-1a replayed through `dsp-chain.wasm` | `tests/native/dsp_stretch_golden.cpp`, `tests/dspChainWasm.test.ts` |
| Pitch hold in Chromium (`BufferSourceNode` 1.25× into the chain) | held → original frequency; varispeed → × 1.25 | `tests/browser/dspChain.test.ts` |
| Loudness meter vs EBU Tech 3341 cases 1–2 (−23 / −33 dBFS stereo sine), 44.1–192 kHz | **± 0.1 LU** momentary and short-term | `tests/native/dsp_loudness_test.cpp`, `tests/dspChainWasm.test.ts`, `tests/loudnessMeter.test.ts` |
| Limiter ballistics at 1, 2, 6, 8 channels (step input through `dsp_process`) | attack τ **1.000 ms**, release τ **100.0 ms** at every channel count (acceptance: within 10%) | `tests/native/dsp_limiter_test.cpp` |
| Limiter channel linking (6 channels, one hot; whole, 1-, 7- and 1000-float chunks) | every channel of a frame gets the same gain (relative mismatch ≈ 1e-7, float rounding) | `tests/native/dsp_limiter_test.cpp` |
| Limiter on, all five bands +12 dB, full-scale noise / square / 20 Hz–20 kHz sweep / 50 Hz (stereo 48k, 5.1 44.1k, stereo 96k) | output true peak per ITU-R BS.1770-4 (4×, Annex 2 filter) **≤ −1 dBTP** (measured −1.04). A stricter 8× / 64-tap sinc reading is printed too: full-band white noise up to Nyquist reads up to ~0.3 dB higher there, as it would on any short 4× detector | `tests/native/dsp_limiter_test.cpp` |
| Limiter: worklet vs fallback `DynamicsCompressorNode` | **Not matched.** The fallback is a compressor at ratio 20 with no look-ahead the spec guarantees (Chromium's fixed pre-delay is an implementation detail), no true-peak (inter-sample) detection and no hard ceiling. The WASM limiter is the reference. | — |

Flat EQ, unity ReplayGain and volume with the limiter off are a bit-exact pass-through in the worklet, with no delay. The scalar and SIMD EQ paths are bit-identical with the limiter off and on.

### Multichannel

- `DSP_MAX_CHANNELS = 8`. The worklet follows the destination width, so a 5.1 file on a stereo device is folded down by Web Audio's `'speakers'` mix before the DSP; there is no surround / HRTF Settings UI yet. On a surround device the fallback chain keeps full width too: its limiter is out of the chain while off, and while on it runs one `DynamicsCompressorNode` per channel pair (the node is clamped to 2 channels), split and merged around them (`LimiterNode.ts`). `tests/browser/multichannel.test.ts` plays 5.1 / 7.1 through the engine on both DSP engines.

## AudioContext lifecycle and output (`AudioContextManager`)

`AudioContextManager` constructs the context and is the public API; lifecycle is in
`src/audio/contextLifecycle.ts`, the node graph (dsp-chain or Web Audio fallback) in `audioGraph.ts`,
the rack and analysis taps in `rackTap.ts`.

- **One context, created in the gesture.** The engine calls `unlock()` synchronously from user play commands (play, track click, next / previous), before any network await, so the context is created and resumed inside the gesture (WebKit otherwise starts it `suspended`). `ensureForTrack({ sampleRate, channels })` then reuses it. Volume / EQ / ReplayGain / sink setters, `getAnalyser()` (returns `null` before a graph) and `resume()` never open a graph. No throwaway context is ever opened to test a rate: `isSampleRateAccepted()` asks `AudioContext.isSampleRateSupported` where it exists, and the constructor relaxation below catches the rest.
- **State machine.** `getState()` / `subscribeState()` report `none | running | suspended | interrupted | closed` from the context's `statechange`. `resume()` handles both `suspended` and WebKit's `interrupted` (a call or Siri took the session) and never rejects. The engine reports `setPlaybackActive(status is playing or loading)`. While playback is wanted, a suspended or interrupted context is resumed on `statechange`, on the next `pointerdown` / `pointerup` / `keydown` / `touchend` (installed once, capture + passive), and when the page becomes visible. `navigator.audioSession.type = 'playback'` is set where Safari's Audio Session API exists.
- **Idle suspend.** Paused, stopped or ended for `IDLE_SUSPEND_MS` (10 s), the context is `suspend()`ed: the speaker DSP worklet / biquads, the analyser and the output stop rendering and the iOS audio session is released. The next play resumes it before the backend starts. A gesture alone does not wake an idled context.
- **Constructor fallbacks.** If `new AudioContext(options)` throws, options are relaxed in order: numeric `latencyHint → 'interactive'`, drop `sinkId` (re-applied live via `setSinkId`), drop `renderSizeHint`, drop `sampleRate`. A rejected rate is remembered so later tracks at that rate do not retry. A rejected `renderSizeHint` is not retried either, until the setting changes.
- **Render quantum.** Settings → **Output latency → Render quantum** persists `flac_player_render_size` (`default` = option omitted / 128 frames, `hardware`, `256`, `512`). It is sent as `AudioContextOptions.renderSizeHint` only when `AudioContext.prototype.renderQuantumSize` exists (Chromium). Elsewhere the buttons are disabled. Changing it recreates the graph. Larger quanta mean fewer worklet wakeups per second; the engine processor renders a large quantum in slices of `mixer_max_render` frames. The readout shows the live `renderQuantumSize`.
- **Channels.** `destination.channelCount` follows the track (`max(2, channels)`, capped at `maxChannelCount`), `channelCountMode = 'explicit'`, `'speakers'` interpretation.
- **Output device.** Settings → **Output device** persists `flac_player_output_device` (`{ id, label }`, `''` = default). Uses `navigator.mediaDevices.selectAudioOutput` where present, otherwise an `enumerateDevices()` list, applied with `AudioContext.setSinkId` (Chromium 110+) and passed as `sinkId` to future constructors. Chromium may blank output ids until the page holds a media permission; the list then offers **Show devices…**, which takes a microphone permission, stops the stream at once and lists again. Browsers without `setSinkId` keep the default sink. A rejected device falls back to default with a toast; a context `error` event (device unplugged) falls back to default too, and `sinkchange` refreshes the readout.
- **Both outputs** feed this one graph, so output-device, latency and render-quantum settings apply to either. The engine does not need cross-origin isolation (without it the rings travel over a `MessagePort`).
- **Latency readout.** Settings → **Output latency** shows context rate, `baseLatency`, `outputLatency`, destination channels, and the speaker DSP engine (`useAudioOutputInfo`, polled each second, refreshed on graph recreate).

### Decision record: one context at the device rate

**Status:** adopted in #259 (A8). Supersedes the per-rate rebuild from #194.

**Context.** Until #259 the shared graph was opened at each file's sample rate and rebuilt when the next track's rate differed. Each rebuild closed the context and recreated every node, which replaced the analyser (and so tore down the visualizer's `GPUDevice`, #259 W1), forced the engine to reload the track at `clock.now()`, left an audible gap between mixed-rate tracks, and, with `probeSampleRateSupported`, opened a throwaway context per track (#259 A2).

**What a native-rate context buys.** Less than it seems. A context's `sampleRate` is not the device's: Chromium, Firefox and WebKit resample a context to the output device's rate (none of them switches the hardware rate for a page). So a 44.1 kHz context on a 48 kHz device is converted by the browser's output stage, and the result is bit-exact only when the device already runs at the file's rate. In that case a context opened at the device rate is bit-exact too. A native-rate context therefore only changes *which* resampler runs (the browser's output stage instead of ours), and it runs EQ and analysis at the file rate.

**Options.**

| | Rebuild per file rate (old) | One context at the device rate (chosen) |
|---|---|---|
| Bit-exact when device rate = file rate | yes | yes |
| Resampler when they differ | browser output stage | windowed sinc in the engine worker (engine), media pipeline (native) |
| Mixed-rate queue | gap + graph rebuild + engine reload per change | no rebuild; both outputs stay gapless across rates (the engine sample-exact) |
| Visualizer / analyser | replaced per rate change | stable for the session |
| Contexts per session | one per rate change (+ probes) | one |
| Analyser bin width | varies with the file rate | fixed by the device rate |

**Decision.** One context at the device rate. The stability gains are concrete, and the bit-exact path is unchanged where it ever existed. `?ctxrate=native` keeps the old behavior for listening tests. Revisit if a browser ever lets a page switch the device rate.

**Consequences.** `tests/audioContextManager.test.ts` asserts a 10-track mixed-rate session constructs exactly one context, and the e2e smoke counts every constructed context (closed ones included). Hz-aware analyser bands (#259 A6) still matter: the device rate decides the bin width.

## Switching outputs

`PlaybackEngine.setOutputMode()` destroys the current backend, builds the new one (`createAudioBackend(mode)`) and reloads the loaded track there with `startAt` at the clock position, playing if it was. The preload is handed to the new backend.

## Visualizer interaction

Both outputs reach the same analyser and the same post-DSP analysis ring, so ShaderGUI reads the analyser (~60 fps) and the in-app projectM host gets PCM from the analysis ring (`createProjectMPCMFeed`, `src/utils/projectMBridge.ts`) whichever output plays. Without cross-origin isolation (no ring) the feed falls back to the analyser's time-domain data.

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
- [`TEMPO_AND_KEY.md`](./TEMPO_AND_KEY.md) — beat grids, keys, accuracy, library decision

## Media Session (OS media controls)

`src/hooks/useMediaSession.ts` (wired in `Player.tsx`) adapts the playback controller to
`navigator.mediaSession`: lock-screen metadata/artwork (`cover_url`, else `/icons/icon-*.png`),
hardware/Bluetooth play-pause/next/previous, and OS scrubber seek (only when the backend reports
`capabilities.seek`). Position state is pushed from backend state updates, throttled to ~1 Hz — no
extra rAF loop. Muted playback still reports `playing`. Handlers and metadata are cleared on unmount.

Support: Chromium and Safari are full; Firefox is partial (metadata + play/pause, seek varies).
`setPositionState` is only as accurate as the backend clock.
