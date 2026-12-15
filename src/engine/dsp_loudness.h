#pragma once
// EBU R128 / ITU-R BS.1770-4 momentary (400 ms) and short-term (3 s) loudness of
// the speaker PCM, read from the analysis ring on a reader thread
// (src/audio/loudnessMeter.ts through src/dsp/dsp_wasm_entry.cpp), and the
// whole-programme measurement of the track analysis worker (integrated loudness,
// loudness range, true peak; DspLoudnessProgram at the end of this file). The
// audio callback never calls into this header: it only memcpy's into the ring.
//
// Same filter and channel weighting as libebur128 1.2.6 (MIT), the reference it
// is tested against: the K-weighting pre-filter and RLB high-pass are derived
// for any sample rate from libebur128's analog prototype constants, and the
// default channel map matches ebur128_init_channel_map() for 1-6 channels.
// libebur128 keeps the whole 3 s window as per-channel doubles (2.2 MiB at
// 48 kHz stereo, 35 MiB at 8 ch / 192 kHz), which a fixed-heap module cannot
// hold. BS.1770 gating blocks are made of 100 ms steps, so this keeps one
// weighted mean-square sum per 100 ms block instead: fixed size, no allocation,
// and the momentary / short-term values equal libebur128's at every 100 ms
// boundary (tests/native/dsp_loudness_test.cpp).

#include <cmath>
#include <cstdint>

constexpr int DSP_LOUDNESS_MAX_CHANNELS = 8;
/** Short-term window: 30 blocks of 100 ms. Momentary uses the newest 4. */
constexpr int DSP_LOUDNESS_BLOCKS = 30;
constexpr int DSP_LOUDNESS_MOMENTARY_BLOCKS = 4;

struct DspLoudness {
    int channels = 0;
    int sampleRate = 0;
    /** libebur128 samples_in_100ms: (rate + 5) / 10. */
    int blockFrames = 0;
    double weight[DSP_LOUDNESS_MAX_CHANNELS] = {};
    // K-weighting: high-shelf pre-filter then RLB high-pass, TDF-II per channel.
    double shelfB[3] = {}, shelfA[3] = {};
    double hpB[3] = {}, hpA[3] = {};
    double z[DSP_LOUDNESS_MAX_CHANNELS][4] = {};
    /** Weighted sum of squares in the block being filled. */
    double partial = 0.0;
    int partialFrames = 0;
    int channelPos = 0;
    /** Mean square (channel-weighted) of each finished 100 ms block, ring. */
    double blocks[DSP_LOUDNESS_BLOCKS] = {};
    int newestBlock = -1;
    /** Finished blocks since the last reset (saturates at DSP_LOUDNESS_BLOCKS). */
    int filledBlocks = 0;
    /** Finished blocks since the last reset (does not saturate). */
    unsigned long long finishedBlocks = 0;
};

/**
 * BS.1770-4 channel weights for the interleave the analysis ring carries
 * (Web Audio 'speakers' order; FLAC / WAVE order beyond 5.1). 1-6 channels match
 * libebur128's default map: L R C LFE Ls Rs, LFE excluded, surrounds 1.41.
 * 7.1 (L R C LFE Lb Rb Ls Rs) and 6.1 (L R C LFE Cb Ls Rs) weight the side
 * surrounds (±90°) 1.41 and the backs 1.0, per the BS.1770-4 azimuth table;
 * libebur128 would ignore channels past the sixth.
 */
inline double dsp_loudness_channel_weight(int channels, int index) {
    if (channels == 4) return index >= 2 ? 1.41 : 1.0;
    if (channels == 5) return index >= 3 ? 1.41 : 1.0;
    if (index == 3 && channels >= 6) return 0.0; // LFE
    if (channels == 6) return index >= 4 ? 1.41 : 1.0;
    if (channels == 7) return index >= 5 ? 1.41 : 1.0;
    if (channels == 8) return index >= 6 ? 1.41 : 1.0;
    return 1.0;
}

