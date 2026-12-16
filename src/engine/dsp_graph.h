#pragma once
// The DSP rack: ordered, bypassable modules between the tone EQ and the limiter of
// dsp_chain.h:
//
//   ReplayGain + pre-amp -> pitch hold -> EQ -> [rack] -> true-peak limiter -> volume
//
//   rack = the modules in `order` (each at most once):
//     DSP_RACK_PEQ        parametric EQ, up to 16 bands (dsp_peq.h)
//     DSP_RACK_CROSSFEED  headphone crossfeed (dsp_crossfeed.h)
//     DSP_RACK_CONVOLVER  partitioned convolution with an impulse response (dsp_convolver.h)
//   then the A/B trim gain.
//
// Fixed capacity, no allocation on the audio thread: every module exists once, sized
// by dsp_rack_configure (from the worklet constructor, next to the stretcher; only the
// convolver allocates). The limiter from #292 stays after the rack, so no module can
// push the output past its ceiling.
//
// Bypass: each module has a dry/wet mix that moves linearly over DSP_RACK_FADE_S when
// it is switched on or off (or loses / gets its IR). A module that is off and settled
// is not run at all, so with every module off the rack is bit-exact and costs nothing.
// A module that is switched on starts from clean history. Inside a module, parameter
// changes crossfade on their own (filter coefficients over a render quantum, an IR swap
// over DSP_CONV_FADE_BLOCKS blocks). Reordering applies at the next quantum without a
// fade: the modules are linear, so only a convolver with different left / right IRs on
// the other side of the crossfeed changes what is heard.
//
// A/B: `ab` bypasses every module (each fades out) and fades the trim gain to
// `abTrimDb` over the same span, so the unprocessed signal can be heard at the
// processed signal's loudness (the trim comes from src/audio/rack/loudnessMatch.ts,
// which measures both with the BS.1770 program meter of dsp_loudness.h).
//
// Parameters arrive as one settings snapshot (dsp_rack_settings(), then
// dsp_rack_commit()), the C side of the versioned preset object in
// src/audio/rack/rackPreset.ts; the next quantum applies it as a whole.
//
// Format: the rack runs only at the format it was configured for (the worklet's fixed
// channel count and the context rate) and on whole-frame calls; anything else passes
// through it (the worklet always passes whole frames at its format).
//
// Threading: like dsp_chain.h, the setters and dsp_rack_process run on the worklet's
// audio thread (messages are handled between quanta).

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

#include "dsp_common.h"
#include "dsp_convolver.h"
#include "dsp_crossfeed.h"
#include "dsp_peq.h"

enum DspRackModule { DSP_RACK_PEQ = 0, DSP_RACK_CROSSFEED = 1, DSP_RACK_CONVOLVER = 2 };
constexpr int DSP_RACK_MODULES = 3;
/** Bypass / A/B crossfade. */
constexpr double DSP_RACK_FADE_S = 0.02;
/** Frames per pass (the dry copy a fading module mixes against). */
constexpr int DSP_RACK_CHUNK_FRAMES = 512;
constexpr double DSP_RACK_MAX_TRIM_DB = 24.0;

struct DspRackSettings {
    int order[DSP_RACK_MODULES] = {DSP_RACK_PEQ, DSP_RACK_CROSSFEED, DSP_RACK_CONVOLVER};
    bool enabled[DSP_RACK_MODULES] = {};
    DspPeqBand peq[DSP_PEQ_MAX_BANDS];
    int peqCount = 0;
    double peqPreampDb = 0.0;
    double crossfeedHz = DSP_CROSSFEED_DEFAULT_HZ;
    double crossfeedFeedDb = DSP_CROSSFEED_DEFAULT_FEED_DB;
    double convolverGainDb = 0.0;
    bool ab = false;
    double abTrimDb = 0.0;
};

/** A value that moves linearly to its target over the rack's fade, one step per frame. */
struct DspRackFade {
    double value = 0.0;
    double target = 0.0;
    double step = 0.0;
    int left = 0;
};

struct DspRack {
    bool configured = false;
    int channels = 0;
    int sampleRate = 0;
    int fadeFrames = 1;
    int maxIrFrames = 0;
    bool designed = false; // the first settings after configure install without crossfades

    DspRackSettings pending;  // written by the setters
    uint32_t pendingVersion = 1;
    uint32_t appliedVersion = 0;
    DspRackSettings applied;
    int order[DSP_RACK_MODULES] = {DSP_RACK_PEQ, DSP_RACK_CROSSFEED, DSP_RACK_CONVOLVER};

    DspPeq peq;
    DspCrossfeed crossfeed;
    DspConvolver conv;

    DspRackFade mix[DSP_RACK_MODULES]; // 0 = bypassed (dry), 1 = processed
    bool running[DSP_RACK_MODULES] = {};
    DspRackFade trim;                  // linear gain after the modules

