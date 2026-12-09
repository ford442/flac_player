#pragma once
// Speaker-path DSP for every backend, in this order:
//
//   ReplayGain + pre-amp -> pitch hold (dsp_stretch.h) -> EQ -> limiter (dsp_limiter.h) -> volume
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
// Biquad coefficients follow the Web Audio spec (RBJ cookbook; shelves use S = 1
// and ignore Q, exactly like BiquadFilterNode). Band layout is pushed from JS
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
// version or stream format changes, and never allocates (the stretcher is sized
// by dsp_stretch_configure() before the first quantum, the limiter is static).

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

#include "dsp_limiter.h"
#include "dsp_stretch.h"

enum DspEqType { DSP_EQ_LOWSHELF = 0, DSP_EQ_PEAKING = 1, DSP_EQ_HIGHSHELF = 2 };

constexpr int DSP_EQ_MAX_BANDS = 8;
constexpr int DSP_MAX_CHANNELS = 8;
/** Gain ramps and EQ coefficient crossfades span this many frames (one render quantum). */
constexpr int DSP_RAMP_FRAMES = 128;
static_assert(DSP_LIMITER_MAX_CHANNELS >= DSP_MAX_CHANNELS, "limiter must take every channel");

struct DspBiquadCoeffs {
    double b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0; // normalized by a0
};

inline DspBiquadCoeffs dsp_biquad_coeffs(int type, double freq, double q, double gainDb, double sampleRate) {
    DspBiquadCoeffs c;
    if (sampleRate <= 0.0 || freq <= 0.0) return c;
    const double nyquist = sampleRate * 0.5;
    if (freq >= nyquist) freq = nyquist * 0.999;
    const double A = std::pow(10.0, gainDb / 40.0);
    const double w0 = 2.0 * M_PI * freq / sampleRate;
    const double cw = std::cos(w0);
    const double sw = std::sin(w0);
    double b0, b1, b2, a0, a1, a2;

    if (type == DSP_EQ_PEAKING) {
        const double alpha = sw / (2.0 * std::max(q, 1e-4));
        b0 = 1.0 + alpha * A;
        b1 = -2.0 * cw;
        b2 = 1.0 - alpha * A;
        a0 = 1.0 + alpha / A;
        a1 = -2.0 * cw;
        a2 = 1.0 - alpha / A;
    } else {
        // Web Audio shelves: alpha = sin(w0)/2 * sqrt((A + 1/A)(1/S - 1) + 2), S = 1.
        const double alpha = sw / 2.0 * std::sqrt(2.0);
        const double k = 2.0 * std::sqrt(A) * alpha;
        if (type == DSP_EQ_LOWSHELF) {
            b0 = A * ((A + 1.0) - (A - 1.0) * cw + k);
            b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cw);
            b2 = A * ((A + 1.0) - (A - 1.0) * cw - k);
            a0 = (A + 1.0) + (A - 1.0) * cw + k;
            a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cw);
            a2 = (A + 1.0) + (A - 1.0) * cw - k;
        } else {
            b0 = A * ((A + 1.0) + (A - 1.0) * cw + k);
            b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cw);
            b2 = A * ((A + 1.0) + (A - 1.0) * cw - k);
            a0 = (A + 1.0) - (A - 1.0) * cw + k;
            a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cw);
            a2 = (A + 1.0) - (A - 1.0) * cw - k;
        }
    }
    c.b0 = b0 / a0;
    c.b1 = b1 / a0;
    c.b2 = b2 / a0;
    c.a1 = a1 / a0;
    c.a2 = a2 / a0;
    return c;
}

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

/** A gain that moves linearly to its target over DSP_RAMP_FRAMES, one step per frame. */
struct DspRamp {
    double cur = 1.0;
    double target = 1.0;
    double step = 0.0;
    int left = 0; // frames until cur == target
};

inline void dsp_ramp_snap(DspRamp& r, double value) {
    r.cur = r.target = value;
    r.step = 0.0;
    r.left = 0;
}

inline void dsp_ramp_set(DspRamp& r, double target) {
    if (target == r.target) return;
    r.target = target;
    r.left = DSP_RAMP_FRAMES;
    r.step = (target - r.cur) / DSP_RAMP_FRAMES;
}

