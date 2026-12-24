#pragma once
// Tempo, beats and a constant beat grid from the onset envelope of dsp_onset.h.
// Offline (track analysis worker): runs once per track over the whole envelope, uses only
// the arrays its owner hands it, allocates nothing.
//
//  1. Envelope: flux minus its local mean, half-wave rectified, level-normalised over 8 s.
//  2. Candidates: autocorrelation over 24 s windows -> a comb over eight beats of lag, times
//     a wide tempo prior -> its eight best peaks. The right tempo or an octave of it is
//     among them for 98 % of the development set.
//  3. Choice: which of the candidates is the beat (rather than its half, double or 3:2) is a
//     linear score over autocorrelation and Fourier-tempogram strengths around the
//     candidate. The weights were fitted (softmax over the candidates) on the development
//     half of the labelled data; see tests/native/rhythm/README.md.
//  4. Beats: dynamic programming (Ellis, "Beat Tracking by Dynamic Programming", 2007).
//  5. Grid: the one period for which the onsets of the whole track are most in step, from the
//     phases of the beat rate's first four harmonics in chunks of 4 s. `drift` is set when
//     they are not in step, or the tracked beats leave the grid: played by hand, tempo
//     changes, DJ mixes.
//  6. Beat phase and downbeat: the track folded onto one bar (4/4 assumed), scored against
//     where the low band and the full band accent. The downbeat is the weakest result here
//     (barMargin); a wrong one still leaves beats on beats.

#include <algorithm>
#include <cmath>
#include <cstdint>

#include "dsp_onset.h"

constexpr double DSP_TEMPO_MIN_BPM = 50.0;
constexpr double DSP_TEMPO_MAX_BPM = 210.0;
/** Autocorrelation window and longest lag: 24 s, eight beats at 50 BPM fit well inside. */
constexpr int DSP_TEMPO_ACF_FRAMES = 2048;
constexpr int DSP_TEMPO_FFT = 2 * DSP_TEMPO_ACF_FRAMES;
constexpr int DSP_TEMPO_LINES = DSP_TEMPO_ACF_FRAMES + 1;
/** Shorter than this (3 s) there is nothing to measure. */
constexpr int DSP_TEMPO_MIN_FRAMES = 256;
constexpr int DSP_TEMPO_CANDIDATES = 8;
constexpr int DSP_TEMPO_FEATURES = 12;
/** log-spaced tempo axis of the candidate search. */
constexpr double DSP_TEMPO_GRID_STEP = 0.004;
constexpr double DSP_TEMPO_GRID_MIN_BPM = 45.0;
constexpr int DSP_TEMPO_GRID = 408;
/** Ellis' tightness: the weight of the squared log deviation from the tempo period. */
constexpr double DSP_TEMPO_TIGHTNESS = 100.0;
/** Beats per bar. Only 4/4 is modelled. */
constexpr int DSP_TEMPO_BAR = 4;

/** Rhythm strengths of one envelope. */
struct DspTempogram {
    float acf[DSP_TEMPO_ACF_FRAMES] = {};
    /** Magnitude spectrum of the envelope, over its RMS line. */
    float line[DSP_TEMPO_LINES] = {};
};

/** The envelope's Fourier coefficients at the beat rate and its harmonics, over chunks of 4 s. */
constexpr int DSP_TEMPO_HARMONICS = 4;
constexpr double DSP_TEMPO_CHUNK_S = 4.0;
constexpr int DSP_TEMPO_MAX_CHUNKS = 1024;

struct DspTempoChunks {
    int count = 0;
    double frames = 0.0;
    float re[DSP_TEMPO_HARMONICS][DSP_TEMPO_MAX_CHUNKS] = {};
    float im[DSP_TEMPO_HARMONICS][DSP_TEMPO_MAX_CHUNKS] = {};
};

/** One bar folded over the track: 48 positions per beat (sixteenths and triplets are whole). */
constexpr int DSP_TEMPO_FOLD_BEAT = 48;
constexpr int DSP_TEMPO_FOLD = DSP_TEMPO_BAR * DSP_TEMPO_FOLD_BEAT;
constexpr int DSP_TEMPO_SLOTS = 16;
constexpr int DSP_TEMPO_BAR_FEATURES = 2 * DSP_TEMPO_SLOTS + 2;