    alignas(16) float dry[DSP_RACK_CHUNK_FRAMES * DSP_MAX_CHANNELS] = {};
};

inline DspRack g_dspRack;

inline void dsp_fade_snap(DspRackFade& f, double value) {
    f.value = f.target = value;
    f.step = 0.0;
    f.left = 0;
}

inline void dsp_fade_set(DspRackFade& f, double target, int frames) {
    if (target == f.target) return;
    f.target = target;
    if (f.value == target) {
        f.left = 0;
        f.step = 0.0;
        return;
    }
    f.left = std::max(1, frames);
    f.step = (target - f.value) / f.left;
}

/** Advance one frame; returns the value for this frame. */
inline double dsp_fade_next(DspRackFade& f) {
    if (f.left > 0) f.value = --f.left == 0 ? f.target : f.value + f.step;
    return f.value;
}

/** Settings the next dsp_rack_commit() applies (edit in place). */
inline DspRackSettings& dsp_rack_settings(DspRack& r) {
    return r.pending;
}

inline void dsp_rack_commit(DspRack& r) {
    ++r.pendingVersion;
}

/** `order` holds every module exactly once; otherwise the default order. */
inline void dsp_rack_sanitize_order(const int* in, int* out) {
    bool seen[DSP_RACK_MODULES] = {};
    bool ok = true;
    for (int i = 0; i < DSP_RACK_MODULES; ++i) {
        const int m = in[i];
        if (m < 0 || m >= DSP_RACK_MODULES || seen[m]) {
            ok = false;
            break;
        }
        seen[m] = true;
    }
    for (int i = 0; i < DSP_RACK_MODULES; ++i) out[i] = ok ? in[i] : i;
}

inline double dsp_rack_trim_target(const DspRackSettings& s) {
    if (!s.ab || !std::isfinite(s.abTrimDb) || s.abTrimDb == 0.0) return 1.0;
    return std::pow(10.0, std::max(-DSP_RACK_MAX_TRIM_DB, std::min(DSP_RACK_MAX_TRIM_DB, s.abTrimDb)) / 20.0);
}

/** Whether module `m` should be heard now (the convolver also needs its IR). */
inline bool dsp_rack_wanted(const DspRack& r, int m) {
    const DspRackSettings& s = r.applied;
    if (s.ab || !s.enabled[m]) return false;
    return m != DSP_RACK_CONVOLVER || dsp_conv_has_ir(r.conv);
}

/**
 * Size the rack for the processor's fixed format. The only call that allocates (the
 * convolver's IR slots, FDL and staging); the worklet makes it from its constructor.
 * Returns the IR taps per channel the convolver holds.
 */
inline int dsp_rack_configure(DspRack& r, int channels, int sampleRate) {
    channels = std::max(1, std::min(channels, DSP_MAX_CHANNELS));
    r.channels = channels;
    r.sampleRate = sampleRate;
    r.fadeFrames = std::max(1, (int)std::lround(DSP_RACK_FADE_S * sampleRate));
    r.maxIrFrames = dsp_conv_configure(r.conv, channels, sampleRate);
    r.configured = sampleRate > 0;
    r.appliedVersion = r.pendingVersion - 1; // design everything at the next quantum, without crossfades
    r.designed = false;
    for (int m = 0; m < DSP_RACK_MODULES; ++m) {
        dsp_fade_snap(r.mix[m], 0.0);
        r.running[m] = false;
    }
    dsp_fade_snap(r.trim, 1.0);
    r.peq = DspPeq{};
    r.crossfeed = DspCrossfeed{};
    return r.maxIrFrames;
}

inline void dsp_rack_restart_module(DspRack& r, int m) {
    if (m == DSP_RACK_PEQ) dsp_peq_clear(r.peq);
    else if (m == DSP_RACK_CROSSFEED) dsp_crossfeed_clear(r.crossfeed);
    else dsp_conv_reset(r.conv);
}

/** Seek, stop, new stream: clear every module's history and snap the fades to their targets. */
inline void dsp_rack_reset(DspRack& r) {
    if (!r.configured) return;
    for (int m = 0; m < DSP_RACK_MODULES; ++m) {
        dsp_rack_restart_module(r, m);
        const bool on = dsp_rack_wanted(r, m);
        dsp_fade_snap(r.mix[m], on ? 1.0 : 0.0);
        r.running[m] = on;
    }
    dsp_fade_snap(r.trim, dsp_rack_trim_target(r.applied));
}