/** Clear history and set up the filters for a stream format. */
inline void dsp_loudness_reset(DspLoudness& m, int channels, int sampleRate) {
    m = DspLoudness{};
    if (channels <= 0 || sampleRate <= 0) return;
    m.channels = channels < DSP_LOUDNESS_MAX_CHANNELS ? channels : DSP_LOUDNESS_MAX_CHANNELS;
    m.sampleRate = sampleRate;
    m.blockFrames = (sampleRate + 5) / 10;
    for (int c = 0; c < m.channels; ++c) m.weight[c] = dsp_loudness_channel_weight(m.channels, c);

    // libebur128 ebur128_init_filter(), kept as two biquads instead of one
    // 4th-order section (same transfer function, better conditioned).
    double f0 = 1681.974450955533;
    const double G = 3.999843853973347;
    double Q = 0.7071752369554196;
    double K = std::tan(M_PI * f0 / (double)sampleRate);
    const double Vh = std::pow(10.0, G / 20.0);
    const double Vb = std::pow(Vh, 0.4996667741545416);
    double a0 = 1.0 + K / Q + K * K;
    m.shelfB[0] = (Vh + Vb * K / Q + K * K) / a0;
    m.shelfB[1] = 2.0 * (K * K - Vh) / a0;
    m.shelfB[2] = (Vh - Vb * K / Q + K * K) / a0;
    m.shelfA[0] = 1.0;
    m.shelfA[1] = 2.0 * (K * K - 1.0) / a0;
    m.shelfA[2] = (1.0 - K / Q + K * K) / a0;

    f0 = 38.13547087602444;
    Q = 0.5003270373238773;
    K = std::tan(M_PI * f0 / (double)sampleRate);
    a0 = 1.0 + K / Q + K * K;
    m.hpB[0] = 1.0;
    m.hpB[1] = -2.0;
    m.hpB[2] = 1.0;
    m.hpA[0] = 1.0;
    m.hpA[1] = 2.0 * (K * K - 1.0) / a0;
    m.hpA[2] = (1.0 - K / Q + K * K) / a0;
}

/** Feed interleaved f32 (`numFloats` need not be frame-aligned). */
inline void dsp_loudness_push(DspLoudness& m, const float* samples, int numFloats) {
    if (m.channels <= 0) return;
    for (int i = 0; i < numFloats; ++i) {
        const int c = m.channelPos;
        double* z = m.z[c];
        const double x = samples[i];
        const double y1 = m.shelfB[0] * x + z[0];
        z[0] = m.shelfB[1] * x - m.shelfA[1] * y1 + z[1];
        z[1] = m.shelfB[2] * x - m.shelfA[2] * y1;
        const double y2 = m.hpB[0] * y1 + z[2];
        z[2] = m.hpB[1] * y1 - m.hpA[1] * y2 + z[3];
        z[3] = m.hpB[2] * y1 - m.hpA[2] * y2;
        m.partial += m.weight[c] * y2 * y2;
        if (++m.channelPos < m.channels) continue;
        m.channelPos = 0;
        if (++m.partialFrames < m.blockFrames) continue;
        m.newestBlock = (m.newestBlock + 1) % DSP_LOUDNESS_BLOCKS;
        m.blocks[m.newestBlock] = m.partial / (double)m.blockFrames;
        if (m.filledBlocks < DSP_LOUDNESS_BLOCKS) ++m.filledBlocks;
        ++m.finishedBlocks;
        m.partial = 0.0;
        m.partialFrames = 0;
    }
}

/** Mean square (channel-weighted) of the newest `count` 100 ms blocks; NaN until that much audio arrived. */
inline double dsp_loudness_window_energy(const DspLoudness& m, int count) {
    if (count <= 0 || count > DSP_LOUDNESS_BLOCKS || m.filledBlocks < count) return NAN;
    double sum = 0.0;
    for (int k = 0; k < count; ++k) {
        sum += m.blocks[(m.newestBlock - k + DSP_LOUDNESS_BLOCKS) % DSP_LOUDNESS_BLOCKS];
    }
    return sum / (double)count;
}

/** LUFS of the newest `count` 100 ms blocks; NaN until that much audio arrived, -inf for silence. */
inline double dsp_loudness_window(const DspLoudness& m, int count) {
    const double energy = dsp_loudness_window_energy(m, count);
    if (std::isnan(energy)) return NAN;
    if (!(energy > 0.0)) return -INFINITY;
    return 10.0 * std::log10(energy) - 0.691;
}