struct DspState {
    DspBiquadCoeffs coeffs[DSP_EQ_MAX_BANDS];
    bool bandActive[DSP_EQ_MAX_BANDS] = {};
    // Transposed direct form II state per band per channel.
    double z1[DSP_EQ_MAX_BANDS][DSP_MAX_CHANNELS] = {};
    double z2[DSP_EQ_MAX_BANDS][DSP_MAX_CHANNELS] = {};
    int bands = 0;
    // The filters being faded out after a coefficient change (while xfadeLeft > 0).
    DspBiquadCoeffs prevCoeffs[DSP_EQ_MAX_BANDS];
    bool prevActive[DSP_EQ_MAX_BANDS] = {};
    double pz1[DSP_EQ_MAX_BANDS][DSP_MAX_CHANNELS] = {};
    double pz2[DSP_EQ_MAX_BANDS][DSP_MAX_CHANNELS] = {};
    int prevBands = 0;
    int xfadeLeft = 0;    // crossfade frames not yet started
    double xfadeT = 1.0;  // weight of the new filters in the current frame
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

/** Clear filter/limiter/stretch history and snap gain ramps (seek, stop, new stream). Safe from any thread. */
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
        for (int b = 0; b < DSP_EQ_MAX_BANDS; ++b) {
            for (int ch = 0; ch < DSP_MAX_CHANNELS; ++ch) {
                s.z1[b][ch] = 0.0;
                s.z2[b][ch] = 0.0;
            }
        }
        s.channelPos = 0;
        s.xfadeLeft = 0;
        s.xfadeT = 1.0;
        s.appliedResetVersion = resetVersion;
        dsp_stretch_reset(g_dspStretch);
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
        // Crossfade from the running filters, unless this is a new stream or nothing changed.
        bool changed = nextBands != s.bands;
        for (int b = 0; b < nextBands && !changed; ++b) {
            const DspBiquadCoeffs& o = s.coeffs[b];
            const DspBiquadCoeffs& n = next[b];
            changed = nextActive[b] != s.bandActive[b]
                || (nextActive[b] && (o.b0 != n.b0 || o.b1 != n.b1 || o.b2 != n.b2 || o.a1 != n.a1 || o.a2 != n.a2));
        }
        if (!formatChanged && changed) {
            for (int b = 0; b < DSP_EQ_MAX_BANDS; ++b) {
                s.prevCoeffs[b] = s.coeffs[b];
                s.prevActive[b] = b < s.bands && s.bandActive[b];
                for (int ch = 0; ch < DSP_MAX_CHANNELS; ++ch) {
                    s.pz1[b][ch] = s.z1[b][ch];
                    s.pz2[b][ch] = s.z2[b][ch];
                }
            }
            s.prevBands = s.bands;
            s.xfadeLeft = DSP_RAMP_FRAMES;
            s.xfadeT = 0.0; // a frame split across calls finishes on the old filters
        }
        // The new filters continue from the old state (a band switched off starts clean next time).
        for (int b = 0; b < DSP_EQ_MAX_BANDS; ++b) {
            const bool active = b < nextBands && nextActive[b];
            if (!active && s.bandActive[b]) {
                for (int ch = 0; ch < DSP_MAX_CHANNELS; ++ch) {
                    s.z1[b][ch] = 0.0;
                    s.z2[b][ch] = 0.0;
                }
            }
            s.bandActive[b] = active;
            if (b < nextBands) s.coeffs[b] = next[b];
        }
        s.bands = nextBands;
        s.sampleRate = sampleRate;
        s.channels = channels;
        s.appliedVersion = version;
    }
}

/**
 * Multiply samples[0, numFloats) by the ramp, one step per frame (`ch` is the
 * interleave position of samples[0]), so every channel of a frame gets the same gain.
 */
inline void dsp_ramp_apply(DspRamp& r, float* samples, int numFloats, int channels, int ch) {
    int i = 0;
    for (; i < numFloats; ++i) {
        if (ch == 0) {
            if (r.left == 0) break;
            r.cur = --r.left == 0 ? r.target : r.cur + r.step;
        }
        samples[i] = (float)((double)samples[i] * r.cur);
        if (++ch >= channels) ch = 0;
    }
    if (r.cur == 1.0) return; // unity: bit-exact pass-through
    for (; i < numFloats; ++i) samples[i] = (float)((double)samples[i] * r.cur);
}

// Scalar EQ over samples[begin, end). `ch` is the interleave position of samples[begin].
inline int dsp_eq_scalar(DspState& s, float* samples, int begin, int end, int channels, int ch) {
    for (int i = begin; i < end; ++i) {
        double x = samples[i];
        for (int b = 0; b < s.bands; ++b) {
            if (!s.bandActive[b]) continue;
            const DspBiquadCoeffs& c = s.coeffs[b];
            const double y = c.b0 * x + s.z1[b][ch];
            s.z1[b][ch] = c.b1 * x - c.a1 * y + s.z2[b][ch];
            s.z2[b][ch] = c.b2 * x - c.a2 * y;
            x = y;
        }
        samples[i] = (float)x;
        if (++ch >= channels) ch = 0;
    }
    return ch;
}

