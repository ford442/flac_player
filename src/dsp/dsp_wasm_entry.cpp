// Thin C exports over src/engine/dsp_chain.h for the AudioWorklet DSP module
// (public/dsp-chain.{js,wasm}, built by scripts/build-dsp-wasm.sh), plus the
// src/engine/dsp_fft.h spectrum and src/engine/dsp_loudness.h meter for main-thread
// analysis instances (src/audio/wasmFft.ts, src/audio/loudnessMeter.ts), and
// the buffered engine (#294): the two-deck mixer of src/engine/engine_mixer.h
// (mixer_*, engine processor worklet) and the fixed-ratio sinc converter of
// src/engine/dsp_sinc.h (converter_*, engine worker).
//
// ReplayGain + pre-amp -> pitch hold -> EQ -> rack (src/engine/dsp_graph.h:
// parametric EQ, crossfeed, convolution; rack_*) -> true-peak limiter -> volume
// for every backend. No pthread; each instance has one calling thread, so the
// atomics in DspParams are uncontended. An instance has one role: the speaker
// chain worklet (process, stretch), a main-thread analysis instance
// (fft_spectrum, loudness_*), the track analysis worker (program_*, features_*: the
// rhythm and key analysis of src/engine/dsp_features.h), the engine processor's mixer
// (mixer_*), the engine worker's converters (converter_*), or the rack worker (src/workers/rackWorker.ts:
// converter_* to resample impulse responses, process + program_* to loudness-match A/B). One module keeps dsp_chain.h
// compiled once; a role's statics are idle in the others.

#include <emscripten/emscripten.h>
#include "../engine/dsp_chain.h"
#include "../engine/dsp_features.h"
#include "../engine/dsp_fft.h"
#include "../engine/dsp_loudness.h"
#include "../engine/engine_mixer.h"

// One render quantum is 128 frames today; renderSizeHint may raise it. 4096
// frames x 8 channels covers any quantum the worklet will see.
constexpr int DSP_WASM_SCRATCH_FLOATS = 4096 * DSP_MAX_CHANNELS;
alignas(16) static float g_scratch[DSP_WASM_SCRATCH_FLOATS];
alignas(16) static float g_fftOut[DSP_FFT_MAX_BINS];

