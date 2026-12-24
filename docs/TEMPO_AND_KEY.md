# Tempo, beat grid and key

The full pass of the track analysis (`src/workers/trackAnalysisWorker.ts`) measures rhythm and key
from the same decoded PCM as loudness and the waveform, in the same read of the file.

```
PCM ─► dsp_onset.h  mono, ~22 kHz ─► spectral-flux onset envelope (~86 frames/s)
        ├─► dsp_tempo.h  autocorrelation × comb ─► tempo ─► beats (Ellis 2007) ─► constant grid, first downbeat
        └─► dsp_key.h    harmonic pitch classes ─► key profiles ─► key, Camelot code
features_* in dsp-chain.wasm ─► ProgramMeter.features() ─► catalog `analysis` (bpm, beatGrid, key, camelot)
                                                          + `analysisData.beats` (every tracked beat)
```

It is offline code: it allocates once (`dsp_features_configure`, 6.3 MiB, only in the analysis
worker's instance) and never runs in an audio callback, so it uses the repo's own `dsp_fft.h`. It adds about
1 s of CPU to the full pass of a 4-minute stereo track (loudness alone is about as much).

| Field | Meaning |
|---|---|
| `bpm`, `bpmConfidence` | tempo of the beat, two decimals |
| `beatGrid` | `period`, `firstBeat`, `firstDownbeat`, `lastBeat` (seconds), `confidence`, `drift` |
| `key`, `camelot`, `keyConfidence` | `Am`, `8A`, 0..1 |

`drift` means one period does not describe the track: played by hand, tempo changes, a DJ mix. Only
4/4 is modelled. A tempo or key the host sends wins over the measured one; the grid is always measured.

## Accuracy

`tests/native/dsp_features_test.cpp` runs 40 labelled CC0 loops in CI. How they were chosen, the larger
held-out sets and what was fitted on which data are in
[`tests/native/rhythm/README.md`](../tests/native/rhythm/README.md).

| Target (issue) | CC0 loops in the repo | Largest held-out sets |
|---|---|---|
| Tempo ≥ 90 % within ± 2 % | **24 / 24** with octave errors accepted, **21 / 24 (88 %)** without | 94 to 100 % / 79 to 84 % |
| Key ≥ 70 % (MIREX weighted) | **83 %** | 73 % on dance tracks, 59 % on all loops (solo basses, pads) |

So the tempo target is met when half and double time count as right, and **missed when they do not**.
Almost every strict error is 80 against 160 or 87 against 174. That is why a tap can correct it, and why
beat sync and the harmonic suggestions treat half and double time as the same tempo.

On the held-out dance tracks the beat phase is right for 82 % (87 % where the grid's confidence is 0.5 or
more). The **first downbeat is right for 59 %**, the weakest result: the other mixes are still beat on beat,
but not bar on bar.

## Tap tempo

The queue panel shows the playing track's tempo and key and a **Tap tempo** button (four taps or more; a
two-second pause ends the run; playback speed is taken into account). The result is stored on this device only,
in the `trackOverrides` table, so neither a sync nor a new analysis overwrites it.

- Taps within 4 % of the measured tempo, or of half or double of it, choose that metrical level: the exact
  measured value is used and the grid is divided again to match.
- Anything else replaces the BPM. The measured grid does not fit it, so that track is crossfaded, not
  beat-matched.

## Harmonic next

`harmonicMatches` (`src/analysis/musical.ts`): library tracks at most one step away on the Camelot wheel (same
number in the other mode, or ± 1 in the same mode) and within ± 6 % tempo, half and double time folded, closest
first. Already queued tracks are left out.

## Versions

`ANALYZER_VERSION` is 2. Version 1 rows (`ANALYZER_USABLE_VERSION`) keep supplying tags, length, loudness and
waveform until their new full pass; without that, the first start after an update would drop them all and read
the whole library's tags from the host again. Only tracks that would get a full pass anyway (local folders,
the offline cache, played tracks, or everything with "Analyze whole library") get tempo and key.

## Decision record: first-party headers

**Question.** Essentia.js, aubio, or our own code?

| | Licence | Fit |
|---|---|---|
| Essentia.js | AGPL-3.0 | its terms would reach the whole player served to a browser; a second, larger WASM module |
| aubio | GPL-3.0 | same objection for the bundle we ship; tempo but no key; needs its own Emscripten build |
| First-party (`dsp_onset.h`, `dsp_tempo.h`, `dsp_key.h`) | ours | one module, one emsdk pin, fixed memory, native tests beside the other DSP |

**Decision.** First-party. The algorithms are published (Ellis 2007; SuperFlux, Böck & Widmer 2013;
Krumhansl / Temperley key profiles). The cost is accuracy work we own, measured above.
