#pragma once
// Kaiser-windowed sinc interpolation for the buffered engine (#294), shared by
//
//   - the varispeed stage of the two-deck mixer (engine_mixer.h), which reads
//     its source at `rate` frames per output frame, and
//   - the engine worker's fixed-ratio converter (DspSincConverter below), which
//     takes every file to the context rate before the ring.
//
// One table: h(u) = sinc(u) · kaiser(u / ZEROS), u in zero crossings, sampled
// OVERSAMPLE times per crossing and linearly interpolated. The cutoff sits at
// ROLLOFF of the lower Nyquist (input or output), so a speed-up or a
// downsample stretches the kernel instead of aliasing. Weights are normalized
// to unit DC gain per output frame.
//
// Bit-exact paths are the callers' job: the mixer bypasses this at 1× on a
// whole frame, and the worker skips the converter when the rates match.

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

constexpr int DSP_SINC_ZEROS = 32;
constexpr int DSP_SINC_OVERSAMPLE = 256;
constexpr double DSP_SINC_ROLLOFF = 0.93;
constexpr double DSP_SINC_BETA = 8.0;
/** The kernel stretches at most this far (input / output rate); beyond it the cutoff stays put. */
constexpr int DSP_SINC_MAX_STRETCH = 16;
/** Taps on each side of the output position at the widest kernel. */
constexpr int DSP_SINC_MAX_HALF_TAPS =
    static_cast<int>(DSP_SINC_ZEROS * DSP_SINC_MAX_STRETCH / DSP_SINC_ROLLOFF) + 2;
constexpr int DSP_SINC_TABLE_SIZE = DSP_SINC_ZEROS * DSP_SINC_OVERSAMPLE + 2;
constexpr int DSP_SINC_MAX_CHANNELS = 8;

struct DspSincTable {
    float h[DSP_SINC_TABLE_SIZE];
    bool ready = false;
};

inline DspSincTable g_dspSincTable;

inline double dsp_bessel_i0(double x) {
    double sum = 1.0, term = 1.0;
    const double q = x * x / 4.0;
    for (int k = 1; k < 64; ++k) {
        term *= q / (static_cast<double>(k) * k);
        sum += term;
        if (term < sum * 1e-17) break;
    }
    return sum;
}

inline void dsp_sinc_init() {
    DspSincTable& t = g_dspSincTable;
    if (t.ready) return;
    const double i0b = dsp_bessel_i0(DSP_SINC_BETA);
    const int last = DSP_SINC_ZEROS * DSP_SINC_OVERSAMPLE;
    for (int j = 0; j <= last; ++j) {
        const double u = static_cast<double>(j) / DSP_SINC_OVERSAMPLE;
        const double sinc = j == 0 ? 1.0 : std::sin(M_PI * u) / (M_PI * u);
        const double x = u / DSP_SINC_ZEROS;
        const double w = x >= 1.0 ? 0.0 : dsp_bessel_i0(DSP_SINC_BETA * std::sqrt(1.0 - x * x)) / i0b;
        t.h[j] = static_cast<float>(sinc * w);
    }
    t.h[last + 1] = 0.0f; // interpolation guard
    t.ready = true;
}

/** Cutoff (fraction of the input Nyquist) for `step` input frames per output frame. */
inline double dsp_sinc_cutoff(double step) {
    const double stretch = std::min(static_cast<double>(DSP_SINC_MAX_STRETCH), std::max(1.0, step));
    return DSP_SINC_ROLLOFF / stretch;
}

/** Taps each side of the output position for cutoff `fc`. */
inline int dsp_sinc_half_taps(double fc) {
    const int half = static_cast<int>(std::ceil(DSP_SINC_ZEROS / fc));
    return std::min(half, DSP_SINC_MAX_HALF_TAPS);
}

/**
 * Weights for an output at input position i + frac (0 <= frac < 1). Tap j
 * multiplies input frame i - half + 1 + j, j in [0, 2·half). Unit DC gain.
 */
