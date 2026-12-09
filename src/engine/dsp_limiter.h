#pragma once
// Look-ahead true-peak limiter: the last level stage of dsp_chain.h
// (ReplayGain + pre-amp -> pitch hold -> EQ -> limiter -> volume).
//
//   * Channel-linked, per frame. One detector value per frame (the largest
//     true peak of any channel) and one gain per frame, applied to every
//     channel of that frame. Ballistics advance once per frame, so the time
//     constants do not depend on the channel count.
//   * True peak: each channel is oversampled 4x by a polyphase windowed-sinc
//     interpolator (DSP_LIMITER_TAPS taps per phase, Kaiser window). A frame's
//     peak is the largest of x[n], x(n + 1/4), x(n + 2/4), x(n + 3/4), each
//     local maximum refined by a parabola through it and its 4x neighbours,
//     which recovers the peak between the 4x points (a 4x grid alone reads a
//     tone near Nyquist up to 0.7 dB low; refined, sines from DC to 0.49 fs
//     read within 0.02 dB).
//   * Look-ahead: the audio is delayed by DSP_LIMITER_LOOKAHEAD_S (+ the
//     interpolator's half length + 1 frame); the gain follows a sliding-window
//     minimum of the required gain over the look-ahead, so it starts falling
//     before a peak reaches the output. Attack (exponential, DSP_LIMITER_ATTACK_S)
//     reaches 1 - e^-5 of the reduction inside the window; the remainder is a
//     final per-frame clamp, so the output true peak never exceeds the ceiling.
//     Release is exponential (DSP_LIMITER_RELEASE_S) and starts once the peak
//     has left the window (an implicit hold of one look-ahead).
//   * Ballistics run in dB. Below the ceiling the gain is exactly 1.
//
// Storage is fixed (no allocation, sized for DSP_LIMITER_MAX_LOOKAHEAD_FRAMES
// at DSP_MAX_CHANNELS), lives in its own global like the stretcher, and costs
// ~180 KiB of static data (scripts/wasm-flags.sh standalone-dsp budget).
//
// Bypass: with the limiter off the input still goes into the delay line (a
// copy, no detection), so switching it on has history to work with. On/off
// crossfades between the dry and the delayed, limited signal over
// DSP_LIMITER_FADE_FRAMES; switching on primes the detector from the delay line.
// Off and settled, the output is the input, bit for bit and with no delay.
//
// Latency while on: dsp_limiter_latency_frames(rate); dsp_wasm_entry.cpp
// reports it to the worklet next to the stretch latency.

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <iterator>

constexpr int DSP_LIMITER_MAX_CHANNELS = 8;
/** Ceiling in dBTP (true peak, 4x oversampled). */
constexpr double DSP_LIMITER_CEILING_DB = -1.0;
/**
 * The detector aims this far below the ceiling: room for a meter's passband
 * ripple (the BS.1770-4 Annex 2 interpolator reads a low tone +0.014 dB) and
 * for the gain moving inside the interpolator's span.
 */
constexpr double DSP_LIMITER_MARGIN_DB = 0.05;
/** Look-ahead window. Valid range 1.5..5 ms (dsp_limiter_lookahead_frames clamps). */
constexpr double DSP_LIMITER_LOOKAHEAD_S = 0.005;
constexpr double DSP_LIMITER_MIN_LOOKAHEAD_S = 0.0015;
constexpr double DSP_LIMITER_MAX_LOOKAHEAD_S = 0.005;
/** Attack time constant: the look-ahead is five of them. */
constexpr double DSP_LIMITER_ATTACK_S = 0.001;
/** Release time constant. */
constexpr double DSP_LIMITER_RELEASE_S = 0.1;
/** Oversampling factor of the true-peak detector. */
constexpr int DSP_LIMITER_OVERSAMPLE = 4;
/** Interpolator taps per phase (even); the detector lags half of them. */
constexpr int DSP_LIMITER_TAPS = 32;
constexpr int DSP_LIMITER_DETECT_LAG = DSP_LIMITER_TAPS / 2;
/** Kaiser beta of the interpolator window. */
constexpr double DSP_LIMITER_KAISER_BETA = 5.0;
/** Look-ahead frames available: 5 ms up to 409.6 kHz; faster rates get a shorter window. */
constexpr int DSP_LIMITER_MAX_LOOKAHEAD_FRAMES = 2048;
/** Ring size in frames (power of two, > look-ahead + 2 * lag + 2 for priming). */
constexpr int DSP_LIMITER_RING_FRAMES = 4096;
/** On/off crossfade (one render quantum). */
constexpr int DSP_LIMITER_FADE_FRAMES = 128;