struct DspTempoBar {
    float all[DSP_TEMPO_FOLD];
    float low[DSP_TEMPO_FOLD];
    float novelty[2][DSP_TEMPO_FOLD];
};

/** Work arrays of the steps; in the owner's heap, they would be half the module's stack. */
struct DspTempoScratch {
    double acc[DSP_TEMPO_ACF_FRAMES];
    double weight[DSP_TEMPO_ACF_FRAMES];
    double power[DSP_TEMPO_LINES];
    float penalty[DSP_TEMPO_ACF_FRAMES];
    DspTempoChunks chunks;
    DspTempoBar bar;
};

struct DspTempo {
    bool found = false;
    double bpm = 0.0;
    /** 0..1: how sure the tempo is, the choice between it and its half or double included. */
    double confidence = 0.0;
    /** 0..1: how sure the grid is, tempo and beat phase (not which beat starts the bar). */
    double gridConfidence = 0.0;
    /** The constant grid, seconds: beat k is at firstBeat + k * period, bars start at firstDownbeat. */
    double period = 0.0;
    double firstBeat = 0.0;
    double firstDownbeat = 0.0;
    /** The last grid beat with an onset, seconds: what follows is an outro without a beat. */
    double lastBeat = 0.0;
    /** The beats do not follow one constant grid. */
    bool drift = false;

    /** Tracked beats (seconds) in `beat`. */
    int beats = 0;
    /** Diagnostics the confidence is made of. */
    double margin = 0.0;
    double coherence = 0.0;
    double inliers = 0.0;
    double phaseMargin = 0.0;
    double barMargin = 0.0;

    double fps = 0.0;
    int frames = 0;
    /** Work arrays, DSP_ONSET_MAX_FRAMES long each. */
    float* env = nullptr;
    float* beat = nullptr;
    int32_t* back = nullptr;

    DspTempogram all, low;
    DspTempoScratch scratch;
    double candidate[DSP_TEMPO_CANDIDATES] = {};
    int candidates = 0;
};

/** Step 1: `x` -> onset strength in `out` (`tmp`: scratch of the same length). */
inline void dsp_tempo_envelope(const float* x, int n, double fps, float* tmp, float* out) {
    const int half = std::max(1, (int)std::lround(0.5 * fps));
    double sum = 0.0, total = 0.0;
    int lo = 0, hi = 0;
    for (int i = 0; i < n; ++i) {
        while (hi < std::min(n, i + half + 1)) sum += x[hi++];
        while (lo < i - half) sum -= x[lo++];
        tmp[i] = (float)std::max(0.0, x[i] - sum / (hi - lo));
        total += (double)tmp[i] * tmp[i];
    }
    const int wide = std::max(1, (int)std::lround(4.0 * fps));
    const double floor = 0.05 * total / std::max(1, n) + 1e-12;
    double energy = 0.0;
    lo = hi = 0;
    for (int i = 0; i < n; ++i) {
        while (hi < std::min(n, i + wide + 1)) { energy += (double)tmp[hi] * tmp[hi]; ++hi; }
        while (lo < i - wide) { energy -= (double)tmp[lo] * tmp[lo]; ++lo; }
        out[i] = (float)(tmp[i] / std::sqrt(std::max(0.0, energy / (hi - lo)) + floor));
    }
}