/**
 * EQ while a coefficient change crossfades: the old and the new filters both run
 * and the output moves from one to the other, one step per frame. Starts at
 * samples[0] (interleave position `ch`) and stops at the first frame boundary
 * after the fade, or at numFloats; returns the floats consumed and updates `ch`.
 */
inline int dsp_eq_crossfade(DspState& s, float* samples, int numFloats, int channels, int& ch) {
    int i = 0;
    for (; i < numFloats; ++i) {
        if (ch == 0) {
            if (s.xfadeLeft == 0) break;
            --s.xfadeLeft;
            s.xfadeT = 1.0 - (double)s.xfadeLeft / DSP_RAMP_FRAMES;
        }
        double xo = samples[i];
        for (int b = 0; b < s.prevBands; ++b) {
            if (!s.prevActive[b]) continue;
            const DspBiquadCoeffs& c = s.prevCoeffs[b];
            const double y = c.b0 * xo + s.pz1[b][ch];
            s.pz1[b][ch] = c.b1 * xo - c.a1 * y + s.pz2[b][ch];
            s.pz2[b][ch] = c.b2 * xo - c.a2 * y;
            xo = y;
        }
        double xn = samples[i];
        for (int b = 0; b < s.bands; ++b) {
            if (!s.bandActive[b]) continue;
            const DspBiquadCoeffs& c = s.coeffs[b];
            const double y = c.b0 * xn + s.z1[b][ch];
            s.z1[b][ch] = c.b1 * xn - c.a1 * y + s.z2[b][ch];
            s.z2[b][ch] = c.b2 * xn - c.a2 * y;
            xn = y;
        }
        samples[i] = (float)(xo + (xn - xo) * s.xfadeT);
        if (++ch >= channels) ch = 0;
    }
    return i;
}

#if defined(__wasm_simd128__)
// Stereo EQ with one f64x2 lane per channel. Same double ops in the same order
// as dsp_eq_scalar (wasm has no implicit FMA), so the output is bit-identical.
inline int dsp_eq_simd_stereo(DspState& s, float* samples, int numFloats, int ch) {
    int i = 0;
    if (ch != 0) {
        // Finish the frame split across the previous callback.
        i = std::min(numFloats, 2 - ch);
        ch = dsp_eq_scalar(s, samples, 0, i, 2, ch);
        if (ch != 0) return ch;
    }
    const int pairEnd = i + ((numFloats - i) & ~1);
    for (; i < pairEnd; i += 2) {
        v128_t x = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(samples + i));
        for (int b = 0; b < s.bands; ++b) {
            if (!s.bandActive[b]) continue;
            const DspBiquadCoeffs& c = s.coeffs[b];
            v128_t z1 = wasm_v128_load(&s.z1[b][0]);
            v128_t z2 = wasm_v128_load(&s.z2[b][0]);
            const v128_t y = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_splat(c.b0), x), z1);
            z1 = wasm_f64x2_add(wasm_f64x2_sub(wasm_f64x2_mul(wasm_f64x2_splat(c.b1), x),
                                               wasm_f64x2_mul(wasm_f64x2_splat(c.a1), y)), z2);
            z2 = wasm_f64x2_sub(wasm_f64x2_mul(wasm_f64x2_splat(c.b2), x),
                                wasm_f64x2_mul(wasm_f64x2_splat(c.a2), y));
            wasm_v128_store(&s.z1[b][0], z1);
            wasm_v128_store(&s.z2[b][0], z2);
            x = y;
        }
        wasm_v128_store64_lane(samples + i, wasm_f32x4_demote_f64x2_zero(x), 0);
    }
    return dsp_eq_scalar(s, samples, pairEnd, numFloats, 2, 0);
}
#endif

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
    int ch = pos;
    const int done = s.xfadeLeft > 0 ? dsp_eq_crossfade(s, samples, numFloats, channels, ch) : 0;
#if defined(__wasm_simd128__)
    if (allowSimd && channels == 2) {
        dsp_eq_simd_stereo(s, samples + done, numFloats - done, ch);
    } else {
        dsp_eq_scalar(s, samples, done, numFloats, channels, ch);
    }
#else
    (void)allowSimd;
    dsp_eq_scalar(s, samples, done, numFloats, channels, ch);
#endif
    // 4. True-peak limiter (a bypass with no delay while off).
    dsp_limiter_process(g_dspLimiter, samples, numFloats);
    // 5. Volume.
    dsp_ramp_apply(s.volume, samples, numFloats, channels, pos);

    s.channelPos = (pos + numFloats) % channels;
}