inline double dsp_loudness_momentary(const DspLoudness& m) {
    return dsp_loudness_window(m, DSP_LOUDNESS_MOMENTARY_BLOCKS);
}

inline double dsp_loudness_short_term(const DspLoudness& m) {
    return dsp_loudness_window(m, DSP_LOUDNESS_BLOCKS);
}

// --- Whole-programme measurement (track analysis) ----------------------------
//
// Integrated loudness (BS.1770-4 gated), loudness range (EBU Tech 3342) and
// sample / true peak of a whole file, for the track analysis worker
// (src/workers/trackAnalysisWorker.ts). Same blocks and gates as libebur128 1.2.6:
//
//   * gating blocks: 400 ms, a new one every 100 ms (the momentary window above);
//     absolute gate -70 LUFS, relative gate -10 LU below the absolute-gated mean.
//   * LRA: short-term (3 s) values every 1 s from the first 3 s; absolute gate
//     -70 LUFS, relative gate -20 LU; the range is the 95th minus the 10th
//     percentile of what passes.
//   * true peak: libebur128's 49-tap Hann-windowed sinc interpolator, 4x below
//     96 kHz, 2x below 192 kHz, the sample peak at 192 kHz and above.
//
// libebur128 keeps every block (unbounded) or a 0.1 LU histogram of them. Fixed
// memory here too, but every bin also keeps the exact energy sum of its blocks,
// so the gates' means are exact and only the blocks in the one bin that holds a
// relative threshold can land on the wrong side of it (0.02 LU bins). Percentiles
// read the mean energy of their bin. tests/native/dsp_loudness_test.cpp pins the
// EBU Tech 3341 / 3342 cases; libebur128 agrees to well under 0.1 LU.

constexpr int DSP_PROGRAM_BINS = 5000;
constexpr double DSP_PROGRAM_MIN_LUFS = -70.0;
constexpr double DSP_PROGRAM_BIN_LU = 0.02;
/** Short-term values every 10 blocks (1 s), like libebur128. */
constexpr int DSP_PROGRAM_SHORT_TERM_HOP = 10;
constexpr int DSP_TRUE_PEAK_TAPS = 49;
constexpr int DSP_TRUE_PEAK_MAX_DELAY = (DSP_TRUE_PEAK_TAPS + 1) / 2; // factor 2

struct DspLoudnessHistogram {
    uint32_t count[DSP_PROGRAM_BINS] = {};
    /** Sum of the energies (mean squares) of the blocks in each bin. */
    double energy[DSP_PROGRAM_BINS] = {};
    unsigned long long total = 0;
    double totalEnergy = 0.0;
};

struct DspTruePeak {
    int factor = 1;
    int delay = 0;
    int channels = 0;
    int count[4] = {};
    int index[4][DSP_TRUE_PEAK_MAX_DELAY] = {};
    double coeff[4][DSP_TRUE_PEAK_MAX_DELAY] = {};
    float z[DSP_LOUDNESS_MAX_CHANNELS][DSP_TRUE_PEAK_MAX_DELAY] = {};
    int zi = 0;
    int channelPos = 0;
    double peak = 0.0;
};

struct DspLoudnessProgram {
    DspLoudness meter;
    DspLoudnessHistogram blocks;
    DspLoudnessHistogram shortTerm;
    DspTruePeak truePeak;
    double samplePeak = 0.0;
    unsigned long long samples = 0;
};

inline double dsp_loudness_to_energy(double lufs) { return std::pow(10.0, (lufs + 0.691) / 10.0); }
inline double dsp_loudness_from_energy(double energy) {
    return energy > 0.0 ? 10.0 * std::log10(energy) - 0.691 : -INFINITY;
}

/** Bin of an energy at or above the absolute gate (the top bin holds everything above +30 LUFS). */
inline int dsp_program_bin(double energy) {
    const int bin = (int)std::floor((dsp_loudness_from_energy(energy) - DSP_PROGRAM_MIN_LUFS) / DSP_PROGRAM_BIN_LU);
    return bin < 0 ? 0 : bin >= DSP_PROGRAM_BINS ? DSP_PROGRAM_BINS - 1 : bin;
}