inline void dsp_tempogram(DspTempogram& g, DspTempoScratch& scratch, const float* env, int frames, DspFftState& fft) {
    const int L = DSP_TEMPO_ACF_FRAMES, N = DSP_TEMPO_FFT;
    double* acc = scratch.acc;
    double* weight = scratch.weight;
    double* power = scratch.power;
    std::fill_n(acc, L, 0.0);
    std::fill_n(weight, L, 0.0);
    std::fill_n(power, DSP_TEMPO_LINES, 0.0);
    dsp_fft_plan(fft, N);
    for (int start = 0; start == 0 || start + L / 2 < frames; start += L / 2) {
        const int len = std::min(L, frames - start);
        double mean = 0.0;
        for (int i = 0; i < len; ++i) mean += env[start + i];
        mean /= len;
        for (int i = 0; i < N; ++i) {
            fft.re[0][i] = i < len ? (float)(env[start + i] - mean) : 0.0f;
            fft.im[0][i] = 0.0f;
        }
        int out = dsp_fft_forward(fft);
        for (int i = 0; i < N; ++i) {
            const float p = fft.re[out][i] * fft.re[out][i] + fft.im[out][i] * fft.im[out][i];
            if (i < DSP_TEMPO_LINES) power[i] += p;
            fft.re[0][i] = p;
            fft.im[0][i] = 0.0f;
        }
        out = dsp_fft_forward(fft); // a power spectrum is even: forward is inverse up to scale
        for (int lag = 0; lag < len; ++lag) {
            acc[lag] += fft.re[out][lag];
            weight[lag] += len - lag;
        }
    }
    const double zero = weight[0] > 0.0 ? acc[0] / weight[0] : 0.0;
    for (int lag = 0; lag < L; ++lag)
        g.acf[lag] = zero > 0.0 && weight[lag] >= 32.0 ? (float)(acc[lag] / weight[lag] / zero) : 0.0f;
    double mean = 0.0;
    for (int i = 0; i < DSP_TEMPO_LINES; ++i) mean += power[i];
    mean = mean / DSP_TEMPO_LINES + 1e-12;
    for (int i = 0; i < DSP_TEMPO_LINES; ++i) g.line[i] = (float)std::sqrt(power[i] / mean);
}

/** Largest autocorrelation within a frame of `lag`. */
inline double dsp_tempo_acf_near(const DspTempogram& g, double lag) {
    double best = -1.0;
    const int from = (int)std::ceil(lag - 1.0);
    for (int i = from; i <= lag + 1.0; ++i)
        best = std::max(best, (double)g.acf[std::max(1, std::min(DSP_TEMPO_ACF_FRAMES - 2, i))]);
    return best;
}

inline double dsp_tempo_comb(const DspTempogram& g, double lag, int teeth) {
    double sum = 0.0;
    for (int k = 1; k <= teeth; ++k) sum += dsp_tempo_acf_near(g, k * lag);
    return sum / teeth;
}

/** log(1 + strength) of the envelope's periodicity at `hz`. */
inline double dsp_tempo_line(const DspTempogram& g, double hz, double fps) {
    const int i = std::max(1, std::min(DSP_TEMPO_LINES - 2, (int)std::lround(hz * DSP_TEMPO_FFT / fps)));
    return std::log1p((double)std::max(g.line[i], std::max(g.line[i - 1], g.line[i + 1])));
}

/** Step 2. */
inline void dsp_tempo_candidates(DspTempo& t) {
    double strength[DSP_TEMPO_GRID];
    for (int i = 0; i < DSP_TEMPO_GRID; ++i) {
        const double bpm = DSP_TEMPO_GRID_MIN_BPM * std::exp(DSP_TEMPO_GRID_STEP * i);
        const double octaves = std::log2(bpm / 125.0) / 1.2;
        strength[i] = dsp_tempo_comb(t.all, 60.0 * t.fps / bpm, 8) * std::exp(-0.5 * octaves * octaves);
    }
    double best[DSP_TEMPO_CANDIDATES];
    t.candidates = 0;
    for (int i = 1; i + 1 < DSP_TEMPO_GRID; ++i) {
        const double bpm = DSP_TEMPO_GRID_MIN_BPM * std::exp(DSP_TEMPO_GRID_STEP * i);
        if (bpm < DSP_TEMPO_MIN_BPM || bpm > DSP_TEMPO_MAX_BPM) continue;
        if (strength[i] <= 0.0 || strength[i] < strength[i - 1] || strength[i] < strength[i + 1]) continue;
        int at = t.candidates;
        while (at > 0 && best[at - 1] < strength[i]) --at;
        if (at >= DSP_TEMPO_CANDIDATES) continue;
        const int last = std::min(t.candidates, DSP_TEMPO_CANDIDATES - 1);
        for (int k = last; k > at; --k) { best[k] = best[k - 1]; t.candidate[k] = t.candidate[k - 1]; }
        best[at] = strength[i];
        t.candidate[at] = bpm;
        t.candidates = last + 1;
    }
}

