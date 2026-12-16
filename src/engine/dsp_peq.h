#pragma once
// Parametric EQ, a module of the rack (dsp_graph.h): up to DSP_PEQ_MAX_BANDS biquads
// (peaking, low / high shelf with Q, low-pass, high-pass, notch; per-band Q and an
// on/off switch) after a pre-amp, the shape of an AutoEQ ParametricEQ.txt or an
// Equalizer APO config. Designs are dsp_rbj_coeffs (dsp_biquad.h): the cookbook's Q
// form, which is what AutoEQ computes its published curves with.
//
// Changes crossfade like the tone EQ: the running filters keep playing and fade out
// over DSP_RAMP_FRAMES while the new ones fade in, and the pre-amp ramps over the
// same span. Nothing here allocates.

#include <cmath>

#include "dsp_biquad.h"
#include "dsp_common.h"

constexpr int DSP_PEQ_MAX_BANDS = 16;
constexpr double DSP_PEQ_MAX_PREAMP_DB = 24.0;

struct DspPeqBand {
    int type = DSP_PEQ_PEAK;
    double freq = 1000.0;
    double q = M_SQRT1_2;
    double gainDb = 0.0;
    bool enabled = false;
};

struct DspPeq {
    DspBiquadBank<DSP_PEQ_MAX_BANDS> bank;
    DspRamp preamp;
};

inline double dsp_peq_preamp_linear(double preampDb) {
    if (!std::isfinite(preampDb)) return 1.0;
    preampDb = std::max(-DSP_PEQ_MAX_PREAMP_DB, std::min(DSP_PEQ_MAX_PREAMP_DB, preampDb));
    return preampDb == 0.0 ? 1.0 : std::pow(10.0, preampDb / 20.0);
}

/**
 * Design `count` bands at `sampleRate`. `crossfade` = false (a new stream, the first
 * design) installs them at once; otherwise a change crossfades.
 */
inline void dsp_peq_design(DspPeq& p, const DspPeqBand* bands, int count, double preampDb, int sampleRate,
                           bool crossfade) {
    count = std::max(0, std::min(count, DSP_PEQ_MAX_BANDS));
    DspBiquadCoeffs next[DSP_PEQ_MAX_BANDS];
    bool active[DSP_PEQ_MAX_BANDS] = {};
    for (int b = 0; b < count; ++b) {
        const DspPeqBand& band = bands[b];
        active[b] = band.enabled && dsp_rbj_active(band.type, band.gainDb);
        if (active[b]) next[b] = dsp_rbj_coeffs(band.type, band.freq, band.q, band.gainDb, (double)sampleRate);
    }
    dsp_bank_update(p.bank, next, active, count, crossfade);
    const double gain = dsp_peq_preamp_linear(preampDb);
    if (crossfade) dsp_ramp_set(p.preamp, gain);
    else dsp_ramp_snap(p.preamp, gain);
}

/** Clear the filter history and snap the pre-amp (seek, new stream, module restart). */
inline void dsp_peq_clear(DspPeq& p) {
    dsp_bank_clear(p.bank);
    dsp_ramp_snap(p.preamp, p.preamp.target);
}

/** In place over whole interleaved frames. */
inline void dsp_peq_process(DspPeq& p, float* samples, int numFloats, int channels, bool allowSimd) {
    dsp_ramp_apply(p.preamp, samples, numFloats, channels, 0);
    dsp_bank_process(p.bank, samples, numFloats, channels, 0, allowSimd);
}
