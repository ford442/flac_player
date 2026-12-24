#pragma once
// Front end of the rhythm / key analysis (dsp_tempo.h, dsp_key.h): interleaved PCM at
// any rate -> mono at about 22 kHz -> a spectral-flux onset envelope at about 86 frames
// per second. Offline code for the track analysis worker (features_* in
// src/dsp/dsp_wasm_entry.cpp): it streams, allocates nothing after
// dsp_features_configure() (dsp_features.h) and never runs in an audio callback.
//
// Envelope: 1024-point Hann STFT (46 ms, hop 11.6 ms at 44.1 kHz), 40 mel bands,
// log compression, half-wave rectified rise over two frames against the max of the
// neighbouring bands (SuperFlux: Böck & Widmer, DAFx 2013), so vibrato does not count
// as an onset. Next to the sum over all bands the low bands (below 200 Hz) are kept
// apart: kicks and bass notes mark the bar (dsp_tempo.h).

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

#include "dsp_fft.h"

/** The rate the analysis runs near: the input is decimated by a whole factor towards it. */
constexpr int DSP_FRONT_TARGET_RATE = 22050;
constexpr int DSP_FRONT_MAX_FACTOR = 16;
/** Zero crossings of the decimation low-pass on each side. */
constexpr int DSP_FRONT_ZEROS = 8;
constexpr int DSP_FRONT_MAX_TAPS = 2 * DSP_FRONT_ZEROS * DSP_FRONT_MAX_FACTOR + 1;

/** Interleaved PCM -> mono at `rate` = input rate / factor. Output frame n is centred on input frame n · factor. */
struct DspFront {
    int channels = 0;
    int factor = 1;
    double rate = 0.0;
    int taps = 1;
    float h[DSP_FRONT_MAX_TAPS] = {};
    /** Last `taps` mono input frames, twice over, so a window is always contiguous. */
    float line[2 * DSP_FRONT_MAX_TAPS] = {};
    int at = 0;
    /** Input frames until the next output frame. */
    int wait = 0;
    int channelPos = 0;
    float frame = 0.0f;
};

inline void dsp_front_reset(DspFront& f, int channels, int sampleRate) {
    f = DspFront{};
    f.channels = std::max(1, channels);
    const int rate = std::max(1, sampleRate);
    f.factor = std::max(1, std::min(DSP_FRONT_MAX_FACTOR, (int)std::lround((double)rate / DSP_FRONT_TARGET_RATE)));
    f.rate = (double)rate / f.factor;
    if (f.factor == 1) {
        f.h[0] = 1.0f;
        return;
    }
    const int half = DSP_FRONT_ZEROS * f.factor;
    f.taps = 2 * half + 1;
    const double fc = 0.9 / f.factor; // fraction of the input Nyquist
    double sum = 0.0;
    for (int i = 0; i < f.taps; ++i) {
        const double t = i - half;
        const double sinc = t == 0.0 ? 1.0 : std::sin(M_PI * fc * t) / (M_PI * fc * t);
        const double w = 0.5 + 0.5 * std::cos(M_PI * t / (half + 1));
        f.h[i] = (float)(sinc * w);
        sum += sinc * w;
    }
    for (int i = 0; i < f.taps; ++i) f.h[i] = (float)(f.h[i] / sum);
    f.wait = half; // the first output frame needs its right-hand side
}

/** Feed one interleaved sample; true when `out` holds a new mono frame. */
inline bool dsp_front_push(DspFront& f, float sample, float& out) {
    f.frame += sample;
    if (++f.channelPos < f.channels) return false;
    const float mono = f.frame / (float)f.channels;
    f.channelPos = 0;
    f.frame = 0.0f;
    if (f.factor == 1) {
        out = mono;
        return true;
    }
    f.line[f.at] = f.line[f.at + f.taps] = mono;
    if (++f.at == f.taps) f.at = 0;
    if (f.wait-- > 0) return false;
    f.wait = f.factor - 1;
    const float* x = f.line + f.at;
    float acc = 0.0f;
    for (int i = 0; i < f.taps; ++i) acc += f.h[i] * x[i];
    out = acc;
    return true;
}

// --- onset envelope ------------------------------------------------------------------

constexpr int DSP_ONSET_FFT = 1024;
constexpr int DSP_ONSET_HOP = 256;
constexpr int DSP_ONSET_BANDS = 40;
constexpr double DSP_ONSET_MIN_HZ = 30.0;
constexpr double DSP_ONSET_MAX_HZ = 10000.0;
/** Compression log(1 + g · magnitude). */
constexpr float DSP_ONSET_LOG_GAIN = 1000.0f;
/** Rise against the spectrum this many frames back. */
constexpr int DSP_ONSET_LAG = 2;
constexpr double DSP_ONSET_LOW_HZ = 200.0;
/**
 * Envelope frames kept: 50 minutes at 86 fps. A longer file is analysed up to there
 * (dsp_tempo.h then reports the tempo as drifting, so nothing relies on its grid).
 */
constexpr int DSP_ONSET_MAX_FRAMES = 1 << 18;

struct DspOnset {
    /** Envelope frames per second. */
    double fps = 0.0;
    int frames = 0;
    bool truncated = false;
    float ring[DSP_ONSET_FFT] = {};
    int fill = 0;
    int bandStart[DSP_ONSET_BANDS] = {};
    int bandCount[DSP_ONSET_BANDS] = {};
    float bandWeight[DSP_ONSET_BANDS][DSP_ONSET_FFT / 2] = {};
    int lowBands = 0;
    float history[DSP_ONSET_LAG][DSP_ONSET_BANDS] = {};
    int seen = 0;
    /** Flux over all bands, and over the low ones (each DSP_ONSET_MAX_FRAMES long). */
    float* flux = nullptr;
    float* low = nullptr;
};

