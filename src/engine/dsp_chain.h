#pragma once
// Speaker-path DSP for every backend, in this order:
//
//   ReplayGain + pre-amp -> pitch hold (dsp_stretch.h) -> EQ -> rack (dsp_graph.h)
//     -> limiter (dsp_limiter.h) -> volume
//
// The rack holds the parametric EQ, crossfeed and convolution modules, in a
// user-chosen order; with every module off it is skipped (bit-exact).
//
// compiled into public/dsp-chain.wasm and run by the `dsp-chain` AudioWorklet on
// the shared graph (src/dsp/dsp_wasm_entry.cpp). Both outputs (the engine and
// native streaming) play into that graph, so this is the one build.
//
// The limiter sits after the EQ so EQ boosts cannot push the output past its
// ceiling, and before the volume so turning the volume down lowers the level
// instead of only reducing gain reduction.
//
// Mirrors the Web Audio fallback in AudioContextManager.ts (ReplayGain GainNode
// -> EQChain -> LimiterNode (DynamicsCompressorNode) -> master Gain) so both paths
// honour the same EQ / loudness settings and stage order. The fallback has no
// pitch hold (without this module the speed control is varispeed), no
// look-ahead and no true-peak detection.
// The tone EQ's biquads (dsp_biquad.h) follow the Web Audio spec (RBJ cookbook;
// shelves use S = 1 and ignore Q, exactly like BiquadFilterNode). Band layout is pushed from JS
// (DEFAULT_EQ_BANDS) so there is one source of truth for frequencies and Q.
//
// Parameter changes never step: ReplayGain and volume ramp linearly over
// DSP_RAMP_FRAMES (one render quantum), and new EQ coefficients are crossfaded
// with the old filters over the same span (both run in parallel meanwhile). The
// limiter crossfades its on/off switch the same way. A reset (seek, new stream,
// format change) snaps everything to its target.
//
// Threading: setters and dsp_process() both run on the worklet's audio thread
// (the atomics are uncontended); dsp_process() recomputes coefficients when the
// version or stream format changes, and never allocates (the stretcher and the
// rack's convolver are sized by dsp_stretch_configure() / dsp_rack_configure()
// before the first quantum, the limiter is static).

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>

#include "dsp_biquad.h"
#include "dsp_common.h"
#include "dsp_graph.h"
#include "dsp_limiter.h"
#include "dsp_stretch.h"

constexpr int DSP_EQ_MAX_BANDS = 8;
static_assert(DSP_LIMITER_MAX_CHANNELS >= DSP_MAX_CHANNELS, "limiter must take every channel");

struct DspParams {
    std::atomic<int> type[DSP_EQ_MAX_BANDS];
    std::atomic<float> freq[DSP_EQ_MAX_BANDS];
    std::atomic<float> q[DSP_EQ_MAX_BANDS];
    std::atomic<float> gainDb[DSP_EQ_MAX_BANDS];
    std::atomic<int> bandCount{0};
    /** ReplayGain with pre-amp, linear (one value: JS combines them). */
    std::atomic<float> replayGain{1.0f};
    /** True-peak limiter (dsp_limiter.h) on/off. */
    std::atomic<int> limiter{0};
    /** Varispeed rate of the source feeding the chain (0.25..4). */
    std::atomic<float> playbackRate{1.0f};
    /** Hold the original pitch at playbackRate (dsp_stretch.h); 0 = varispeed. */
    std::atomic<int> preservePitch{1};
    std::atomic<uint32_t> version{1};
    std::atomic<uint32_t> resetVersion{0};

    DspParams() {
        for (int i = 0; i < DSP_EQ_MAX_BANDS; ++i) {
            type[i].store(DSP_EQ_PEAKING);
            freq[i].store(1000.0f);
            q[i].store(1.0f);
            gainDb[i].store(0.0f);
        }
    }
};

struct DspState {
    /** The tone EQ (DEFAULT_EQ_BANDS, Web Audio designs). */
    DspBiquadBank<DSP_EQ_MAX_BANDS> eq;
    DspRamp preGain;      // ReplayGain + pre-amp
    DspRamp volume;
    uint32_t appliedVersion = 0;
    uint32_t appliedResetVersion = 0;
    int sampleRate = 0;
    int channels = 0;
    int channelPos = 0; // interleave position carried across callbacks
};

inline DspParams g_dspParams;
inline DspState g_dspState;

inline void dsp_set_eq_band(int index, int type, float freq, float q, float gainDb) {
    if (index < 0 || index >= DSP_EQ_MAX_BANDS) return;
    g_dspParams.type[index].store(type);
    g_dspParams.freq[index].store(freq);
    g_dspParams.q[index].store(q);
    g_dspParams.gainDb[index].store(std::max(-12.0f, std::min(12.0f, gainDb)));
    int count = g_dspParams.bandCount.load();
    if (index + 1 > count) g_dspParams.bandCount.store(index + 1);
    g_dspParams.version.fetch_add(1);
}