static_assert((DSP_LIMITER_RING_FRAMES & (DSP_LIMITER_RING_FRAMES - 1)) == 0, "ring must be a power of two");
static_assert(DSP_LIMITER_RING_FRAMES > DSP_LIMITER_MAX_LOOKAHEAD_FRAMES + 2 * DSP_LIMITER_DETECT_LAG + 3,
              "ring too small to prime the detector");

struct DspLimiter {
    // Interleaved delay line, DSP_LIMITER_RING_FRAMES x channels (stride = channels).
    float ring[DSP_LIMITER_RING_FRAMES * DSP_LIMITER_MAX_CHANNELS] = {};
    // Required gain (dB, <= 0) per detected frame, indexed by frame & mask.
    float needDb[DSP_LIMITER_RING_FRAMES] = {};
    // Monotonic deque (ascending needDb) of frame numbers for the window minimum.
    uint64_t deque[DSP_LIMITER_RING_FRAMES] = {};
    uint32_t dequeHead = 0, dequeTail = 0; // [head, tail), indices & mask

    float coeffs[DSP_LIMITER_OVERSAMPLE - 1][DSP_LIMITER_TAPS] = {};
    bool coeffsReady = false;
    // x(j - 1/4) per channel from the last detect (the parabola's left neighbour of x[j]).
    float lastPhase[DSP_LIMITER_MAX_CHANNELS] = {};
    uint64_t lastDetectedFrame = ~(uint64_t)0;

    int channels = 0;
    int sampleRate = 0;
    int lookahead = 0;  // window frames
    int latency = 0;    // delay line frames: lookahead + lag + 1
    double attackCoeff = 0.0;
    double releaseCoeff = 0.0;
    double ceiling = 1.0;   // detector target: ceiling minus margin, linear

    uint64_t frame = 0;     // frames completed (the next frame's number)
    uint64_t detected = 0;  // frames detected (next frame number to detect)
    int pos = 0;            // interleave position inside the current frame
    double envDb = 0.0;     // current gain (dB, <= 0)
    double gain = 1.0;      // linear gain of the frame being output
    double minDb = 0.0;     // window minimum the envelope follows (tests read it)
    bool detecting = false; // detector state is valid for the frames in the ring
    double mix = 0.0;       // 0 = dry (bypass), 1 = limited; ramps on toggle
    bool enabled = false;
};

inline DspLimiter g_dspLimiter;

inline double dsp_limiter_bessel_i0(double x) {
    double sum = 1.0, term = 1.0;
    const double q = x * x / 4.0;
    for (int k = 1; k < 64; ++k) {
        term *= q / ((double)k * (double)k);
        sum += term;
        if (term < sum * 1e-17) break;
    }
    return sum;
}

