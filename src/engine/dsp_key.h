#pragma once
// Musical key from a harmonic pitch class profile (HPCP), and its Camelot code.
// Offline (track analysis worker): fed by the front end of dsp_onset.h, streams, allocates
// nothing.
//
//  1. Spectrum: 16384-point Hann STFT at about 22 kHz (0.74 s, 1.3 Hz bins), hop half of it.
//  2. HPCP: spectral peaks between 55 Hz and 4 kHz, weighted by how far they stand out of
//     the spectrum around them (which drops drums and noise), into 120 bins per octave
//     class, ten per semitone, kept apart in three registers (bass, middle, treble).
//  3. Tuning: the offset from A = 440 Hz at which the bins line up, then 12 pitch classes.
//  4. Key: correlation with a profile per mode, rotated to the twelve tonics. The profiles
//     start from the Krumhansl / Temperley idea; they were fitted (softmax over the 24 keys)
//     per register on the development half of the labelled data and keep that shape
//     (correlation 0.9 with Temperley's). On the same HPCP the published profiles score
//     0.55 to 0.6 where these reach 0.7 (MIREX weighted).

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

#include "dsp_fft.h"

constexpr int DSP_KEY_FFT = 16384;
constexpr int DSP_KEY_HOP = DSP_KEY_FFT / 2;
constexpr double DSP_KEY_MIN_HZ = 55.0;
constexpr double DSP_KEY_MAX_HZ = 4000.0;
constexpr int DSP_KEY_REGISTERS = 3;
/** Bins per semitone of the fine profile. */
constexpr int DSP_KEY_FINE = 10;
constexpr int DSP_KEY_BINS = 12 * DSP_KEY_FINE;
constexpr int DSP_KEY_COUNT = 24;

struct DspKey {
    bool found = false;
    /** 0..11 = C, C sharp, ... B. */
    int tonic = 0;
    bool minor = false;
    /** 0..1: the share of the evidence this key has among the 24. */
    double confidence = 0.0;
    /** Cents the track is tuned above A = 440 Hz (-50..50). */
    double tuningCents = 0.0;

    double rate = 0.0;
    float ring[DSP_KEY_FFT] = {};
    int fill = 0;
    double loudest = 0.0;
    double fine[DSP_KEY_REGISTERS][DSP_KEY_BINS] = {};
    /** Work arrays of one frame. */
    float mag[DSP_KEY_FFT / 2 + 1] = {};
    double sum[DSP_KEY_FFT / 2 + 2] = {};
};

inline void dsp_key_reset(DspKey& k, double rate) {
    std::memset(static_cast<void*>(&k), 0, sizeof k);
    k.rate = rate;
    k.fill = DSP_KEY_FFT / 2; // the first window is centred on frame 0
}