inline void dsp_program_add(DspLoudnessHistogram& h, double energy) {
    if (!(energy >= dsp_loudness_to_energy(DSP_PROGRAM_MIN_LUFS))) return; // absolute gate
    const int bin = dsp_program_bin(energy);
    ++h.count[bin];
    h.energy[bin] += energy;
    ++h.total;
    h.totalEnergy += energy;
}

/**
 * First bin above `threshold` (energy): a bin is in when the mean energy of its
 * blocks reaches the threshold, so only the bin holding the threshold is approximate.
 */
inline int dsp_program_gate_bin(const DspLoudnessHistogram& h, double threshold) {
    if (!(threshold >= dsp_loudness_to_energy(DSP_PROGRAM_MIN_LUFS))) return 0;
    const int bin = dsp_program_bin(threshold);
    if (h.count[bin] > 0 && h.energy[bin] / (double)h.count[bin] < threshold) return bin + 1;
    return bin;
}

/** BS.1770-4 gated loudness of a block histogram, LUFS; -inf when no block passes the absolute gate. */
inline double dsp_program_integrated_of(const DspLoudnessHistogram& h) {
    if (h.total == 0) return -INFINITY;
    const double relative = h.totalEnergy / (double)h.total * std::pow(10.0, -10.0 / 10.0);
    double energy = 0.0;
    unsigned long long n = 0;
    for (int b = dsp_program_gate_bin(h, relative); b < DSP_PROGRAM_BINS; ++b) {
        energy += h.energy[b];
        n += h.count[b];
    }
    return n > 0 ? dsp_loudness_from_energy(energy / (double)n) : -INFINITY;
}

/** EBU Tech 3342 loudness range of a short-term histogram, LU; 0 when nothing passes the gates. */
inline double dsp_program_range_of(const DspLoudnessHistogram& h) {
    if (h.total == 0) return 0.0;
    const double relative = h.totalEnergy / (double)h.total * std::pow(10.0, -20.0 / 10.0);
    const int first = dsp_program_gate_bin(h, relative);
    unsigned long long n = 0;
    for (int b = first; b < DSP_PROGRAM_BINS; ++b) n += h.count[b];
    if (n == 0) return 0.0;
    // libebur128's indices into the sorted values: round((n - 1) * p).
    const unsigned long long lowIndex = (unsigned long long)((double)(n - 1) * 0.10 + 0.5);
    const unsigned long long highIndex = (unsigned long long)((double)(n - 1) * 0.95 + 0.5);
    double low = 0.0, high = 0.0;
    unsigned long long seen = 0;
    bool haveLow = false;
    for (int b = first; b < DSP_PROGRAM_BINS; ++b) {
        if (h.count[b] == 0) continue;
        seen += h.count[b];
        const double mean = h.energy[b] / (double)h.count[b];
        if (!haveLow && seen > lowIndex) { low = mean; haveLow = true; }
        if (seen > highIndex) { high = mean; break; }
    }
    return dsp_loudness_from_energy(high) - dsp_loudness_from_energy(low);
}

/** libebur128 interp_create(49, factor): Hann-windowed sinc, split into `factor` phases. */
inline void dsp_true_peak_reset(DspTruePeak& t, int channels, int sampleRate) {
    t = DspTruePeak{};
    t.channels = channels < DSP_LOUDNESS_MAX_CHANNELS ? channels : DSP_LOUDNESS_MAX_CHANNELS;
    t.factor = sampleRate < 96000 ? 4 : sampleRate < 192000 ? 2 : 1;
    if (t.factor == 1) return;
    t.delay = (DSP_TRUE_PEAK_TAPS + t.factor - 1) / t.factor;
    for (int j = 0; j < DSP_TRUE_PEAK_TAPS; ++j) {
        const double m = (double)j - (double)(DSP_TRUE_PEAK_TAPS - 1) / 2.0;
        double c = 1.0;
        if (std::fabs(m) > 1e-15) c = std::sin(m * M_PI / t.factor) / (m * M_PI / t.factor);
        c *= 0.5 * (1.0 - std::cos(2.0 * M_PI * j / (DSP_TRUE_PEAK_TAPS - 1)));
        if (std::fabs(c) > 1e-15) {
            const int f = j % t.factor;
            const int k = t.count[f]++;
            t.coeff[f][k] = c;
            t.index[f][k] = j / t.factor;
        }
    }
}

