#pragma once
// Biquad designs and the filter bank shared by the tone EQ (dsp_chain.h, the 5-band
// DEFAULT_EQ_BANDS layout) and the rack's parametric EQ (dsp_peq.h).
//
// Designs (Robert Bristow-Johnson's Audio EQ Cookbook, normalized by a0):
//   dsp_biquad_coeffs  the tone EQ: peaking, and shelves with S = 1 that ignore Q,
//                      exactly like Web Audio's BiquadFilterNode.
//   dsp_rbj_coeffs     the parametric EQ: peaking, shelves with Q (the cookbook's Q
//                      form, which AutoEQ and Equalizer APO's LSC / HSC use), low-pass,
//                      high-pass and notch. A shelf at Q = 1/sqrt(2) is the Web Audio shelf.
//
// DspBiquadBank<N>: up to N cascaded biquads per channel in transposed direct form II,
// in double. A coefficient change crossfades from the running filters to the new ones
// over DSP_RAMP_FRAMES (both run meanwhile); a band at 0 dB (an identity) is skipped
// and keeps its history clean. Stereo has a wasm-SIMD path with one f64x2 lane per
// channel: the same double operations in the same order as the scalar path (wasm has
// no implicit FMA), so the output is bit-identical (tests/native/dsp_simd_golden.cpp).
// Nothing here allocates.

#include <algorithm>
#include <cmath>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

#include "dsp_common.h"

enum DspEqType { DSP_EQ_LOWSHELF = 0, DSP_EQ_PEAKING = 1, DSP_EQ_HIGHSHELF = 2 };

/**
 * Parametric EQ band types (dsp_rbj_coeffs). The first three share the tone EQ's
 * codes; shelves here honour Q.
 */
enum DspPeqType {
    DSP_PEQ_LOWSHELF = 0,
    DSP_PEQ_PEAK = 1,
    DSP_PEQ_HIGHSHELF = 2,
    DSP_PEQ_LOWPASS = 3,
    DSP_PEQ_HIGHPASS = 4,
    DSP_PEQ_NOTCH = 5,
};
constexpr int DSP_PEQ_TYPE_COUNT = 6;

struct DspBiquadCoeffs {
    double b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0; // normalized by a0
};

inline bool dsp_biquad_equal(const DspBiquadCoeffs& o, const DspBiquadCoeffs& n) {
    return o.b0 == n.b0 && o.b1 == n.b1 && o.b2 == n.b2 && o.a1 == n.a1 && o.a2 == n.a2;
}

/** The tone EQ (Web Audio BiquadFilterNode semantics). */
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

/** Parametric EQ limits (dsp_rbj_coeffs clamps to them). */
constexpr double DSP_PEQ_MIN_Q = 0.025;
constexpr double DSP_PEQ_MAX_Q = 40.0;
constexpr double DSP_PEQ_MAX_GAIN_DB = 24.0;
constexpr double DSP_PEQ_MIN_HZ = 5.0;

/** True when the band type changes the signal at this gain (peaking / shelves at 0 dB are identities). */
inline bool dsp_rbj_active(int type, double gainDb) {
    if (type == DSP_PEQ_LOWPASS || type == DSP_PEQ_HIGHPASS || type == DSP_PEQ_NOTCH) return true;
    return std::fabs(gainDb) > 1e-3;
}

/** The parametric EQ designs (cookbook Q form for every type). */
inline DspBiquadCoeffs dsp_rbj_coeffs(int type, double freq, double q, double gainDb, double sampleRate) {
    DspBiquadCoeffs c;
    if (!(sampleRate > 0.0) || !(freq > 0.0) || !std::isfinite(freq)) return c;
    const double nyquist = sampleRate * 0.5;
    freq = std::max(DSP_PEQ_MIN_HZ, std::min(freq, nyquist * 0.999));
    q = std::isfinite(q) ? std::max(DSP_PEQ_MIN_Q, std::min(DSP_PEQ_MAX_Q, q)) : M_SQRT1_2;
    gainDb = std::isfinite(gainDb) ? std::max(-DSP_PEQ_MAX_GAIN_DB, std::min(DSP_PEQ_MAX_GAIN_DB, gainDb)) : 0.0;
    const double A = std::pow(10.0, gainDb / 40.0);
    const double w0 = 2.0 * M_PI * freq / sampleRate;
    const double cw = std::cos(w0);
    const double sw = std::sin(w0);
    const double alpha = sw / (2.0 * q);
    double b0, b1, b2, a0, a1, a2;
    switch (type) {
    case DSP_PEQ_LOWSHELF: {
        const double k = 2.0 * std::sqrt(A) * alpha;
        b0 = A * ((A + 1.0) - (A - 1.0) * cw + k);
        b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cw);
        b2 = A * ((A + 1.0) - (A - 1.0) * cw - k);
        a0 = (A + 1.0) + (A - 1.0) * cw + k;
        a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cw);
        a2 = (A + 1.0) + (A - 1.0) * cw - k;
        break;
    }
    case DSP_PEQ_HIGHSHELF: {
        const double k = 2.0 * std::sqrt(A) * alpha;
        b0 = A * ((A + 1.0) + (A - 1.0) * cw + k);
        b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cw);
        b2 = A * ((A + 1.0) + (A - 1.0) * cw - k);
        a0 = (A + 1.0) - (A - 1.0) * cw + k;
        a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cw);
        a2 = (A + 1.0) - (A - 1.0) * cw - k;
        break;
    }
    case DSP_PEQ_LOWPASS:
        b0 = (1.0 - cw) / 2.0;
        b1 = 1.0 - cw;
        b2 = (1.0 - cw) / 2.0;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cw;
        a2 = 1.0 - alpha;
        break;
    case DSP_PEQ_HIGHPASS:
        b0 = (1.0 + cw) / 2.0;
        b1 = -(1.0 + cw);
        b2 = (1.0 + cw) / 2.0;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cw;
        a2 = 1.0 - alpha;
        break;
    case DSP_PEQ_NOTCH:
        b0 = 1.0;
        b1 = -2.0 * cw;
        b2 = 1.0;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cw;
        a2 = 1.0 - alpha;
        break;
    default: // DSP_PEQ_PEAK
        b0 = 1.0 + alpha * A;
        b1 = -2.0 * cw;
        b2 = 1.0 - alpha * A;
        a0 = 1.0 + alpha / A;
        a1 = -2.0 * cw;
        a2 = 1.0 - alpha / A;
        break;
    }
    c.b0 = b0 / a0;
    c.b1 = b1 / a0;
    c.b2 = b2 / a0;
    c.a1 = a1 / a0;
    c.a2 = a2 / a0;
    return c;
}