inline void dsp_key_frame(DspKey& k, DspFftState& fft) {
    const int half = DSP_KEY_FFT / 2;
    dsp_fft_plan(fft, DSP_KEY_FFT);
    for (int i = 0; i < DSP_KEY_FFT; ++i) {
        fft.re[0][i] = k.ring[i] * fft.hann[i];
        fft.im[0][i] = 0.0f;
    }
    const int out = dsp_fft_forward(fft);
    const float norm = (float)(2.0 / fft.windowSum);
    k.sum[0] = 0.0;
    for (int i = 0; i <= half; ++i) {
        const float re = fft.re[out][i], im = fft.im[out][i];
        k.mag[i] = norm * std::sqrt(re * re + im * im) + 1e-9f;
        k.sum[i + 1] = k.sum[i] + k.mag[i];
    }
    double frame[DSP_KEY_REGISTERS][DSP_KEY_BINS] = {};
    double total = 0.0;
    const int first = std::max(2, (int)(DSP_KEY_MIN_HZ * DSP_KEY_FFT / k.rate));
    const int last = std::min(half - 1, (int)(DSP_KEY_MAX_HZ * DSP_KEY_FFT / k.rate));
    for (int i = first; i < last; ++i) {
        if (k.mag[i] <= k.mag[i - 1] || k.mag[i] < k.mag[i + 1]) continue;
        // Peak position and height from a parabola through the log magnitudes.
        const double a = std::log((double)k.mag[i - 1]), b = std::log((double)k.mag[i]), c = std::log((double)k.mag[i + 1]);
        const double shift = 0.5 * (a - c) / (a - 2.0 * b + c - 1e-12);
        const double height = std::exp(b - 0.25 * (a - c) * shift);
        // The spectrum's mean within a tone on either side.
        const int lo = std::max(0, (int)(i * 0.89) - 2), hi = std::min(half, (int)(i * 1.12) + 3);
        const double around = (k.sum[hi] - k.sum[lo]) / (hi - lo);
        const double stands = std::max(0.0, std::min(1.0, (height / around - 1.0) / 4.0));
        if (stands <= 0.0) continue;
        const double weight = std::pow(height * stands, 0.75);
        const double pitch = 12.0 * std::log2((i + shift) * k.rate / DSP_KEY_FFT / 440.0) + 69.0;
        const int reg = pitch < 45.0 ? 0 : pitch < 69.0 ? 1 : 2; // below A2, up to A4, above
        const double at = pitch * DSP_KEY_FINE;
        const double base = std::floor(at), f = at - base;
        const int bin = (((int)base % DSP_KEY_BINS) + DSP_KEY_BINS) % DSP_KEY_BINS;
        frame[reg][bin] += weight * (1.0 - f);
        frame[reg][(bin + 1) % DSP_KEY_BINS] += weight * f;
        total += weight;
    }
    if (total <= 0.0) return;
    // Every frame counts about the same, so a loud chorus does not outvote the rest; near silence does not.
    k.loudest = std::max(k.loudest, total);
    const double scale = 1.0 / (total + 0.05 * k.loudest);
    for (int r = 0; r < DSP_KEY_REGISTERS; ++r)
        for (int i = 0; i < DSP_KEY_BINS; ++i) k.fine[r][i] += frame[r][i] * scale;
}

/** One mono sample at the front end's rate. */
inline void dsp_key_push(DspKey& k, DspFftState& fft, float x) {
    k.ring[k.fill++] = x;
    if (k.fill < DSP_KEY_FFT) return;
    dsp_key_frame(k, fft);
    std::memmove(k.ring, k.ring + DSP_KEY_HOP, sizeof(float) * (DSP_KEY_FFT - DSP_KEY_HOP));
    k.fill = DSP_KEY_FFT - DSP_KEY_HOP;
}

/** Step 3: `chroma`: twelve classes per register, each register over its own total. */
inline bool dsp_key_chroma(DspKey& k, double (&chroma)[DSP_KEY_REGISTERS][12]) {
    double re = 0.0, im = 0.0;
    for (int r = 0; r < DSP_KEY_REGISTERS; ++r)
        for (int i = 0; i < DSP_KEY_BINS; ++i) {
            const double turn = 2.0 * M_PI * (i % DSP_KEY_FINE) / DSP_KEY_FINE;
            re += k.fine[r][i] * std::cos(turn);
            im += k.fine[r][i] * std::sin(turn);
        }
    if (re == 0.0 && im == 0.0) return false;
    const double offset = std::atan2(im, re) / (2.0 * M_PI) * DSP_KEY_FINE;
    k.tuningCents = offset * 100.0 / DSP_KEY_FINE;
    double sums[DSP_KEY_REGISTERS] = {}, total = 0.0;
    for (int r = 0; r < DSP_KEY_REGISTERS; ++r) {
        for (int s = 0; s < 12; ++s) {
            double v = 0.0;
            for (int i = 0; i < DSP_KEY_BINS; ++i) {
                double d = i - (s * DSP_KEY_FINE + offset);
                d -= DSP_KEY_BINS * std::round(d / DSP_KEY_BINS);
                v += k.fine[r][i] * std::exp(-0.5 * (d / 1.8) * (d / 1.8));
            }
            chroma[r][s] = v;
            sums[r] += v;
        }
        total += sums[r];
    }
    if (total <= 0.0) return false;
    for (int r = 0; r < DSP_KEY_REGISTERS; ++r)
        for (int s = 0; s < 12; ++s) chroma[r][s] *= 12.0 / (sums[r] + 0.05 * total);
    return true;
}