/** Step 3: what the choice looks at, in the order of DSP_TEMPO_WEIGHTS. */
inline void dsp_tempo_features(const DspTempo& t, double bpm, double (&f)[DSP_TEMPO_FEATURES]) {
    const double lag = 60.0 * t.fps / bpm, hz = bpm / 60.0;
    const double x = std::log2(bpm / 120.0);
    f[0] = dsp_tempo_comb(t.all, lag, 8);
    f[1] = dsp_tempo_comb(t.low, lag, 4);
    f[2] = dsp_tempo_line(t.all, hz, t.fps);
    f[3] = dsp_tempo_line(t.all, 2.0 * hz, t.fps);
    f[4] = dsp_tempo_line(t.all, 4.0 * hz, t.fps);
    f[5] = dsp_tempo_line(t.all, 0.5 * hz, t.fps);
    f[6] = dsp_tempo_line(t.all, 1.5 * hz, t.fps);
    f[7] = dsp_tempo_line(t.low, hz, t.fps);
    f[8] = dsp_tempo_line(t.low, 2.0 * hz, t.fps);
    f[9] = dsp_tempo_line(t.low, 0.5 * hz, t.fps);
    f[10] = x;
    f[11] = x * x;
}

constexpr double DSP_TEMPO_WEIGHTS[DSP_TEMPO_FEATURES] = {3.147, 2.917, 0.340, 0.499, 1.272, 0.638, 0.599, 0.394, 0.301, 0.653, -0.449, -3.522};

/** Step 3: index of the chosen candidate; `margin` = its softmax share. */
inline int dsp_tempo_choose(DspTempo& t) {
    double score[DSP_TEMPO_CANDIDATES];
    int best = 0;
    for (int i = 0; i < t.candidates; ++i) {
        double f[DSP_TEMPO_FEATURES];
        dsp_tempo_features(t, t.candidate[i], f);
        score[i] = 0.0;
        for (int k = 0; k < DSP_TEMPO_FEATURES; ++k) score[i] += DSP_TEMPO_WEIGHTS[k] * f[k];
        if (score[i] > score[best]) best = i;
    }
    double sum = 0.0;
    for (int i = 0; i < t.candidates; ++i) sum += std::exp(score[i] - score[best]);
    t.margin = 1.0 / sum;
    return best;
}

/**
 * The beat period in frames, sharpened within two per cent on the autocorrelation at all
 * its multiples up to 18 s: a fraction of a frame there is that much less per beat.
 */
inline double dsp_tempo_refine(const DspTempogram& g, double period) {
    const int teeth = std::max(1, (int)(0.75 * DSP_TEMPO_ACF_FRAMES / period));
    const double step = 0.4 / teeth;
    const int reach = (int)std::ceil(0.02 * period / step);
    double best = -1e9, at = period;
    for (int i = -reach; i <= reach; ++i) {
        const double p = period + i * step;
        double sum = 0.0;
        for (int k = 1; k <= teeth; ++k) {
            const int lag = std::min(DSP_TEMPO_ACF_FRAMES - 2, (int)(k * p));
            const double f = k * p - lag;
            sum += (1.0 - f) * g.acf[lag] + f * g.acf[lag + 1];
        }
        if (sum > best) { best = sum; at = p; }
    }
    return at;
}

/** Step 4: beats of period about `period` frames through env -> t.beat (frames, fractional). */
inline void dsp_tempo_track(DspTempo& t, double period) {
    const int n = t.frames;
    // The scores share the beats' array: walking back, beat number k is written at k <= its frame.
    float* score = t.beat;
    // Ellis smooths the envelope with a Gaussian of period / 32.
    const double sigma = std::max(0.5, period / 32.0);
    constexpr int REACH = 16;
    double kernel[REACH + 1];
    const int reach = std::min(REACH, (int)std::ceil(3.0 * sigma));
    for (int i = 0; i <= reach; ++i) kernel[i] = std::exp(-0.5 * (i / sigma) * (i / sigma));
    auto smooth = [&](int i) {
        double v = kernel[0] * t.env[i];
        for (int d = 1; d <= reach; ++d) {
            if (i >= d) v += kernel[d] * t.env[i - d];
            if (i + d < n) v += kernel[d] * t.env[i + d];
        }
        return v;
    };
    double mean = 0.0, sq = 0.0;
    for (int i = 0; i < n; ++i) { const double v = smooth(i); mean += v; sq += v * v; }
    mean /= n;
    const double scale = 1.0 / std::sqrt(std::max(1e-12, sq / n - mean * mean));

    const int near = std::max(1, (int)std::lround(0.5 * period)), far = std::max(near + 1, (int)std::lround(2.0 * period));
    float* penalty = t.scratch.penalty;
    for (int d = near; d <= far; ++d) {
        const double l = std::log(d / period);
        penalty[d] = (float)(-DSP_TEMPO_TIGHTNESS * l * l);
    }
    for (int i = 0; i < n; ++i) {
        float best = 0.0f; // starting here costs nothing: the beats before are silence
        int from = -1;
        for (int d = near; d <= far && d <= i; ++d) {
            const float v = score[i - d] + penalty[d];
            if (v > best) { best = v; from = i - d; }
        }
        score[i] = best + (float)(smooth(i) * scale);
        t.back[i] = from;
    }
    int end = n - 1;
    for (int i = std::max(0, n - (int)std::ceil(period)); i < n; ++i)
        if (score[i] > score[end]) end = i;
    int count = 0;
    for (int i = end; i >= 0; i = t.back[i]) ++count;
    t.beats = count;
    for (int i = end; i >= 0; i = t.back[i]) {
        // Sub-frame position from a parabola through the smoothed envelope.
        double at = i;
        if (i > 0 && i + 1 < n) {
            const double a = smooth(i - 1), b = smooth(i), c = smooth(i + 1), bend = a - 2.0 * b + c;
            if (b >= a && b >= c && bend < 0.0) at += 0.5 * (a - c) / bend;
        }
        t.beat[--count] = (float)at;
    }
}