inline void dsp_sinc_weights(double frac, double fc, int half, float* w) {
    const float* h = g_dspSincTable.h;
    const double scale = fc * DSP_SINC_OVERSAMPLE;
    const double limit = static_cast<double>(DSP_SINC_ZEROS * DSP_SINC_OVERSAMPLE);
    double sum = 0.0;
    const int taps = 2 * half;
    for (int j = 0; j < taps; ++j) {
        const double t = frac + static_cast<double>(half - 1 - j);
        const double idx = std::fabs(t) * scale;
        double v = 0.0;
        if (idx < limit) {
            const int k = static_cast<int>(idx);
            const double a = idx - k;
            v = h[k] + a * (static_cast<double>(h[k + 1]) - h[k]);
        }
        w[j] = static_cast<float>(v);
        sum += v;
    }
    if (sum > 1e-9) {
        const float inv = static_cast<float>(1.0 / sum);
        for (int j = 0; j < taps; ++j) w[j] *= inv;
    }
}

/**
 * One interpolated frame: `src` points at input frame i - half + 1 (interleaved,
 * `channels` wide, contiguous for 2·half frames), `w` from dsp_sinc_weights().
 */
inline void dsp_sinc_apply(const float* src, int channels, const float* w, int taps, float* out) {
    float acc[DSP_SINC_MAX_CHANNELS] = {};
    for (int j = 0; j < taps; ++j) {
        const float wj = w[j];
        if (wj == 0.0f) continue;
        const float* f = src + static_cast<size_t>(j) * channels;
        for (int c = 0; c < channels; ++c) acc[c] += wj * f[c];
    }
    for (int c = 0; c < channels; ++c) out[c] = acc[c];
}

// ---------------------------------------------------------------------------
// Fixed-ratio converter (engine worker: file rate -> context rate).
//
// Output frame k sits at input position k · in / out, computed in integers, so
// a track of N input frames yields exactly ceil(N · out / in) output frames and
// the positions never drift. Input before index 0 and after the end is
// silence unless a pre-roll was pushed (a seek primes the history with the
// frames before its target).

/** Input frames one push may add (the worker loops). */
constexpr int DSP_SINC_CONVERTER_PUSH_FRAMES = 1024;
constexpr int DSP_SINC_CONVERTER_FRAMES = DSP_SINC_CONVERTER_PUSH_FRAMES + 2 * DSP_SINC_MAX_HALF_TAPS + 4;

struct DspSincConverter {
    int channels = 0;
    int64_t inRate = 1;
    int64_t outRate = 1;
    double fc = DSP_SINC_ROLLOFF;
    int half = 1;
    /** Absolute input index of buf[0]; negative while a pre-roll is held. */
    int64_t bufStart = 0;
    int count = 0;
    /** Next output frame. */
    int64_t k = 0;
    bool ended = false;
    /** Input frames from index 0 once ended (the stream's length). */
    int64_t total = 0;
    alignas(16) float buf[DSP_SINC_CONVERTER_FRAMES * DSP_SINC_MAX_CHANNELS];
    alignas(16) float w[2 * DSP_SINC_MAX_HALF_TAPS];
};

inline int64_t dsp_gcd(int64_t a, int64_t b) {
    while (b != 0) {
        const int64_t t = a % b;
        a = b;
        b = t;
    }
    return a;
}

/** Start a stream; `preroll` frames pushed first land at indices -preroll..-1. */
inline void dsp_sinc_converter_reset(DspSincConverter& c, int channels, int inRate, int outRate, int preroll) {
    dsp_sinc_init();
    c.channels = std::max(1, std::min(DSP_SINC_MAX_CHANNELS, channels));
    const int64_t g = dsp_gcd(std::max(1, inRate), std::max(1, outRate));
    c.inRate = std::max(1, inRate) / g;
    c.outRate = std::max(1, outRate) / g;
    c.fc = dsp_sinc_cutoff(static_cast<double>(c.inRate) / static_cast<double>(c.outRate));
    c.half = dsp_sinc_half_taps(c.fc);
    c.bufStart = -static_cast<int64_t>(std::max(0, std::min(preroll, c.half)));
    c.count = 0;
    c.k = 0;
    c.ended = false;
    c.total = 0;
}