extern "C" {

/** Interleaved f32 scratch the worklet fills before calling process(). */
EMSCRIPTEN_KEEPALIVE
float* scratch_ptr() { return g_scratch; }

EMSCRIPTEN_KEEPALIVE
int scratch_floats() { return DSP_WASM_SCRATCH_FLOATS; }

EMSCRIPTEN_KEEPALIVE
void set_eq_band(int index, int type, float freq, float q, float gainDb) {
    dsp_set_eq_band(index, type, freq, q, gainDb);
}

/** ReplayGain with pre-amp (linear, ramped) and the limiter switch (crossfaded). */
EMSCRIPTEN_KEEPALIVE
void set_replaygain(float linear, int limiterEnabled) {
    dsp_set_replaygain(linear, limiterEnabled);
}

EMSCRIPTEN_KEEPALIVE
void request_reset() { dsp_request_reset(); }

/**
 * Varispeed rate of the source and whether the chain holds the pitch
 * (dsp_set_playback_rate). Cheap; never resets the stretch window.
 */
EMSCRIPTEN_KEEPALIVE
void set_playback_rate(float rate, int preservePitch) { dsp_set_playback_rate(rate, preservePitch); }

/**
 * Size the pitch-hold stretcher for the processor's fixed format. The only
 * call that allocates: the worklet makes it from its constructor, never from
 * process(). Returns the stretch latency in frames, 0 when pitch hold is
 * unavailable at this format (dsp_stretch.h DSP_STRETCH_MAX_CHANNEL_HZ).
 */
EMSCRIPTEN_KEEPALIVE
int configure_stretch(int channels, int sampleRate) {
    return dsp_stretch_configure(g_dspStretch, channels, sampleRate);
}

/**
 * Delay the true-peak limiter (dsp_limiter.h) adds at `sampleRate` while it is
 * on, in frames (look-ahead + detector lag); 0 while off. Pure: the worklet
 * reports it next to the stretch latency from its constructor.
 */
EMSCRIPTEN_KEEPALIVE
int limiter_latency_frames(int sampleRate) { return dsp_limiter_latency_frames(sampleRate); }

// --- DSP rack (src/engine/dsp_graph.h) ------------------------------------------
// The C side of the versioned preset object (src/audio/rack/rackPreset.ts): the
// worklet calls the setters for one preset, then rack_commit(); the next quantum
// applies the whole snapshot. Impulse responses arrive through rack_ir_stage().

/**
 * Size the rack for the processor's fixed format. With configure_stretch, the only
 * calls that allocate (the convolver's IR slots, delay line and staging, 28 bytes per
 * channel-tap); the worklet makes it from its constructor. Returns the IR taps per
 * channel the convolver holds.
 */
EMSCRIPTEN_KEEPALIVE
int configure_rack(int channels, int sampleRate) { return dsp_rack_configure(g_dspRack, channels, sampleRate); }

/** Frames the convolver delays the output while it runs (its block). */
EMSCRIPTEN_KEEPALIVE
int rack_block_frames() { return DSP_CONV_BLOCK; }

/** Frames the rack delays the output right now. */
EMSCRIPTEN_KEEPALIVE
int rack_latency_frames() { return dsp_rack_latency_frames(g_dspRack); }

/** 1 while some module runs or the A/B trim is not unity. */
EMSCRIPTEN_KEEPALIVE
int rack_active() { return dsp_rack_active(g_dspRack) ? 1 : 0; }

/** Module `module` (DspRackModule) runs at `position` of the order, on or off. */
EMSCRIPTEN_KEEPALIVE
void rack_set_module(int position, int module, int enabled) {
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    if (position >= 0 && position < DSP_RACK_MODULES) s.order[position] = module;
    if (module >= 0 && module < DSP_RACK_MODULES) s.enabled[module] = enabled != 0;
}

/** Parametric EQ: band count (<= 16) and pre-amp (dB). */
EMSCRIPTEN_KEEPALIVE
void rack_set_peq(int count, double preampDb) {
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.peqCount = std::max(0, std::min(count, DSP_PEQ_MAX_BANDS));
    s.peqPreampDb = preampDb;
}

/** One band: DspPeqType, Hz, Q, dB (ignored by low-pass, high-pass and notch), on / off. */
EMSCRIPTEN_KEEPALIVE
void rack_set_peq_band(int index, int type, double freq, double q, double gainDb, int enabled) {
    if (index < 0 || index >= DSP_PEQ_MAX_BANDS) return;
    const int t = type >= 0 && type < DSP_PEQ_TYPE_COUNT ? type : DSP_PEQ_PEAK;
    dsp_rack_settings(g_dspRack).peq[index] = DspPeqBand{t, freq, q, gainDb, enabled != 0};
}

/** Crossfeed cut frequency (300..2000 Hz) and feed level (1..15 dB). */
EMSCRIPTEN_KEEPALIVE
void rack_set_crossfeed(double cutHz, double feedDb) {
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.crossfeedHz = cutHz;
    s.crossfeedFeedDb = feedDb;
}

/** Convolver output gain (dB). */
EMSCRIPTEN_KEEPALIVE
void rack_set_convolver(double gainDb) { dsp_rack_settings(g_dspRack).convolverGainDb = gainDb; }

/** A/B: bypass every module and play the trim gain (dB) instead. */
EMSCRIPTEN_KEEPALIVE
void rack_set_ab(int bypass, double trimDb) {
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.ab = bypass != 0;
    s.abTrimDb = trimDb;
}

/** Apply the settings written since the last commit, as one snapshot, at the next quantum. */
EMSCRIPTEN_KEEPALIVE
void rack_commit() { dsp_rack_commit(g_dspRack); }

/**
 * Where to write the next impulse response: planar f32, `channels` x `frames` (1 channel,
 * or up to the processor's). 0 when it does not fit (rack_ir_max_frames). Call
 * rack_ir_commit() after writing; the audio thread prepares it over the next blocks and
 * crossfades from the previous IR.
 */
EMSCRIPTEN_KEEPALIVE
float* rack_ir_stage(int channels, int frames) { return dsp_conv_stage(g_dspRack.conv, channels, frames); }

EMSCRIPTEN_KEEPALIVE
void rack_ir_commit() { dsp_conv_commit(g_dspRack.conv); }

/** 1 while a committed IR is still being prepared. */
EMSCRIPTEN_KEEPALIVE
int rack_ir_pending() { return dsp_conv_pending(g_dspRack.conv) ? 1 : 0; }

/** 1 once an IR is loaded. */
EMSCRIPTEN_KEEPALIVE
int rack_ir_loaded() { return dsp_conv_has_ir(g_dspRack.conv) ? 1 : 0; }

/** IR taps per channel the configured convolver holds (0 before configure_rack). */
EMSCRIPTEN_KEEPALIVE
int rack_ir_max_frames() { return g_dspRack.configured ? g_dspRack.maxIrFrames : 0; }

/** 1 while the stretched signal is (part of) the output. */
EMSCRIPTEN_KEEPALIVE
int stretch_engaged() { return dsp_stretch_engaged(g_dspStretch) ? 1 : 0; }

/** dsp_process() on the first `numFloats` of scratch (interleaved, in place). */
EMSCRIPTEN_KEEPALIVE
void process(int numFloats, int channels, int sampleRate, float volume) {
    if (numFloats > DSP_WASM_SCRATCH_FLOATS) numFloats = DSP_WASM_SCRATCH_FLOATS;
    dsp_process(g_scratch, numFloats, channels, sampleRate, volume);
}

/** `fft_spectrum` HUD bins written by fft_spectrum() (DSP_FFT_MAX_BINS floats). */
EMSCRIPTEN_KEEPALIVE
float* fft_out_ptr() { return g_fftOut; }

/** N/2 normalized magnitude lines from the last fft_spectrum() call. */
EMSCRIPTEN_KEEPALIVE
float* fft_lines_ptr() { return g_dspFft.lines; }

/**
 * dsp_fft_spectrum() over the first `numFloats` of scratch (interleaved,
 * read-only). Writes `bins` (clamped 1..4096, default 64) to fft_out_ptr() and
 * returns the effective FFT size. `simd` = 0 forces the scalar stages (golden test).
 * Main-thread analysis instances only — never the worklet instance mid-quantum.
 */
EMSCRIPTEN_KEEPALIVE
int fft_spectrum(int numFloats, int channels, int fftSize, int bins, int simd) {
    if (numFloats > DSP_WASM_SCRATCH_FLOATS) numFloats = DSP_WASM_SCRATCH_FLOATS;
    if (numFloats < 0) numFloats = 0;
    return dsp_fft_spectrum(g_scratch, numFloats, channels, fftSize, g_fftOut,
                            dsp_fft_clamp_bins(bins, 64), simd != 0);
}

static DspLoudness g_loudness;

/** Start a loudness measurement (clears history) for this interleave and rate. */
EMSCRIPTEN_KEEPALIVE
void loudness_reset(int channels, int sampleRate) { dsp_loudness_reset(g_loudness, channels, sampleRate); }

/** Feed the first `numFloats` of scratch (interleaved, read-only) to the meter. */
EMSCRIPTEN_KEEPALIVE
void loudness_push(int numFloats) {
    if (numFloats > DSP_WASM_SCRATCH_FLOATS) numFloats = DSP_WASM_SCRATCH_FLOATS;
    if (numFloats > 0) dsp_loudness_push(g_loudness, g_scratch, numFloats);
}

/** Momentary loudness (400 ms), LUFS; NaN until 400 ms arrived, -Infinity for silence. */
EMSCRIPTEN_KEEPALIVE
double loudness_momentary() { return dsp_loudness_momentary(g_loudness); }

/** Short-term loudness (3 s), LUFS; NaN until 3 s arrived, -Infinity for silence. */
EMSCRIPTEN_KEEPALIVE
double loudness_short_term() { return dsp_loudness_short_term(g_loudness); }

// Whole-file measurement for the track analysis worker (src/analysis/programMeter.ts):
// gated integrated loudness, loudness range, sample and true peak. Its two histograms
// are 0.12 MiB of static data in every instance (see the memory budget at the end).
static DspLoudnessProgram g_program;

/** Start measuring a file with this interleave and rate. */
EMSCRIPTEN_KEEPALIVE
void program_reset(int channels, int sampleRate) { dsp_program_reset(g_program, channels, sampleRate); }

/** Feed the first `numFloats` of scratch (interleaved, read-only). */
EMSCRIPTEN_KEEPALIVE
void program_push(int numFloats) {
    if (numFloats > DSP_WASM_SCRATCH_FLOATS) numFloats = DSP_WASM_SCRATCH_FLOATS;
    if (numFloats > 0) dsp_program_push(g_program, g_scratch, numFloats);
}

/** BS.1770-4 gated integrated loudness, LUFS; -Infinity when nothing passes the absolute gate. */
EMSCRIPTEN_KEEPALIVE
double program_integrated() { return dsp_program_integrated(g_program); }

/** EBU Tech 3342 loudness range, LU. */
EMSCRIPTEN_KEEPALIVE
double program_range() { return dsp_program_range(g_program); }

/** True peak (linear, 4x / 2x oversampled like libebur128). */
EMSCRIPTEN_KEEPALIVE
double program_true_peak() { return dsp_program_true_peak(g_program); }

/** Sample peak (linear). */
EMSCRIPTEN_KEEPALIVE
double program_sample_peak() { return dsp_program_sample_peak(g_program); }

/** Gating-block histogram: DSP_PROGRAM_BINS bins of DSP_PROGRAM_BIN_LU from DSP_PROGRAM_MIN_LUFS. */
EMSCRIPTEN_KEEPALIVE
int program_bins() { return DSP_PROGRAM_BINS; }

/** u32 block count per bin (album loudness merges these across tracks). */
EMSCRIPTEN_KEEPALIVE
uint32_t* program_block_counts_ptr() { return g_program.blocks.count; }

/** f64 sum of the blocks' energies per bin. */
EMSCRIPTEN_KEEPALIVE
double* program_block_energy_ptr() { return g_program.blocks.energy; }

// Tempo, beat grid and key of a file for the track analysis worker (src/analysis/programMeter.ts).
static DspFeatures* g_features = nullptr;
static double g_featureResult[16];

/**
 * Start a file. The first call allocates (DSP_FEATURES_HEAP_BUDGET, once); 0 when it
 * cannot, as in an instance that already sized the stretcher and the rack.
 */
EMSCRIPTEN_KEEPALIVE
int features_configure(int channels, int sampleRate) {
    return dsp_features_configure(g_features, channels, sampleRate) ? 1 : 0;
}

/** Feed the first `numFloats` of scratch (interleaved, read-only): the same PCM as program_push. */
EMSCRIPTEN_KEEPALIVE
void features_push(int numFloats) {
    if (numFloats > DSP_WASM_SCRATCH_FLOATS) numFloats = DSP_WASM_SCRATCH_FLOATS;
    if (g_features != nullptr && numFloats > 0) dsp_features_push(*g_features, g_scratch, numFloats);
}

/**
 * Analyse what was pushed. Returns 16 doubles: tempo found, BPM, confidence, grid
 * confidence, beat period, first beat, first downbeat, last beat (seconds), drift, key
 * found, tonic (0 = C), minor, Camelot number, key confidence, tuning (cents), 0.
 */
EMSCRIPTEN_KEEPALIVE
double* features_finish() {
    for (double& v : g_featureResult) v = 0.0;
    if (g_features == nullptr) return g_featureResult;
    dsp_features_finish(*g_features);
    const DspTempo& t = g_features->tempo;
    const DspKey& k = g_features->key;
    if (t.found) {
        const double tempo[9] = {1.0, t.bpm, t.confidence, t.gridConfidence, t.period, t.firstBeat, t.firstDownbeat, t.lastBeat, t.drift ? 1.0 : 0.0};
        std::copy_n(tempo, 9, g_featureResult);
    }
    if (k.found) {
        const double key[6] = {1.0, (double)k.tonic, k.minor ? 1.0 : 0.0, (double)dsp_key_camelot(k.tonic, k.minor), k.confidence, k.tuningCents};
        std::copy_n(key, 6, g_featureResult + 9);
    }
    return g_featureResult;
}

/** Tracked beats of the last features_finish(), and their times (f32, seconds). */
EMSCRIPTEN_KEEPALIVE
int features_beats() { return g_features != nullptr ? g_features->tempo.beats : 0; }

EMSCRIPTEN_KEEPALIVE
float* features_beats_ptr() { return g_features != nullptr ? g_features->tempo.beat : nullptr; }

// --- engine mixer (src/engine/engine_mixer.h) -------------------------------------

static EngineMixer g_mixer;

/** Output width, context rate and the frames a deck needs before it may start. */
EMSCRIPTEN_KEEPALIVE
void mixer_configure(int width, int sampleRate, int primeFrames) { engine_mix_configure(g_mixer, width, sampleRate, primeFrames); }

/** New stream on `deck` (load or seek) at deck-local frame `origin`. */
EMSCRIPTEN_KEEPALIVE
void mixer_deck_reset(int deck, int channels, double origin) { engine_mix_deck_reset(g_mixer, deck, channels, origin); }

/** Frames the deck window takes now (compacts it); then write at mixer_window_ptr. */
EMSCRIPTEN_KEEPALIVE
int mixer_window_space(int deck) { return engine_mix_window_space(g_mixer, deck); }

EMSCRIPTEN_KEEPALIVE
float* mixer_window_ptr(int deck) { return engine_mix_window_write_ptr(g_mixer, deck); }

EMSCRIPTEN_KEEPALIVE
void mixer_window_commit(int deck, int frames) { engine_mix_window_commit(g_mixer, deck, frames); }

/** Frames left in the deck's ring after the top-up, and whether its writer finished. */
EMSCRIPTEN_KEEPALIVE
void mixer_deck_status(int deck, double ringFrames, int ended) { engine_mix_deck_status(g_mixer, deck, ringFrames, ended); }

EMSCRIPTEN_KEEPALIVE
void mixer_start(int deck) { engine_mix_start(g_mixer, deck); }

EMSCRIPTEN_KEEPALIVE
void mixer_stop() { engine_mix_stop(g_mixer); }

/** `deck` follows the current one; fadeFrames 0 = gapless. */
EMSCRIPTEN_KEEPALIVE
void mixer_queue(int deck, int fadeFrames) { engine_mix_queue(g_mixer, deck, fadeFrames); }

/**
 * `deck` comes in on the beat: at the current deck's position `startAt` (or whole
 * `barFrames` later, up to `lastStartAt`), at `rate` for `fadeFrames`, back to 1x within
 * `glideFrames`. `fallbackFade` as mixer_queue's fadeFrames when that cannot be.
 */
EMSCRIPTEN_KEEPALIVE
void mixer_queue_beats(int deck, int fallbackFade, double startAt, double barFrames, double lastStartAt, int fadeFrames,
                       int glideFrames, double rate) {
    engine_mix_queue_beats(g_mixer, deck, fallbackFade, startAt, barFrames, lastStartAt, fadeFrames, glideFrames, rate);
}

EMSCRIPTEN_KEEPALIVE
void mixer_unqueue() { engine_mix_unqueue(g_mixer); }

EMSCRIPTEN_KEEPALIVE
void mixer_set_rate(double rate) { engine_mix_set_rate(g_mixer, rate); }

/** Render up to ENGINE_MIX_MAX_RENDER frames into mixer_out_ptr; returns the pending event count. */
EMSCRIPTEN_KEEPALIVE
int mixer_render(int frames) {
    engine_mix_render(g_mixer, frames);
    return g_mixer.eventCount;
}

EMSCRIPTEN_KEEPALIVE
float* mixer_out_ptr() { return g_mixer.out; }

EMSCRIPTEN_KEEPALIVE
int mixer_max_render() { return ENGINE_MIX_MAX_RENDER; }

/** int32 {type, deck, offset, aux} records, mixer_render's count of them. */
EMSCRIPTEN_KEEPALIVE
int32_t* mixer_events_ptr() { return &g_mixer.events[0].type; }

EMSCRIPTEN_KEEPALIVE
void mixer_clear_events() { engine_mix_clear_events(g_mixer); }

/** Deck-local playhead, frames at the context rate. */
EMSCRIPTEN_KEEPALIVE
double mixer_position() { return engine_mix_position(g_mixer); }

EMSCRIPTEN_KEEPALIVE
int mixer_play_deck() { return g_mixer.playDeck; }

EMSCRIPTEN_KEEPALIVE
int mixer_started() { return g_mixer.started ? 1 : 0; }

EMSCRIPTEN_KEEPALIVE
int mixer_underruns() { return static_cast<int>(g_mixer.underruns); }

EMSCRIPTEN_KEEPALIVE
double mixer_underrun_frames() { return g_mixer.underrunFrames; }

// --- fixed-ratio converter (src/engine/dsp_sinc.h), one slot per engine deck ---------

static DspSincConverter g_converters[2];

static DspSincConverter& converter_at(int slot) { return g_converters[slot == 1 ? 1 : 0]; }

/** New stream; the first `preroll` frames pushed are history before index 0 (a seek). */
EMSCRIPTEN_KEEPALIVE
int converter_reset(int slot, int channels, int inRate, int outRate, int preroll) {
    DspSincConverter& c = converter_at(slot);
    dsp_sinc_converter_reset(c, channels, inRate, outRate, preroll);
    return static_cast<int>(-c.bufStart);
}

/** Taps each side for the slot's ratio (the pre-roll a seek should push). */
EMSCRIPTEN_KEEPALIVE
int converter_half_taps(int slot) { return converter_at(slot).half; }

EMSCRIPTEN_KEEPALIVE
int converter_space(int slot) { return dsp_sinc_converter_space(converter_at(slot)); }

EMSCRIPTEN_KEEPALIVE
float* converter_write_ptr(int slot) { return dsp_sinc_converter_write_ptr(converter_at(slot)); }

EMSCRIPTEN_KEEPALIVE
void converter_commit(int slot, int frames) { dsp_sinc_converter_commit(converter_at(slot), frames); }

EMSCRIPTEN_KEEPALIVE
void converter_end(int slot) { dsp_sinc_converter_end(converter_at(slot)); }

/** Up to `maxFrames` output frames into scratch (interleaved); returns the count. */
EMSCRIPTEN_KEEPALIVE
int converter_pull(int slot, int maxFrames) {
    DspSincConverter& c = converter_at(slot);
    const int cap = DSP_WASM_SCRATCH_FLOATS / std::max(1, c.channels);
    return dsp_sinc_converter_pull(c, g_scratch, std::max(0, std::min(maxFrames, cap)));
}

}