// --- step 5: the constant grid ---------------------------------------------------------

/** The grid is looked for this far (a fraction) around the autocorrelation's period. */
constexpr double DSP_TEMPO_GRID_SPAN = 0.004;

/** Length of the chunks' vector sum when the beat rate is off by `df` cycles per frame. */
inline double dsp_tempo_coherence(const DspTempoChunks& c, double df) {
    double total = 0.0;
    for (int h = 0; h < DSP_TEMPO_HARMONICS; ++h) {
        const double turn = -2.0 * M_PI * (h + 1) * df * c.frames;
        const double cr = std::cos(turn), ci = std::sin(turn);
        double wr = 1.0, wi = 0.0, re = 0.0, im = 0.0;
        for (int j = 0; j < c.count; ++j) {
            re += wr * c.re[h][j] - wi * c.im[h][j];
            im += wr * c.im[h][j] + wi * c.re[h][j];
            const double next = wr * cr - wi * ci;
            wi = wr * ci + wi * cr;
            wr = next;
        }
        total += std::sqrt(re * re + im * im);
    }
    return total;
}

/**
 * The beat period for which the whole track's onsets are most in step, starting from
 * `period`. A line through the tracked beats slips when the tracker does (a breakdown, a
 * switch to the offbeat); the harmonics' phases do not. `coherence` = 1 when every chunk
 * agrees, about 1 / sqrt(chunks) for noise.
 */
inline double dsp_tempo_fit(DspTempo& t, double period) {
    DspTempoChunks& c = t.scratch.chunks;
    const int size = (int)std::lround(DSP_TEMPO_CHUNK_S * t.fps);
    c.count = std::max(1, std::min(DSP_TEMPO_MAX_CHUNKS, t.frames / size));
    c.frames = size;
    const double f0 = 1.0 / period;
    double magnitude = 0.0;
    for (int h = 0; h < DSP_TEMPO_HARMONICS; ++h) {
        const double turn = -2.0 * M_PI * (h + 1) * f0;
        const double cr = std::cos(turn), ci = std::sin(turn);
        for (int j = 0; j < c.count; ++j) {
            const int from = j * size, to = std::min(t.frames, from + size);
            double mean = 0.0;
            for (int i = from; i < to; ++i) mean += t.env[i];
            mean /= std::max(1, to - from);
            const double start = turn * from;
            double wr = std::cos(start), wi = std::sin(start), re = 0.0, im = 0.0;
            for (int i = from; i < to; ++i) {
                const double v = t.env[i] - mean;
                re += v * wr;
                im += v * wi;
                const double next = wr * cr - wi * ci;
                wi = wr * ci + wi * cr;
                wr = next;
            }
            c.re[h][j] = (float)re;
            c.im[h][j] = (float)im;
            magnitude += std::sqrt(re * re + im * im);
        }
    }
    const double length = (double)c.count * size;
    double step = std::min(DSP_TEMPO_GRID_SPAN * f0 / 8.0, 1.0 / (32.0 * length));
    const int reach = (int)std::ceil(DSP_TEMPO_GRID_SPAN * f0 / step);
    double best = -1.0, at = 0.0;
    for (int i = -reach; i <= reach; ++i) {
        const double v = dsp_tempo_coherence(c, i * step);
        if (v > best) { best = v; at = i * step; }
    }
    for (int i = 0; i < 12; ++i) { // close in on the top
        step *= 0.5;
        for (double side : {at - step, at + step}) {
            const double v = dsp_tempo_coherence(c, side);
            if (v > best) { best = v; at = side; }
        }
    }
    t.coherence = magnitude > 0.0 ? best / magnitude : 0.0;
    return 1.0 / (f0 + at);
}