/** Phase p (1..3) interpolates x(n + p/4) from x[n - LAG + 1 .. n + LAG]. */
inline void dsp_limiter_build_coeffs(DspLimiter& l) {
    const double half = (double)DSP_LIMITER_DETECT_LAG;
    const double i0b = dsp_limiter_bessel_i0(DSP_LIMITER_KAISER_BETA);
    for (int p = 1; p < DSP_LIMITER_OVERSAMPLE; ++p) {
        const double frac = (double)p / DSP_LIMITER_OVERSAMPLE;
        double taps[DSP_LIMITER_TAPS];
        double sum = 0.0;
        for (int k = 0; k < DSP_LIMITER_TAPS; ++k) {
            // Tap k reads x[n - LAG + 1 + k]; its distance from the point n + frac:
            const double t = (double)(k - DSP_LIMITER_DETECT_LAG + 1) - frac;
            const double sinc = std::fabs(t) < 1e-12 ? 1.0 : std::sin(M_PI * t) / (M_PI * t);
            const double r = t / half;
            const double w = std::fabs(r) >= 1.0 ? 0.0
                : dsp_limiter_bessel_i0(DSP_LIMITER_KAISER_BETA * std::sqrt(1.0 - r * r)) / i0b;
            taps[k] = sinc * w;
            sum += taps[k];
        }
        for (int k = 0; k < DSP_LIMITER_TAPS; ++k) l.coeffs[p - 1][k] = (float)(taps[k] / sum); // unity DC gain
    }
    l.coeffsReady = true;
}

/** Look-ahead window in frames at `sampleRate` (clamped to 1.5..5 ms and to the storage). */
inline int dsp_limiter_lookahead_frames(int sampleRate, double seconds = DSP_LIMITER_LOOKAHEAD_S) {
    if (sampleRate <= 0) return 1;
    seconds = std::max(DSP_LIMITER_MIN_LOOKAHEAD_S, std::min(DSP_LIMITER_MAX_LOOKAHEAD_S, seconds));
    const int frames = (int)std::lround(seconds * sampleRate);
    return std::max(1, std::min(DSP_LIMITER_MAX_LOOKAHEAD_FRAMES, frames));
}

/** Delay the limiter adds while on, in frames (0 while off). */
inline int dsp_limiter_latency_frames(int sampleRate) {
    if (sampleRate <= 0) return 0;
    return dsp_limiter_lookahead_frames(sampleRate) + DSP_LIMITER_DETECT_LAG + 1;
}

/** Clear history (seek, new stream). Keeps the format; the on/off fade snaps to its target. */
inline void dsp_limiter_reset(DspLimiter& l) {
    std::fill(std::begin(l.ring), std::end(l.ring), 0.0f);
    std::fill(std::begin(l.needDb), std::end(l.needDb), 0.0f);
    l.dequeHead = l.dequeTail = 0;
    l.frame = 0;
    l.detected = 0;
    l.pos = 0;
    l.envDb = 0.0;
    l.gain = 1.0;
    l.minDb = 0.0;
    l.detecting = l.enabled;
    l.mix = l.enabled ? 1.0 : 0.0;
}

/** Size for a format (no allocation). Resets history. */
inline void dsp_limiter_configure(DspLimiter& l, int channels, int sampleRate) {
    if (!l.coeffsReady) dsp_limiter_build_coeffs(l);
    l.channels = std::max(1, std::min(DSP_LIMITER_MAX_CHANNELS, channels));
    l.sampleRate = sampleRate;
    l.lookahead = dsp_limiter_lookahead_frames(sampleRate);
    l.latency = l.lookahead + DSP_LIMITER_DETECT_LAG + 1;
    if (sampleRate > 0) {
        l.attackCoeff = std::exp(-1.0 / (DSP_LIMITER_ATTACK_S * sampleRate));
        l.releaseCoeff = std::exp(-1.0 / (DSP_LIMITER_RELEASE_S * sampleRate));
    }
    l.ceiling = std::pow(10.0, (DSP_LIMITER_CEILING_DB - DSP_LIMITER_MARGIN_DB) / 20.0);
    dsp_limiter_reset(l);
}

/** On/off. Takes effect with a DSP_LIMITER_FADE_FRAMES crossfade. */
inline void dsp_limiter_set_enabled(DspLimiter& l, bool enabled) {
    l.enabled = enabled;
}