inline void dsp_true_peak_push(DspTruePeak& t, const float* samples, int numFloats) {
    if (t.factor == 1 || t.channels <= 0) return;
    for (int i = 0; i < numFloats; ++i) {
        const int c = t.channelPos;
        float* z = t.z[c];
        z[t.zi] = samples[i];
        for (int f = 0; f < t.factor; ++f) {
            double acc = 0.0;
            for (int k = 0; k < t.count[f]; ++k) {
                int at = t.zi - t.index[f][k];
                if (at < 0) at += t.delay;
                acc += (double)z[at] * t.coeff[f][k];
            }
            // libebur128 rounds each interpolated sample to float before comparing.
            const double v = std::fabs((double)(float)acc);
            if (v > t.peak) t.peak = v;
        }
        if (++t.channelPos < t.channels) continue;
        t.channelPos = 0;
        if (++t.zi == t.delay) t.zi = 0;
    }
}

inline void dsp_program_reset(DspLoudnessProgram& p, int channels, int sampleRate) {
    p.meter = DspLoudness{};
    p.blocks = DspLoudnessHistogram{};
    p.shortTerm = DspLoudnessHistogram{};
    p.samplePeak = 0.0;
    p.samples = 0;
    dsp_loudness_reset(p.meter, channels, sampleRate);
    dsp_true_peak_reset(p.truePeak, p.meter.channels, sampleRate);
}

/** One finished 100 ms block: the gating block it closes, and every 1 s a short-term value. */
inline void dsp_program_block(DspLoudnessProgram& p) {
    const DspLoudness& m = p.meter;
    if (m.finishedBlocks >= (unsigned long long)DSP_LOUDNESS_MOMENTARY_BLOCKS) {
        dsp_program_add(p.blocks, dsp_loudness_window_energy(m, DSP_LOUDNESS_MOMENTARY_BLOCKS));
    }
    const unsigned long long st = (unsigned long long)DSP_LOUDNESS_BLOCKS;
    if (m.finishedBlocks >= st && (m.finishedBlocks - st) % DSP_PROGRAM_SHORT_TERM_HOP == 0) {
        dsp_program_add(p.shortTerm, dsp_loudness_window_energy(m, DSP_LOUDNESS_BLOCKS));
    }
}

/** Feed interleaved f32 (`numFloats` need not be frame-aligned). */
inline void dsp_program_push(DspLoudnessProgram& p, const float* samples, int numFloats) {
    DspLoudness& m = p.meter;
    if (m.channels <= 0) return;
    for (int i = 0; i < numFloats; ++i) {
        const double a = std::fabs((double)samples[i]);
        if (a > p.samplePeak) p.samplePeak = a;
    }
    p.samples += (unsigned long long)numFloats;
    dsp_true_peak_push(p.truePeak, samples, numFloats);
    // Feed the meter up to each block boundary, so every finished block is seen.
    while (numFloats > 0) {
        const int untilBlock = (m.blockFrames - m.partialFrames) * m.channels - m.channelPos;
        const int n = numFloats < untilBlock ? numFloats : untilBlock;
        const unsigned long long before = m.finishedBlocks;
        dsp_loudness_push(m, samples, n);
        if (m.finishedBlocks != before) dsp_program_block(p);
        samples += n;
        numFloats -= n;
    }
}

inline double dsp_program_integrated(const DspLoudnessProgram& p) { return dsp_program_integrated_of(p.blocks); }
inline double dsp_program_range(const DspLoudnessProgram& p) { return dsp_program_range_of(p.shortTerm); }
inline double dsp_program_sample_peak(const DspLoudnessProgram& p) { return p.samplePeak; }
/** Largest of the oversampled and the sample peak (linear), like ebur128_true_peak(). */
inline double dsp_program_true_peak(const DspLoudnessProgram& p) {
    return p.truePeak.peak > p.samplePeak ? p.truePeak.peak : p.samplePeak;
}