// --- step 6: beat phase and downbeat ---------------------------------------------------


/** Mean of `x` at each position of the bar, smoothed (sigma 1.5 positions), over its own mean. */
inline void dsp_tempo_fold(const float* x, int frames, double period, float (&out)[DSP_TEMPO_FOLD]) {
    double sum[DSP_TEMPO_FOLD] = {}, weight[DSP_TEMPO_FOLD] = {};
    for (int i = 0; i < frames; ++i) {
        const double bar = i / (DSP_TEMPO_BAR * period);
        const double at = (bar - std::floor(bar)) * DSP_TEMPO_FOLD;
        const int k = std::min(DSP_TEMPO_FOLD - 1, (int)at), next = (k + 1) % DSP_TEMPO_FOLD;
        const double f = at - k;
        sum[k] += (1.0 - f) * x[i]; weight[k] += 1.0 - f;
        sum[next] += f * x[i]; weight[next] += f;
    }
    double mean = 0.0;
    for (int k = 0; k < DSP_TEMPO_FOLD; ++k) sum[k] /= std::max(1e-9, weight[k]);
    double kernel[13], norm = 0.0;
    for (int d = -6; d <= 6; ++d) norm += kernel[d + 6] = std::exp(-0.5 * d * d / (1.5 * 1.5));
    for (int k = 0; k < DSP_TEMPO_FOLD; ++k) {
        double v = 0.0;
        for (int d = -6; d <= 6; ++d) v += kernel[d + 6] * sum[(k + d + DSP_TEMPO_FOLD) % DSP_TEMPO_FOLD];
        out[k] = (float)(v / norm);
        mean += out[k] / DSP_TEMPO_FOLD;
    }
    for (float& v : out) v = (float)(v / (mean + 1e-6));
}

/**
 * How much `x` changes from one bar to the next when bars start at each position. Sections,
 * fills and drops change on the bar line; cut anywhere else, the change is spread over two bars.
 */
inline void dsp_tempo_novelty(const float* x, int frames, double period, float (&out)[DSP_TEMPO_FOLD]) {
    const double bar = DSP_TEMPO_BAR * period;
    double sum[DSP_TEMPO_FOLD] = {}, mean = 0.0;
    for (int k = 0; k < DSP_TEMPO_FOLD; ++k) {
        double at = bar * k / DSP_TEMPO_FOLD, last = 0.0;
        int i = (int)std::ceil(at), bars = 0;
        for (; at + bar < frames; at += bar, ++bars) {
            double level = 0.0;
            int n = 0;
            for (; i < at + bar; ++i, ++n) level += x[i];
            level /= std::max(1, n);
            if (bars > 0) sum[k] += (level - last) * (level - last);
            last = level;
        }
        sum[k] /= std::max(1, bars - 1);
        mean += sum[k] / DSP_TEMPO_FOLD;
    }
    for (int k = 0; k < DSP_TEMPO_FOLD; ++k) out[k] = mean > 1e-9 ? (float)(sum[k] / mean) : 1.0f;
}

/** What the bar line choice looks at when the bar starts at position `at`. */
inline double dsp_tempo_bar_feature(const DspTempoBar& b, int at, int feature) {
    if (feature >= 2 * DSP_TEMPO_SLOTS) return b.novelty[feature - 2 * DSP_TEMPO_SLOTS][at];
    const int slot = feature % DSP_TEMPO_SLOTS;
    const int k = (at + slot * DSP_TEMPO_FOLD / DSP_TEMPO_SLOTS) % DSP_TEMPO_FOLD;
    return feature < DSP_TEMPO_SLOTS ? b.all[k] : b.low[k];
}

