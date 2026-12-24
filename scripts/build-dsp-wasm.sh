#!/usr/bin/env bash
# Emscripten build of the speaker DSP chain and the playback engine's mixer.
#
#   scripts/build-dsp-wasm.sh    → public/dsp-chain.{js,wasm}
#
# Compiles, through the thin C ABI in src/dsp/dsp_wasm_entry.cpp:
#   src/engine/dsp_chain.h     ReplayGain + pre-amp -> pitch hold (dsp_stretch.h, Signalsmith
#                              Stretch) -> EQ -> rack (dsp_graph.h: dsp_peq.h, dsp_crossfeed.h,
#                              dsp_convolver.h on Signalsmith Linear's FFT) -> true-peak
#                              limiter (dsp_limiter.h) -> volume,
#                              run by src/audio/worklets/dspChainProcessor.js
#   src/engine/dsp_fft.h       the `fft_spectrum` CPU golden (main thread, src/audio/wasmFft.ts)
#   src/engine/dsp_loudness.h  EBU R128 momentary / short-term (main thread, src/audio/loudnessMeter.ts)
#   src/engine/dsp_features.h  tempo, beat grid and key (dsp_onset.h, dsp_tempo.h, dsp_key.h), run
#                              next to the program meter by src/workers/trackAnalysisWorker.ts
#   src/engine/engine_mixer.h  the engine's two-deck mixer (gapless, crossfade, beat sync, varispeed),
#                              run by src/audio/worklets/engineProcessor.ts
#   src/engine/dsp_sinc.h      the windowed-sinc rate converter, run by src/workers/engineWorker.ts
# Each role instantiates its own copy of this one module (src/audio/engine/engineWasm.ts for
# the engine). Third-party headers come pinned from scripts/dsp-third-party.sh. No pthread.
# Flags: profile `standalone-dsp` (scripts/wasm-flags.sh). STANDALONE_WASM keeps export
# names unminified and the import object empty, so the worklets and the worker instantiate
# the raw .wasm synchronously; the MODULARIZE glue is for main-thread / tooling use.
# src/audio/DspChainNode.ts falls back to EQChain / ReplayGainNode when this
# module fails to load.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="$PROJECT_ROOT/public"

PROJECT_ROOT="$PROJECT_ROOT" source "$SCRIPT_DIR/emsdk-env.sh"
PROJECT_ROOT="$PROJECT_ROOT" source "$SCRIPT_DIR/dsp-third-party.sh"
dsp_third_party_fetch

source "$SCRIPT_DIR/wasm-flags.sh"
wasm_profile standalone-dsp

mkdir -p "$OUT_DIR"

# Keep in sync with dsp_wasm_entry.cpp (EMSCRIPTEN_KEEPALIVE) and the export
# typedefs in dspChainProcessor.js / wasmFft.ts / loudnessMeter.ts / src/analysis/programMeter.ts (features_*) /
# src/audio/engine/dspWasm.ts (mixer_*, converter_*) / src/audio/rack/rackWasm.ts (rack_*).
EXPORTS='["_scratch_ptr","_scratch_floats","_set_eq_band","_set_replaygain","_request_reset","_process","_set_playback_rate","_configure_stretch","_stretch_engaged","_limiter_latency_frames","_fft_out_ptr","_fft_lines_ptr","_fft_spectrum","_loudness_reset","_loudness_push","_loudness_momentary","_loudness_short_term","_program_reset","_program_push","_program_integrated","_program_range","_program_true_peak","_program_sample_peak","_program_bins","_program_block_counts_ptr","_program_block_energy_ptr","_features_configure","_features_push","_features_finish","_features_beats","_features_beats_ptr","_mixer_configure","_mixer_deck_reset","_mixer_window_space","_mixer_window_ptr","_mixer_window_commit","_mixer_deck_status","_mixer_start","_mixer_stop","_mixer_queue","_mixer_queue_beats","_mixer_unqueue","_mixer_set_rate","_mixer_render","_mixer_out_ptr","_mixer_max_render","_mixer_events_ptr","_mixer_clear_events","_mixer_position","_mixer_play_deck","_mixer_started","_mixer_underruns","_mixer_underrun_frames","_converter_reset","_converter_half_taps","_converter_space","_converter_write_ptr","_converter_commit","_converter_end","_converter_pull","_configure_rack","_rack_block_frames","_rack_latency_frames","_rack_active","_rack_set_module","_rack_set_peq","_rack_set_peq_band","_rack_set_crossfeed","_rack_set_convolver","_rack_set_ab","_rack_commit","_rack_ir_stage","_rack_ir_commit","_rack_ir_pending","_rack_ir_loaded","_rack_ir_max_frames"]'

echo "Compiling dsp_chain.h -> $OUT_DIR/dsp-chain.js"
em++ \
  "$PROJECT_ROOT/src/dsp/dsp_wasm_entry.cpp" \
  "${DSP_THIRD_PARTY_INCLUDES[@]}" \
  "${WASM_FLAGS[@]}" \
  -s EXPORTED_FUNCTIONS="$EXPORTS" \
  -s EXPORT_NAME="createDspChainModule" \
  -o "$OUT_DIR/dsp-chain.js"
ls -lh "$OUT_DIR"/dsp-chain.*

"$SCRIPT_DIR/dsp-source-hash.sh" > "$OUT_DIR/dsp-source.sha256"
echo "DSP chain WASM build finished."