inline double dsp_mel(double hz) { return 2595.0 * std::log10(1.0 + hz / 700.0); }
inline double dsp_mel_to_hz(double mel) { return 700.0 * (std::pow(10.0, mel / 2595.0) - 1.0); }

/** `rate`: the front end's output rate. The envelope arrays stay where they are. */
inline void dsp_onset_reset(DspOnset& o, double rate) {
    float* flux = o.flux;
    float* low = o.low;
    std::memset(static_cast<void*>(&o), 0, sizeof o);
    o.flux = flux;
    o.low = low;
    o.fps = rate / DSP_ONSET_HOP;
    // The first window is centred on frame 0: half of it is the silence before the track.
    o.fill = DSP_ONSET_FFT / 2;
    const double top = std::min(DSP_ONSET_MAX_HZ, 0.49 * rate);
    const double m0 = dsp_mel(DSP_ONSET_MIN_HZ), m1 = dsp_mel(top);
    const double binHz = rate / DSP_ONSET_FFT;
    for (int b = 0; b < DSP_ONSET_BANDS; ++b) {
        const double lo = dsp_mel_to_hz(m0 + (m1 - m0) * b / (DSP_ONSET_BANDS + 1));
        const double mid = dsp_mel_to_hz(m0 + (m1 - m0) * (b + 1) / (DSP_ONSET_BANDS + 1));
        const double hi = dsp_mel_to_hz(m0 + (m1 - m0) * (b + 2) / (DSP_ONSET_BANDS + 1));
        if (mid <= DSP_ONSET_LOW_HZ) o.lowBands = b + 1;
        double sum = 0.0;
        o.bandStart[b] = -1;
        for (int k = 1; k < DSP_ONSET_FFT / 2; ++k) {
            const double hz = k * binHz;
            const double w = hz <= lo || hz >= hi ? 0.0 : hz < mid ? (hz - lo) / (mid - lo) : (hi - hz) / (hi - mid);
            if (w <= 0.0) continue;
            if (o.bandStart[b] < 0) o.bandStart[b] = k;
            o.bandWeight[b][o.bandCount[b]++] = (float)w;
            sum += w;
        }
        if (o.bandCount[b] == 0) { // narrower than a bin: take the nearest one
            o.bandStart[b] = std::max(1, std::min(DSP_ONSET_FFT / 2 - 1, (int)std::lround(mid / binHz)));
            o.bandCount[b] = 1;
            o.bandWeight[b][0] = 1.0f;
            sum = 1.0;
        }
        for (int i = 0; i < o.bandCount[b]; ++i) o.bandWeight[b][i] = (float)(o.bandWeight[b][i] / sum);
    }
    o.lowBands = std::max(1, o.lowBands);
}

/** One STFT frame from the full ring. */
inline void dsp_onset_frame(DspOnset& o, DspFftState& fft) {
    if (o.frames >= DSP_ONSET_MAX_FRAMES) {
        o.truncated = true;
        return;
    }
    dsp_fft_plan(fft, DSP_ONSET_FFT);
    for (int i = 0; i < DSP_ONSET_FFT; ++i) {
        fft.re[0][i] = o.ring[i] * fft.hann[i];
        fft.im[0][i] = 0.0f;
    }
    const int out = dsp_fft_forward(fft);
    const float norm = (float)(2.0 / fft.windowSum);
    float mag[DSP_ONSET_FFT / 2];
    for (int k = 0; k < DSP_ONSET_FFT / 2; ++k) {
        const float re = fft.re[out][k], im = fft.im[out][k];
        mag[k] = norm * std::sqrt(re * re + im * im);
    }
    float bands[DSP_ONSET_BANDS];
    for (int b = 0; b < DSP_ONSET_BANDS; ++b) {
        float acc = 0.0f;
        for (int i = 0; i < o.bandCount[b]; ++i) acc += o.bandWeight[b][i] * mag[o.bandStart[b] + i];
        bands[b] = std::log1p(DSP_ONSET_LOG_GAIN * acc);
    }
    const float* past = o.history[o.seen % DSP_ONSET_LAG];
    float flux = 0.0f, low = 0.0f;
    if (o.seen >= DSP_ONSET_LAG) {
        for (int b = 0; b < DSP_ONSET_BANDS; ++b) {
            float ref = past[b];
            if (b > 0) ref = std::max(ref, past[b - 1]);
            if (b + 1 < DSP_ONSET_BANDS) ref = std::max(ref, past[b + 1]);
            const float rise = bands[b] - ref;
            if (rise <= 0.0f) continue;
            flux += rise;
            if (b < o.lowBands) low += rise;
        }
    }
    std::memcpy(o.history[o.seen % DSP_ONSET_LAG], bands, sizeof bands);
    ++o.seen;
    o.flux[o.frames] = flux / DSP_ONSET_BANDS;
    o.low[o.frames] = low / (float)o.lowBands;
    ++o.frames;
}

/** One mono sample at the front end's rate. */
inline void dsp_onset_push(DspOnset& o, DspFftState& fft, float x) {
    o.ring[o.fill++] = x;
    if (o.fill < DSP_ONSET_FFT) return;
    dsp_onset_frame(o, fft);
    std::memmove(o.ring, o.ring + DSP_ONSET_HOP, sizeof(float) * (DSP_ONSET_FFT - DSP_ONSET_HOP));
    o.fill = DSP_ONSET_FFT - DSP_ONSET_HOP;
}
