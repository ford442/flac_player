#pragma once
// Shared by the speaker chain (dsp_chain.h) and the rack (dsp_graph.h): the channel
// cap and the per-frame gain ramp every level change uses.

#include <algorithm>

constexpr int DSP_MAX_CHANNELS = 8;
/** Gain ramps and EQ coefficient crossfades span this many frames (one render quantum). */
constexpr int DSP_RAMP_FRAMES = 128;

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
