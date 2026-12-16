#pragma once
// Headphone crossfeed, a module of the rack (dsp_graph.h): Bauer's stereophonic-to-
// binaural filter in the bs2b design (Boris Mikhaylov's libbs2b). Each ear hears its
// own channel through a first-order high-boost and the other channel through a
// first-order low-pass, so low frequencies blend the way loudspeakers do while the
// treble stays separate:
//
//   L' = gain * (hi(L) + lo(R))        hi(z) = (a0hi + a1hi z^-1) / (1 - b1hi z^-1)
//   R' = gain * (hi(R) + lo(L))        lo(z) = a0lo / (1 - b1lo z^-1)
//
// Two parameters: the low-pass cut frequency (300..2000 Hz) and the feed level
// (1..15 dB, how far below the direct signal the crossfed bass sits). From them:
//
//   GB_lo = -5/6 level - 3 dB, GB_hi = level/6 - 3 dB, G_lo = 10^(GB_lo/20),
//   G_hi = 1 - 10^(GB_hi/20), Fc_hi = Fc_lo * 2^((GB_lo - 20 log10 G_hi) / 12),
//   gain = 1 / (1 - G_hi + G_lo)
//
// so a mono signal keeps unity gain at DC and the crossfed path is `level` dB below
// the direct one there. The classic presets are 700 Hz / 4.5 dB (bs2b default),
// 700 Hz / 6 dB (Chu Moy) and 650 Hz / 9.5 dB (Jan Meier).
//
// Channels 0 and 1 (front left / right) only; any others pass. A parameter change
// crossfades over DSP_RAMP_FRAMES: the old and new filters run side by side. Double
// precision, no allocation.

#include <algorithm>
#include <cmath>

#include "dsp_common.h"

constexpr double DSP_CROSSFEED_MIN_HZ = 300.0;
constexpr double DSP_CROSSFEED_MAX_HZ = 2000.0;
constexpr double DSP_CROSSFEED_MIN_FEED_DB = 1.0;
constexpr double DSP_CROSSFEED_MAX_FEED_DB = 15.0;
constexpr double DSP_CROSSFEED_DEFAULT_HZ = 700.0;
constexpr double DSP_CROSSFEED_DEFAULT_FEED_DB = 4.5;

struct DspCrossfeedCoeffs {
    double a0lo = 0.0, b1lo = 0.0;            // crossfed low-pass
    double a0hi = 1.0, a1hi = 0.0, b1hi = 0.0; // direct high-boost
    double gain = 1.0;
};

struct DspCrossfeedState {
    double lo[2] = {0.0, 0.0};
    double hi[2] = {0.0, 0.0};
    double prevIn[2] = {0.0, 0.0};
};

struct DspCrossfeed {
    DspCrossfeedCoeffs cur, prev;
    DspCrossfeedState st, prevSt;
    int xfadeLeft = 0;
    bool designed = false;
};

inline DspCrossfeedCoeffs dsp_crossfeed_coeffs(double cutHz, double feedDb, double sampleRate) {
    DspCrossfeedCoeffs c;
    if (!(sampleRate > 0.0)) return c;
    cutHz = std::isfinite(cutHz) ? std::max(DSP_CROSSFEED_MIN_HZ, std::min(DSP_CROSSFEED_MAX_HZ, cutHz))
                                 : DSP_CROSSFEED_DEFAULT_HZ;
    feedDb = std::isfinite(feedDb) ? std::max(DSP_CROSSFEED_MIN_FEED_DB, std::min(DSP_CROSSFEED_MAX_FEED_DB, feedDb))
                                   : DSP_CROSSFEED_DEFAULT_FEED_DB;
    const double gbLo = feedDb * -5.0 / 6.0 - 3.0;
    const double gbHi = feedDb / 6.0 - 3.0;
    const double gLo = std::pow(10.0, gbLo / 20.0);
    const double gHi = 1.0 - std::pow(10.0, gbHi / 20.0);
    const double hiHz = cutHz * std::pow(2.0, (gbLo - 20.0 * std::log10(gHi)) / 12.0);

    double x = std::exp(-2.0 * M_PI * cutHz / sampleRate);
    c.b1lo = x;
    c.a0lo = gLo * (1.0 - x);
    x = std::exp(-2.0 * M_PI * hiHz / sampleRate);
    c.b1hi = x;
    c.a0hi = 1.0 - gHi * (1.0 - x);
    c.a1hi = -x;
    c.gain = 1.0 / (1.0 - gHi + gLo);
    return c;
}

/** One stereo frame through one coefficient set. */
inline void dsp_crossfeed_frame(const DspCrossfeedCoeffs& c, DspCrossfeedState& s, double l, double r,
                                double& outL, double& outR) {
    s.lo[0] = c.a0lo * l + c.b1lo * s.lo[0];
    s.lo[1] = c.a0lo * r + c.b1lo * s.lo[1];
    s.hi[0] = c.a0hi * l + c.a1hi * s.prevIn[0] + c.b1hi * s.hi[0];
    s.hi[1] = c.a0hi * r + c.a1hi * s.prevIn[1] + c.b1hi * s.hi[1];
    s.prevIn[0] = l;
    s.prevIn[1] = r;
    outL = (s.hi[0] + s.lo[1]) * c.gain;
    outR = (s.hi[1] + s.lo[0]) * c.gain;
}

/** New coefficients; `crossfade` = false installs them at once (first design, new stream). */
inline void dsp_crossfeed_design(DspCrossfeed& f, double cutHz, double feedDb, int sampleRate, bool crossfade) {
    const DspCrossfeedCoeffs next = dsp_crossfeed_coeffs(cutHz, feedDb, (double)sampleRate);
    const bool same = f.designed && next.a0lo == f.cur.a0lo && next.b1lo == f.cur.b1lo && next.a0hi == f.cur.a0hi
                      && next.a1hi == f.cur.a1hi && next.b1hi == f.cur.b1hi && next.gain == f.cur.gain;
    if (same) return;
    if (crossfade && f.designed) {
        f.prev = f.cur;
        f.prevSt = f.st;
        f.xfadeLeft = DSP_RAMP_FRAMES;
    } else {
        f.xfadeLeft = 0;
    }
    f.cur = next;
    f.designed = true;
}

inline void dsp_crossfeed_clear(DspCrossfeed& f) {
    f.st = DspCrossfeedState{};
    f.prevSt = DspCrossfeedState{};
    f.xfadeLeft = 0;
}

/** In place over `frames` whole interleaved frames of `channels` (>= 2). */
inline void dsp_crossfeed_process(DspCrossfeed& f, float* samples, int frames, int channels) {
    if (channels < 2) return;
    for (int i = 0; i < frames; ++i) {
        float* s = samples + (size_t)i * channels;
        double l, r;
        dsp_crossfeed_frame(f.cur, f.st, s[0], s[1], l, r);
        if (f.xfadeLeft > 0) {
            double ol, orr;
            dsp_crossfeed_frame(f.prev, f.prevSt, s[0], s[1], ol, orr);
            const double t = 1.0 - (double)(--f.xfadeLeft) / DSP_RAMP_FRAMES;
            l = ol + (l - ol) * t;
            r = orr + (r - orr) * t;
        }
        s[0] = (float)l;
        s[1] = (float)r;
    }
}