constexpr uint32_t DSP_LIMITER_MASK = DSP_LIMITER_RING_FRAMES - 1;

/** Peak of a parabola through (-1, a), (0, b), (1, c) when b is a local maximum of |.|, else |b|. */
inline float dsp_limiter_refine(float a, float b, float c) {
    const float sign = b < 0.0f ? -1.0f : 1.0f;
    a *= sign;
    b *= sign;
    c *= sign;
    if (b < a || b < c) return b;
    const float den = 2.0f * b - a - c;
    if (!(den > 1e-12f)) return b;
    return b + std::min(0.25f * b, (c - a) * (c - a) / (8.0f * den));
}

/** Detect frame `j` (needs frames j - LAG .. j + LAG in the ring) and push it into the window. */
inline void dsp_limiter_detect(DspLimiter& l, uint64_t j) {
    const int C = l.channels;
    const bool havePrev = l.lastDetectedFrame + 1 == j;
    float peak = 0.0f;
    // hist[k] = x[j - LAG + k], k = 0..TAPS: phase p of frame j reads hist[1..TAPS],
    // phase 3 of frame j - 1 reads hist[0..TAPS-1].
    float hist[DSP_LIMITER_TAPS + 1];
    for (int c = 0; c < C; ++c) {
        const uint64_t first = j - (uint64_t)DSP_LIMITER_DETECT_LAG;
        for (int k = 0; k <= DSP_LIMITER_TAPS; ++k) {
            hist[k] = l.ring[(size_t)((first + (uint64_t)k) & DSP_LIMITER_MASK) * (size_t)C + (size_t)c];
        }
        // v = x(j - 1/4), x[j], x(j + 1/4), x(j + 2/4), x(j + 3/4), x[j + 1]
        float v[DSP_LIMITER_OVERSAMPLE + 2];
        if (havePrev) {
            v[0] = l.lastPhase[c];
        } else {
            const float* h = l.coeffs[DSP_LIMITER_OVERSAMPLE - 2];
            float acc = 0.0f;
            for (int k = 0; k < DSP_LIMITER_TAPS; ++k) acc += h[k] * hist[k];
            v[0] = acc;
        }
        v[1] = hist[DSP_LIMITER_DETECT_LAG];
        for (int p = 0; p < DSP_LIMITER_OVERSAMPLE - 1; ++p) {
            const float* h = l.coeffs[p];
            float acc = 0.0f;
            for (int k = 0; k < DSP_LIMITER_TAPS; ++k) acc += h[k] * hist[k + 1];
            v[p + 2] = acc;
        }
        v[DSP_LIMITER_OVERSAMPLE + 1] = hist[DSP_LIMITER_DETECT_LAG + 1];
        l.lastPhase[c] = v[DSP_LIMITER_OVERSAMPLE];
        for (int k = 1; k <= DSP_LIMITER_OVERSAMPLE; ++k) {
            peak = std::max(peak, std::fabs(v[k]));
            peak = std::max(peak, dsp_limiter_refine(v[k - 1], v[k], v[k + 1]));
        }
    }
    l.lastDetectedFrame = j;
    const float need = (double)peak > l.ceiling ? (float)(20.0 * std::log10(l.ceiling / (double)peak)) : 0.0f;
    l.needDb[j & DSP_LIMITER_MASK] = need;
    // Window minimum: drop larger values from the back, expired frames from the front.
    while (l.dequeTail != l.dequeHead && l.needDb[l.deque[(l.dequeTail - 1) & DSP_LIMITER_MASK] & DSP_LIMITER_MASK] >= need) {
        --l.dequeTail;
    }
    l.deque[l.dequeTail++ & DSP_LIMITER_MASK] = j;
    while (l.deque[l.dequeHead & DSP_LIMITER_MASK] + (uint64_t)l.lookahead < j) ++l.dequeHead;
}