/**
 * How the sixteenths of a bar score as its line-up, and the two novelties: fitted (softmax
 * over the 192 positions) on the development half of the loops, tiled and layered into
 * arrangements with sections that start anywhere in the file.
 */
constexpr double DSP_TEMPO_BAR_WEIGHTS[DSP_TEMPO_BAR_FEATURES] = {
    // all bands, sixteenth by sixteenth
    0.169, -0.082, 0.154, 0.090, 0.270, 0.055, 0.173, -0.027,
    0.190, 0.092, 0.088, 0.082, 0.267, -0.087, 0.148, 0.047,
    // low band
    0.334, -0.138, -0.033, 0.016, 0.003, -0.142, 0.102, 0.114,
    0.055, -0.006, 0.127, 0.059, 0.051, 0.066, 0.068, 0.012,
    // bar-to-bar change: all bands, low band
    0.039, -0.013};

/** Step 6: position (0..DSP_TEMPO_FOLD, fractional) of the bar line in the folded bar. */
inline double dsp_tempo_bar_line(DspTempo& t, const DspTempoBar& b) {
    double score[DSP_TEMPO_FOLD];
    int best = 0;
    for (int k = 0; k < DSP_TEMPO_FOLD; ++k) {
        score[k] = 0.0;
        for (int f = 0; f < DSP_TEMPO_BAR_FEATURES; ++f) score[k] += DSP_TEMPO_BAR_WEIGHTS[f] * dsp_tempo_bar_feature(b, k, f);
        if (score[k] > score[best]) best = k;
    }
    // The share of the softmax at this beat phase, and at this bar line.
    double sum = 0.0, beat = 0.0, bar = 0.0;
    for (int k = 0; k < DSP_TEMPO_FOLD; ++k) {
        const double p = std::exp(score[k] - score[best]);
        const int off = (k - best + DSP_TEMPO_FOLD + DSP_TEMPO_FOLD_BEAT / 8) % DSP_TEMPO_FOLD;
        sum += p;
        if (off % DSP_TEMPO_FOLD_BEAT <= DSP_TEMPO_FOLD_BEAT / 4) beat += p;
        if (off <= DSP_TEMPO_FOLD_BEAT / 4) bar += p;
    }
    t.phaseMargin = beat / sum;
    t.barMargin = bar / sum;
    const double a = score[(best + DSP_TEMPO_FOLD - 1) % DSP_TEMPO_FOLD], c = score[(best + 1) % DSP_TEMPO_FOLD];
    const double bend = a - 2.0 * score[best] + c;
    return best + (bend < 0.0 ? 0.5 * (a - c) / bend : 0.0);
}

// --- the whole thing -------------------------------------------------------------------

/** Distance of a beat from the grid that still counts as on it: 35 ms, but never over a tenth of a beat. */
constexpr double DSP_TEMPO_GRID_TOLERANCE_S = 0.035;

/**
 * Share of the tracked beats on the grid, each counted as much as its onset. Beats half way
 * between count as well: in a breakdown the tracker may follow the offbeat, the tempo still holds.
 */
inline double dsp_tempo_inliers(const DspTempo& t, double period, double phase) {
    const double half = 0.5 * period;
    const double tolerance = std::min(DSP_TEMPO_GRID_TOLERANCE_S * t.fps, 0.1 * period);
    double on = 0.0, total = 0.0;
    for (int i = 0; i < t.beats; ++i) {
        const int at = std::max(1, std::min(t.frames - 2, (int)std::lround(t.beat[i])));
        const double g = std::min(1.0, (double)std::max(t.env[at], std::max(t.env[at - 1], t.env[at + 1])));
        const double k = (t.beat[i] - phase) / half;
        total += g;
        if (std::abs(k - std::round(k)) * half <= tolerance) on += g;
    }
    return total > 0.0 ? on / total : 0.0;
}

/**
 * The last beat of the grid that has at least half the usual onset (frames; `phase` when
 * none has). The envelope is levelled over 8 s, so a fade-out keeps its beats.
 */