template <int N>
struct DspBiquadBank {
    DspBiquadCoeffs coeffs[N];
    bool active[N] = {};
    // Transposed direct form II state per band per channel.
    double z1[N][DSP_MAX_CHANNELS] = {};
    double z2[N][DSP_MAX_CHANNELS] = {};
    int bands = 0;
    // The filters being faded out after a coefficient change (while xfadeLeft > 0).
    DspBiquadCoeffs prevCoeffs[N];
    bool prevActive[N] = {};
    double pz1[N][DSP_MAX_CHANNELS] = {};
    double pz2[N][DSP_MAX_CHANNELS] = {};
    int prevBands = 0;
    int xfadeLeft = 0;   // crossfade frames not yet started
    double xfadeT = 1.0; // weight of the new filters in the current frame
};

/** Clear the filter history and finish any crossfade (seek, new stream). */
template <int N>
inline void dsp_bank_clear(DspBiquadBank<N>& k) {
    for (int b = 0; b < N; ++b) {
        for (int ch = 0; ch < DSP_MAX_CHANNELS; ++ch) {
            k.z1[b][ch] = 0.0;
            k.z2[b][ch] = 0.0;
        }
    }
    k.xfadeLeft = 0;
    k.xfadeT = 1.0;
}

/**
 * Install `nextBands` new filters. With `crossfade` (not a new stream) and a real
 * change, the running filters keep playing and fade out over DSP_RAMP_FRAMES. The
 * new filters continue from the old state; a band switched off starts clean next time.
 */
template <int N>
inline void dsp_bank_update(DspBiquadBank<N>& k, const DspBiquadCoeffs* next, const bool* nextActive, int nextBands,
                            bool crossfade) {
    nextBands = std::max(0, std::min(nextBands, N));
    bool changed = nextBands != k.bands;
    for (int b = 0; b < nextBands && !changed; ++b) {
        changed = nextActive[b] != k.active[b] || (nextActive[b] && !dsp_biquad_equal(k.coeffs[b], next[b]));
    }
    if (crossfade && changed) {
        for (int b = 0; b < N; ++b) {
            k.prevCoeffs[b] = k.coeffs[b];
            k.prevActive[b] = b < k.bands && k.active[b];
            for (int ch = 0; ch < DSP_MAX_CHANNELS; ++ch) {
                k.pz1[b][ch] = k.z1[b][ch];
                k.pz2[b][ch] = k.z2[b][ch];
            }
        }
        k.prevBands = k.bands;
        k.xfadeLeft = DSP_RAMP_FRAMES;
        k.xfadeT = 0.0; // a frame split across calls finishes on the old filters
    }
    for (int b = 0; b < N; ++b) {
        const bool active = b < nextBands && nextActive[b];
        if (!active && k.active[b]) {
            for (int ch = 0; ch < DSP_MAX_CHANNELS; ++ch) {
                k.z1[b][ch] = 0.0;
                k.z2[b][ch] = 0.0;
            }
        }
        k.active[b] = active;
        if (b < nextBands) k.coeffs[b] = next[b];
    }
    k.bands = nextBands;
}

/** No band changes the signal and no crossfade is running. */
template <int N>
inline bool dsp_bank_identity(const DspBiquadBank<N>& k) {
    if (k.xfadeLeft > 0) return false;
    for (int b = 0; b < k.bands; ++b) {
        if (k.active[b]) return false;
    }
    return true;
}