inline void dsp_rack_refresh(DspRack& r) {
    if (r.appliedVersion != r.pendingVersion) {
        const bool initial = !r.designed; // nothing heard yet: no crossfades
        r.designed = true;
        r.applied = r.pending;
        const DspRackSettings& s = r.applied;
        dsp_rack_sanitize_order(s.order, r.order);
        dsp_peq_design(r.peq, s.peq, s.peqCount, s.peqPreampDb, r.sampleRate, !initial && r.running[DSP_RACK_PEQ]);
        dsp_crossfeed_design(r.crossfeed, s.crossfeedHz, s.crossfeedFeedDb, r.sampleRate,
                             !initial && r.running[DSP_RACK_CROSSFEED]);
        dsp_conv_set_gain(r.conv, s.convolverGainDb, !initial && r.running[DSP_RACK_CONVOLVER]);
        if (initial) {
            for (int m = 0; m < DSP_RACK_MODULES; ++m) {
                const bool on = dsp_rack_wanted(r, m);
                dsp_fade_snap(r.mix[m], on ? 1.0 : 0.0);
                r.running[m] = on;
            }
            dsp_fade_snap(r.trim, dsp_rack_trim_target(s));
        } else {
            dsp_fade_set(r.trim, dsp_rack_trim_target(s), r.fadeFrames);
        }
        r.appliedVersion = r.pendingVersion;
    }
    // Targets follow the settings and the convolver's IR, which can arrive at any block.
    for (int m = 0; m < DSP_RACK_MODULES; ++m) {
        dsp_fade_set(r.mix[m], dsp_rack_wanted(r, m) ? 1.0 : 0.0, r.fadeFrames);
    }
}

/** Run module `m` in place over `frames` whole frames. */
inline void dsp_rack_run_module(DspRack& r, int m, float* samples, int frames, bool allowSimd) {
    const int C = r.channels;
    if (m == DSP_RACK_PEQ) dsp_peq_process(r.peq, samples, frames * C, C, allowSimd);
    else if (m == DSP_RACK_CROSSFEED) dsp_crossfeed_process(r.crossfeed, samples, frames, C);
    else dsp_conv_process(r.conv, samples, frames);
}

/** The rack is heard (some module runs or the trim is not unity). */
inline bool dsp_rack_active(const DspRack& r) {
    if (!r.configured) return false;
    for (int m = 0; m < DSP_RACK_MODULES; ++m) {
        if (r.running[m]) return true;
    }
    return r.trim.left > 0 || r.trim.value != 1.0;
}

/** Frames the rack delays the output right now (the convolver's block while it runs). */
inline int dsp_rack_latency_frames(const DspRack& r) {
    return r.configured && r.running[DSP_RACK_CONVOLVER] ? DSP_CONV_BLOCK : 0;
}

/**
 * In place over `frames` whole interleaved frames. Passes through unless the call is
 * at the configured format.
 */
inline void dsp_rack_process(DspRack& r, float* samples, int frames, int channels, int sampleRate,
                             bool allowSimd = true) {
    if (!r.configured || channels != r.channels || sampleRate != r.sampleRate || frames <= 0) return;
    dsp_rack_refresh(r);
    const int C = r.channels;
    for (int start = 0; start < frames; start += DSP_RACK_CHUNK_FRAMES) {
        const int n = std::min(DSP_RACK_CHUNK_FRAMES, frames - start);
        float* x = samples + (size_t)start * C;
        for (int i = 0; i < DSP_RACK_MODULES; ++i) {
            const int m = r.order[i];
            DspRackFade& mix = r.mix[m];
            if (!r.running[m]) {
                if (mix.target == 0.0 && mix.left == 0) {
                    if (m == DSP_RACK_CONVOLVER) dsp_conv_idle(r.conv, n);
                    continue; // off and settled: not run, bit-exact
                }
                dsp_rack_restart_module(r, m);
                r.running[m] = true;
            }
            const bool fading = mix.left > 0 || mix.value != 1.0;
            if (fading) std::memcpy(r.dry, x, sizeof(float) * (size_t)n * C);
            dsp_rack_run_module(r, m, x, n, allowSimd);
            if (fading) {
                for (int f = 0; f < n; ++f) {
                    const double w = dsp_fade_next(mix);
                    float* s = x + (size_t)f * C;
                    const float* d = r.dry + (size_t)f * C;
                    for (int ch = 0; ch < C; ++ch) s[ch] = (float)(d[ch] + ((double)s[ch] - d[ch]) * w);
                }
                if (mix.value == 0.0 && mix.left == 0) r.running[m] = false;
            }
        }
        DspRackFade& trim = r.trim;
        if (trim.left > 0 || trim.value != 1.0) {
            for (int f = 0; f < n; ++f) {
                const double g = dsp_fade_next(trim);
                float* s = x + (size_t)f * C;
                for (int ch = 0; ch < C; ++ch) s[ch] = (float)((double)s[ch] * g);
            }
        }
    }
}