inline double dsp_tempo_last_beat(const DspTempo& t, double period, double phase) {
    auto strength = [&](double at) {
        const int i = (int)std::lround(at);
        float v = 0.0f;
        for (int k = std::max(0, i - 2); k <= std::min(t.frames - 1, i + 2); ++k) v = std::max(v, t.env[k]);
        return (double)v;
    };
    const double first = phase - std::floor(phase / period) * period;
    const int count = std::max(0, (int)std::floor((t.frames - 1 - first) / period) + 1);
    double mean = 0.0;
    for (int k = 0; k < count; ++k) mean += strength(first + k * period);
    mean /= std::max(1, count);
    for (int k = count - 1; k >= 0; --k)
        if (strength(first + k * period) >= 0.5 * mean) return first + k * period;
    return first;
}

/**
 * The onset envelope peaks this long after the attack that caused it (the flux compares
 * windows 23 ms apart): measured on loops cut at the attack.
 */
constexpr double DSP_TEMPO_ONSET_DELAY_S = 0.005;

/**
 * Confidence and drift from what the steps measured. "Steady" is a logistic over the
 * coherence of the grid fit and the share of beats on the grid, fitted on arranged loops
 * and electronic tracks against the same with a wandering tempo and against medleys.
 */
inline void dsp_tempo_judge(DspTempo& t, bool truncated) {
    const double steady = 1.0 / (1.0 + std::exp(8.41 - 8.11 * t.coherence - 3.42 * t.inliers));
    t.confidence = t.margin;
    t.gridConfidence = steady * t.phaseMargin;
    t.drift = truncated || steady < 0.5;
}

/**
 * Analyse the envelope of `o`. The envelope's arrays are used up: afterwards `o.low` holds
 * other data. `t.env`, `t.beat` and `t.back` must be DSP_ONSET_MAX_FRAMES long.
 */
inline void dsp_tempo_analyze(DspTempo& t, DspOnset& o, DspFftState& fft) {
    t.found = false;
    t.drift = false;
    t.bpm = t.confidence = t.gridConfidence = t.period = t.firstBeat = t.firstDownbeat = t.lastBeat = 0.0;
    t.margin = t.coherence = t.inliers = t.phaseMargin = t.barMargin = 0.0;
    t.beats = 0;
    t.frames = o.frames;
    t.fps = o.fps;
    if (t.frames < DSP_TEMPO_MIN_FRAMES) return;

    dsp_tempo_envelope(o.low, t.frames, t.fps, t.beat, t.env);
    dsp_tempogram(t.low, t.scratch, t.env, t.frames, fft);
    dsp_tempo_envelope(o.flux, t.frames, t.fps, t.beat, t.env);
    dsp_tempogram(t.all, t.scratch, t.env, t.frames, fft);
    dsp_tempo_candidates(t);
    if (t.candidates == 0) return;
    const double rough = 60.0 * t.fps / t.candidate[dsp_tempo_choose(t)];
    const double period = dsp_tempo_fit(t, dsp_tempo_refine(t.all, rough));

    DspTempoBar& bar = t.scratch.bar;
    dsp_tempo_novelty(o.flux, t.frames, period, bar.novelty[0]);
    dsp_tempo_novelty(o.low, t.frames, period, bar.novelty[1]);
    dsp_tempo_fold(t.env, t.frames, period, bar.all);
    dsp_tempo_envelope(o.low, t.frames, t.fps, t.beat, o.low);
    dsp_tempo_fold(o.low, t.frames, period, bar.low);
    const double line = dsp_tempo_bar_line(t, bar) / DSP_TEMPO_FOLD_BEAT * period;

    dsp_tempo_track(t, period);
    t.inliers = dsp_tempo_inliers(t, period, line);
    for (int i = 0; i < t.beats; ++i) t.beat[i] = (float)std::max(0.0, t.beat[i] / t.fps - DSP_TEMPO_ONSET_DELAY_S);

    t.found = true;
    t.bpm = 60.0 * t.fps / period;
    t.period = period / t.fps;
    const double barSeconds = DSP_TEMPO_BAR * t.period, at = line / t.fps - DSP_TEMPO_ONSET_DELAY_S;
    t.firstDownbeat = at - std::floor(at / barSeconds) * barSeconds;
    t.firstBeat = t.firstDownbeat - std::floor(t.firstDownbeat / t.period) * t.period;
    t.lastBeat = std::max(0.0, dsp_tempo_last_beat(t, period, line) / t.fps - DSP_TEMPO_ONSET_DELAY_S);
    dsp_tempo_judge(t, o.truncated);
}