inline void dsp_set_replaygain(float linear, int limiterEnabled) {
    g_dspParams.replayGain.store(std::max(0.0f, linear));
    g_dspParams.limiter.store(limiterEnabled ? 1 : 0);
}

/**
 * The source plays at `rate` (varispeed). With `preservePitch` the chain
 * transposes by 1/rate so only the tempo changes. Rate changes never reset the
 * stretch window. Clamped to 0.25..4 like useAudioSettings.ts.
 */
inline void dsp_set_playback_rate(float rate, int preservePitch) {
    if (!(rate > 0.0f) || !std::isfinite(rate)) rate = 1.0f;
    g_dspParams.playbackRate.store(std::max(0.25f, std::min(4.0f, rate)));
    g_dspParams.preservePitch.store(preservePitch ? 1 : 0);
}

/** Clear filter/rack/limiter/stretch history and snap gain ramps (seek, stop, new stream). Safe from any thread. */
inline void dsp_request_reset() {
    g_dspParams.resetVersion.fetch_add(1);
}

inline void dsp_refresh(DspState& s, int channels, int sampleRate, float volume) {
    const uint32_t version = g_dspParams.version.load();
    const uint32_t resetVersion = g_dspParams.resetVersion.load();
    const bool formatChanged = s.sampleRate != sampleRate || s.channels != channels;
    const double preGain = g_dspParams.replayGain.load();

    dsp_limiter_set_enabled(g_dspLimiter, g_dspParams.limiter.load() != 0);

    if (formatChanged || resetVersion != s.appliedResetVersion) {
        dsp_bank_clear(s.eq);
        s.channelPos = 0;
        s.appliedResetVersion = resetVersion;
        dsp_stretch_reset(g_dspStretch);
        dsp_rack_reset(g_dspRack);
        if (formatChanged) dsp_limiter_configure(g_dspLimiter, channels, sampleRate);
        else dsp_limiter_reset(g_dspLimiter);
        dsp_ramp_snap(s.preGain, preGain);
        dsp_ramp_snap(s.volume, volume);
    } else {
        dsp_ramp_set(s.preGain, preGain);
        dsp_ramp_set(s.volume, volume);
    }

    if (formatChanged || version != s.appliedVersion) {
        DspBiquadCoeffs next[DSP_EQ_MAX_BANDS];
        bool nextActive[DSP_EQ_MAX_BANDS] = {};
        const int nextBands = std::min(g_dspParams.bandCount.load(), DSP_EQ_MAX_BANDS);
        for (int b = 0; b < nextBands; ++b) {
            const float gain = g_dspParams.gainDb[b].load();
            // 0 dB peaking/shelf is an identity filter; skip it and keep its history clean.
            nextActive[b] = std::fabs(gain) > 1e-3f;
            next[b] = dsp_biquad_coeffs(
                g_dspParams.type[b].load(),
                g_dspParams.freq[b].load(),
                g_dspParams.q[b].load(),
                gain,
                (double)sampleRate);
        }
        // Crossfade from the running filters, unless this is a new stream.
        dsp_bank_update(s.eq, next, nextActive, nextBands, !formatChanged);
        s.sampleRate = sampleRate;
        s.channels = channels;
        s.appliedVersion = version;
    }
}

/**
 * In-place speaker DSP on interleaved f32. `samples` must be a scratch copy,
 * never the buffered source PCM. `numFloats` need not be frame-aligned, but
 * pitch hold only engages on whole-frame calls at the format the stretcher was
 * configured for (the worklet always passes whole frames).
 * `allowSimd` exists for the scalar-vs-SIMD golden test.
 */
inline void dsp_process(float* samples, int numFloats, int channels, int sampleRate, float volume,
                        bool allowSimd = true) {
    if (numFloats <= 0 || channels <= 0) return;
    channels = std::min(channels, DSP_MAX_CHANNELS);
    DspState& s = g_dspState;
    dsp_refresh(s, channels, sampleRate, volume);
    const int pos = s.channelPos;

    // 1. ReplayGain + pre-amp.
    dsp_ramp_apply(s.preGain, samples, numFloats, channels, pos);
    // 2. Pitch hold.
    dsp_stretch_process(g_dspStretch, samples, numFloats, channels, sampleRate,
                        g_dspParams.playbackRate.load(), g_dspParams.preservePitch.load() != 0);
    // 3. EQ: the crossfade after a coefficient change, then the steady filters.
    dsp_bank_process(s.eq, samples, numFloats, channels, pos, allowSimd);
    // 4. Rack (dsp_graph.h): whole frames at its configured format; passes otherwise.
    if (pos == 0 && numFloats % channels == 0) {
        dsp_rack_process(g_dspRack, samples, numFloats / channels, channels, sampleRate, allowSimd);
    }
    // 5. True-peak limiter (a bypass with no delay while off).
    dsp_limiter_process(g_dspLimiter, samples, numFloats);
    // 6. Volume.
    dsp_ramp_apply(s.volume, samples, numFloats, channels, pos);

    s.channelPos = (pos + numFloats) % channels;
}