// --- memory budget (scripts/wasm-flags.sh standalone-dsp) ---------------------------
// The module's memory is fixed (growth off): static data, the stack and the heap users of
// one role must all fit. A budget that does not is a compile error here.

#if !defined(DSP_WASM_MEMORY_BYTES) || !defined(DSP_WASM_STACK_BYTES)
#error "compile with the standalone-dsp profile (scripts/wasm-flags.sh)"
#endif

/** Static data (BSS, tables, constants); the shipped module uses about 1340 KiB. */
constexpr size_t DSP_WASM_STATIC_BUDGET = (size_t)1408 * 1024;

// The large static objects. What they leave of the budget is for constants and libc.
static_assert(sizeof g_scratch + sizeof g_fftOut + sizeof g_dspParams + sizeof g_dspState + sizeof g_dspFft
                      + sizeof g_dspRack + sizeof g_dspLimiter + sizeof g_dspSincTable + sizeof g_dspStretch
                      + sizeof g_loudness + sizeof g_program + sizeof g_mixer + sizeof g_converters
                  <= DSP_WASM_STATIC_BUDGET,
              "static data is over DSP_WASM_STATIC_BUDGET");
static_assert(DSP_WASM_STATIC_BUDGET + DSP_WASM_STACK_BYTES + DSP_STRETCH_HEAP_BUDGET + DSP_CONV_HEAP_BUDGET
                  <= DSP_WASM_MEMORY_BYTES,
              "static data, stack and heap budgets exceed the module's fixed memory");
// The analysis worker's instance never sizes the stretcher or the rack: its heap is this instead.
static_assert(DSP_WASM_STATIC_BUDGET + DSP_WASM_STACK_BYTES + DSP_FEATURES_HEAP_BUDGET <= DSP_WASM_MEMORY_BYTES,
              "the rhythm and key analysis does not fit the module's fixed memory");