/** Frames a push may append right now (after dropping history no output needs). */
inline int dsp_sinc_converter_space(DspSincConverter& c) {
    // Oldest frame the next output still reads.
    const int64_t i = (c.k * c.inRate) / c.outRate;
    const int64_t keepFrom = i - c.half + 1;
    const int64_t drop = std::max<int64_t>(0, std::min<int64_t>(keepFrom - c.bufStart, c.count));
    if (drop > 0) {
        const int ch = c.channels;
        std::memmove(c.buf, c.buf + static_cast<size_t>(drop) * ch,
                     static_cast<size_t>(c.count - drop) * ch * sizeof(float));
        c.count -= static_cast<int>(drop);
        c.bufStart += drop;
    }
    return std::min(DSP_SINC_CONVERTER_PUSH_FRAMES, DSP_SINC_CONVERTER_FRAMES - c.count);
}

/** Where the next push writes (call dsp_sinc_converter_space() first). */
inline float* dsp_sinc_converter_write_ptr(DspSincConverter& c) {
    return c.buf + static_cast<size_t>(c.count) * c.channels;
}

inline void dsp_sinc_converter_commit(DspSincConverter& c, int frames) {
    c.count += std::max(0, std::min(frames, DSP_SINC_CONVERTER_FRAMES - c.count));
}

/** No more input: later outputs read silence past the end. */
inline void dsp_sinc_converter_end(DspSincConverter& c) {
    if (c.ended) return;
    c.ended = true;
    c.total = std::max<int64_t>(0, c.bufStart + c.count);
}

/** Output frames still owed once ended (ceil(total · out / in) - k), else -1. */
inline int64_t dsp_sinc_converter_remaining(const DspSincConverter& c) {
    if (!c.ended) return -1;
    const int64_t n = (c.total * c.outRate + c.inRate - 1) / c.inRate;
    return std::max<int64_t>(0, n - c.k);
}

/** Write up to `maxFrames` interleaved output frames to `out`; returns the count. */
inline int dsp_sinc_converter_pull(DspSincConverter& c, float* out, int maxFrames) {
    const int ch = c.channels;
    const int taps = 2 * c.half;
    const int64_t end = c.bufStart + c.count; // one past the last frame held
    int produced = 0;
    alignas(16) float window[2 * DSP_SINC_MAX_HALF_TAPS * DSP_SINC_MAX_CHANNELS];
    while (produced < maxFrames) {
        const int64_t num = c.k * c.inRate;
        const int64_t i = num / c.outRate;
        if (c.ended) {
            if (i >= c.total) break;
        } else if (i + c.half >= end) {
            break; // needs input not yet pushed
        }
        const double frac = static_cast<double>(num % c.outRate) / static_cast<double>(c.outRate);
        dsp_sinc_weights(frac, c.fc, c.half, c.w);
        const int64_t first = i - c.half + 1;
        const float* src;
        if (first >= c.bufStart && first + taps <= end) {
            src = c.buf + static_cast<size_t>(first - c.bufStart) * ch;
        } else {
            // Edges (before the pre-roll, past the end): gather with silence.
            for (int j = 0; j < taps; ++j) {
                const int64_t idx = first + j;
                float* dst = window + static_cast<size_t>(j) * ch;
                if (idx >= c.bufStart && idx < end) {
                    std::memcpy(dst, c.buf + static_cast<size_t>(idx - c.bufStart) * ch, sizeof(float) * ch);
                } else {
                    for (int q = 0; q < ch; ++q) dst[q] = 0.0f;
                }
            }
            src = window;
        }
        dsp_sinc_apply(src, ch, c.w, taps, out + static_cast<size_t>(produced) * ch);
        ++produced;
        ++c.k;
    }
    return produced;
}