/** Step 4: [major, minor][register][semitones above the tonic]. */
constexpr double DSP_KEY_PROFILE[2][DSP_KEY_REGISTERS][12] = {
    {{0.389, -0.144, -0.111, 0.238, 0.123, 0.042, -0.027, 0.123, -0.137, -0.241, -0.298, -0.160},
     {1.096, -0.086, 0.036, -0.756, 0.552, 0.035, -0.565, 0.711, -0.128, -0.432, -0.138, 0.118},
     {0.880, -0.789, 0.186, -1.132, 0.448, -0.629, -0.229, 0.801, -0.484, -0.013, -0.402, 0.275}},
    {{0.444, 0.038, -0.003, 0.059, -0.348, 0.006, -0.012, 0.147, 0.124, -0.304, -0.038, 0.091},
     {0.925, -0.457, 0.095, 0.432, -0.119, -0.383, -0.286, 0.623, -0.438, -0.976, 0.276, -0.137},
     {1.015, -0.645, 0.117, 0.352, -0.033, -0.246, -0.134, 0.824, -0.016, -0.581, 0.313, 0.121}}};
constexpr double DSP_KEY_MINOR_BIAS = -0.059;

/**
 * MIREX key score of saying `said` when `truth` is right (0..11 major, 12..23 minor):
 * 1 the same, 0.5 a fifth apart, 0.3 relative, 0.2 parallel.
 */
inline double dsp_key_score(int said, int truth) {
    if (said == truth) return 1.0;
    const int up = ((said % 12) - (truth % 12) + 12) % 12;
    const bool minorSaid = said >= 12, minorTruth = truth >= 12;
    if (minorSaid == minorTruth) return up == 5 || up == 7 ? 0.5 : 0.0;
    if (up == 0) return 0.2;
    return up == (minorTruth ? 3 : 9) ? 0.3 : 0.0;
}

inline void dsp_key_finish(DspKey& k, DspFftState& fft) {
    k.found = false;
    k.confidence = 0.0;
    // Silence up to a whole hop, and past the last window's centre.
    for (int i = 0; i < DSP_KEY_FFT / 2; ++i) dsp_key_push(k, fft, 0.0f);
    double chroma[DSP_KEY_REGISTERS][12];
    if (!dsp_key_chroma(k, chroma)) return;
    double p[DSP_KEY_COUNT], top = -1e300, sum = 0.0;
    for (int key = 0; key < DSP_KEY_COUNT; ++key) {
        const int mode = key / 12;
        p[key] = mode ? DSP_KEY_MINOR_BIAS : 0.0;
        for (int r = 0; r < DSP_KEY_REGISTERS; ++r)
            for (int s = 0; s < 12; ++s) p[key] += DSP_KEY_PROFILE[mode][r][s] * chroma[r][(key + s) % 12];
        top = std::max(top, p[key]);
    }
    for (double& v : p) sum += v = std::exp(v - top);
    // The key with the best expected score, not the likeliest: between C and G against a
    // lone F sharp, either of the first two is the more useful answer.
    int best = 0;
    double bestScore = -1.0;
    for (int said = 0; said < DSP_KEY_COUNT; ++said) {
        double v = 0.0;
        for (int truth = 0; truth < DSP_KEY_COUNT; ++truth) v += p[truth] * dsp_key_score(said, truth);
        if (v > bestScore) { bestScore = v; best = said; }
    }
    k.found = true;
    k.tonic = best % 12;
    k.minor = best >= 12;
    k.confidence = p[best] / sum;
}

/** Position on the Camelot wheel, 1..12: neighbours are a fifth apart, a relative pair shares its number. */
inline int dsp_key_camelot(int tonic, bool minor) {
    const int major = minor ? (tonic + 3) % 12 : tonic; // C major is 8B, each fifth up adds one
    return (major * 7 + 7) % 12 + 1;
}