// Scalar filters over samples[begin, end). `ch` is the interleave position of samples[begin].
template <int N>
inline int dsp_bank_scalar(DspBiquadBank<N>& k, float* samples, int begin, int end, int channels, int ch) {
    for (int i = begin; i < end; ++i) {
        double x = samples[i];
        for (int b = 0; b < k.bands; ++b) {
            if (!k.active[b]) continue;
            const DspBiquadCoeffs& c = k.coeffs[b];
            const double y = c.b0 * x + k.z1[b][ch];
            k.z1[b][ch] = c.b1 * x - c.a1 * y + k.z2[b][ch];
            k.z2[b][ch] = c.b2 * x - c.a2 * y;
            x = y;
        }
        samples[i] = (float)x;
        if (++ch >= channels) ch = 0;
    }
    return ch;
}

/**
 * The filters while a coefficient change crossfades: the old and the new filters both
 * run and the output moves from one to the other, one step per frame. Starts at
 * samples[0] (interleave position `ch`) and stops at the first frame boundary after the
 * fade, or at numFloats; returns the floats consumed and updates `ch`.
 */
template <int N>
inline int dsp_bank_crossfade(DspBiquadBank<N>& k, float* samples, int numFloats, int channels, int& ch) {
    int i = 0;
    for (; i < numFloats; ++i) {
        if (ch == 0) {
            if (k.xfadeLeft == 0) break;
            --k.xfadeLeft;
            k.xfadeT = 1.0 - (double)k.xfadeLeft / DSP_RAMP_FRAMES;
        }
        double xo = samples[i];
        for (int b = 0; b < k.prevBands; ++b) {
            if (!k.prevActive[b]) continue;
            const DspBiquadCoeffs& c = k.prevCoeffs[b];
            const double y = c.b0 * xo + k.pz1[b][ch];
            k.pz1[b][ch] = c.b1 * xo - c.a1 * y + k.pz2[b][ch];
            k.pz2[b][ch] = c.b2 * xo - c.a2 * y;
            xo = y;
        }
        double xn = samples[i];
        for (int b = 0; b < k.bands; ++b) {
            if (!k.active[b]) continue;
            const DspBiquadCoeffs& c = k.coeffs[b];
            const double y = c.b0 * xn + k.z1[b][ch];
            k.z1[b][ch] = c.b1 * xn - c.a1 * y + k.z2[b][ch];
            k.z2[b][ch] = c.b2 * xn - c.a2 * y;
            xn = y;
        }
        samples[i] = (float)(xo + (xn - xo) * k.xfadeT);
        if (++ch >= channels) ch = 0;
    }
    return i;
}

#if defined(__wasm_simd128__)
// Stereo with one f64x2 lane per channel. Same double ops in the same order as
// dsp_bank_scalar (wasm has no implicit FMA), so the output is bit-identical.
template <int N>
inline int dsp_bank_simd_stereo(DspBiquadBank<N>& k, float* samples, int numFloats, int ch) {
    int i = 0;
    if (ch != 0) {
        // Finish the frame split across the previous callback.
        i = std::min(numFloats, 2 - ch);
        ch = dsp_bank_scalar(k, samples, 0, i, 2, ch);
        if (ch != 0) return ch;
    }
    const int pairEnd = i + ((numFloats - i) & ~1);
    for (; i < pairEnd; i += 2) {
        v128_t x = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(samples + i));
        for (int b = 0; b < k.bands; ++b) {
            if (!k.active[b]) continue;
            const DspBiquadCoeffs& c = k.coeffs[b];
            v128_t z1 = wasm_v128_load(&k.z1[b][0]);
            v128_t z2 = wasm_v128_load(&k.z2[b][0]);
            const v128_t y = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_splat(c.b0), x), z1);
            z1 = wasm_f64x2_add(wasm_f64x2_sub(wasm_f64x2_mul(wasm_f64x2_splat(c.b1), x),
                                               wasm_f64x2_mul(wasm_f64x2_splat(c.a1), y)), z2);
            z2 = wasm_f64x2_sub(wasm_f64x2_mul(wasm_f64x2_splat(c.b2), x),
                                wasm_f64x2_mul(wasm_f64x2_splat(c.a2), y));
            wasm_v128_store(&k.z1[b][0], z1);
            wasm_v128_store(&k.z2[b][0], z2);
            x = y;
        }
        wasm_v128_store64_lane(samples + i, wasm_f32x4_demote_f64x2_zero(x), 0);
    }
    return dsp_bank_scalar(k, samples, pairEnd, numFloats, 2, 0);
}
#endif

/**
 * Run the bank in place over samples[0, numFloats) starting at interleave position
 * `ch`: the crossfade after a coefficient change, then the steady filters.
 */
template <int N>
inline void dsp_bank_process(DspBiquadBank<N>& k, float* samples, int numFloats, int channels, int ch,
                             bool allowSimd) {
    const int done = k.xfadeLeft > 0 ? dsp_bank_crossfade(k, samples, numFloats, channels, ch) : 0;
#if defined(__wasm_simd128__)
    if (allowSimd && channels == 2) {
        dsp_bank_simd_stereo(k, samples + done, numFloats - done, ch);
        return;
    }
#else
    (void)allowSimd;
#endif
    dsp_bank_scalar(k, samples, done, numFloats, channels, ch);
}