/** Start detecting: rebuild the window from the frames already in the delay line. */
inline void dsp_limiter_prime(DspLimiter& l) {
    l.dequeHead = l.dequeTail = 0;
    l.envDb = 0.0;
    l.gain = 1.0;
    // Frames that can be detected now: those with LAG frames after them in the ring.
    const uint64_t end = l.frame >= (uint64_t)DSP_LIMITER_DETECT_LAG ? l.frame - DSP_LIMITER_DETECT_LAG : 0;
    const uint64_t span = (uint64_t)l.lookahead + 1;
    uint64_t start = end > span ? end - span : 0;
    for (uint64_t j = start; j < end; ++j) dsp_limiter_detect(l, j);
    l.detected = end;
    l.detecting = true;
}

/**
 * The gain for the frame now leaving the delay line (frame - latency). Called
 * once per frame, before any of its samples are written.
 */
inline void dsp_limiter_next_gain(DspLimiter& l) {
    if (l.dequeHead == l.dequeTail) {
        l.minDb = 0.0;
    } else {
        l.minDb = l.needDb[l.deque[l.dequeHead & DSP_LIMITER_MASK] & DSP_LIMITER_MASK];
    }
    const double target = l.minDb;
    const double coeff = target < l.envDb ? l.attackCoeff : l.releaseCoeff;
    double env = target + coeff * (l.envDb - target);
    // The frame leaving now is the oldest of the window: never above what it needs.
    if (l.frame >= (uint64_t)l.latency) {
        const uint64_t out = l.frame - (uint64_t)l.latency;
        env = std::min(env, (double)l.needDb[out & DSP_LIMITER_MASK]);
    }
    if (env > -1e-7) env = 0.0;
    l.envDb = env;
    l.gain = env == 0.0 ? 1.0 : std::pow(10.0, env / 20.0);
}

/**
 * In-place on interleaved samples; `numFloats` need not be frame-aligned (the
 * interleave position is carried across calls). `enabled` is the on/off target.
 */
inline void dsp_limiter_process(DspLimiter& l, float* samples, int numFloats) {
    const int C = l.channels;
    if (C <= 0 || numFloats <= 0) return;
    const bool enabled = l.enabled;
    const double fadeStep = 1.0 / DSP_LIMITER_FADE_FRAMES;
    for (int i = 0; i < numFloats; ++i) {
        if (l.pos == 0) {
            // Frame start: one gain, one fade step for every channel of this frame.
            const bool wantDetect = enabled || l.mix > 0.0;
            if (wantDetect && !l.detecting) dsp_limiter_prime(l);
            if (!wantDetect) l.detecting = false;
            if (enabled && l.mix < 1.0) l.mix = std::min(1.0, l.mix + fadeStep);
            else if (!enabled && l.mix > 0.0) l.mix = std::max(0.0, l.mix - fadeStep);
            if (l.detecting) dsp_limiter_next_gain(l);
        }
        const size_t w = (size_t)(l.frame & DSP_LIMITER_MASK) * (size_t)C + (size_t)l.pos;
        const size_t r = (size_t)((l.frame - (uint64_t)l.latency) & DSP_LIMITER_MASK) * (size_t)C + (size_t)l.pos;
        const float x = samples[i];
        const float delayed = l.ring[r];
        l.ring[w] = x;
        if (l.mix >= 1.0) {
            samples[i] = (float)((double)delayed * l.gain);
        } else if (l.mix > 0.0) {
            samples[i] = (float)((double)x * (1.0 - l.mix) + (double)delayed * l.gain * l.mix);
        } // else: bypass, x stays
        if (++l.pos == C) {
            l.pos = 0;
            ++l.frame;
            if (l.detecting) {
                while (l.detected + (uint64_t)DSP_LIMITER_DETECT_LAG < l.frame) dsp_limiter_detect(l, l.detected++);
            }
        }
    }
}
