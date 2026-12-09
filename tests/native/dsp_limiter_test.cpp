// dsp_limiter.h through dsp_chain.h (host scalar build): ballistics independent
// of the channel count, channel linking, the true-peak ceiling after a hot EQ,
// stage order, parameter ramps and bit-exact unity.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

#include "native_test.h"
#include "../../src/engine/dsp_chain.h"

namespace {

constexpr int RATE = 48000;
const double CEILING = std::pow(10.0, DSP_LIMITER_CEILING_DB / 20.0);

/** DEFAULT_EQ_BANDS (src/audio/EQChain.ts). */
struct Band { int type; float freq; float q; };
const Band EQ_BANDS[] = {
    {DSP_EQ_LOWSHELF, 60.0f, 1.0f},
    {DSP_EQ_PEAKING, 250.0f, 1.4f},
    {DSP_EQ_PEAKING, 1000.0f, 1.4f},
    {DSP_EQ_PEAKING, 4000.0f, 1.4f},
    {DSP_EQ_HIGHSHELF, 12000.0f, 1.0f},
};

/** Fresh chain: flat EQ (DEFAULT_EQ_BANDS), unity gain, no pitch hold. */
void fresh_chain(bool limiter, float eqGainDb = 0.0f, float replayGain = 1.0f) {
    g_dspState = DspState{};
    for (int b = 0; b < 5; ++b) dsp_set_eq_band(b, EQ_BANDS[b].type, EQ_BANDS[b].freq, EQ_BANDS[b].q, eqGainDb);
    dsp_set_replaygain(replayGain, limiter ? 1 : 0);
    dsp_set_playback_rate(1.0f, 0);
    dsp_request_reset();
}

/** Run interleaved PCM through dsp_process in `chunk`-float pieces (default: 128-frame quanta). */
std::vector<float> run(const std::vector<float>& in, int channels, int rate = RATE, int chunk = 0, float volume = 1.0f) {
    std::vector<float> out = in;
    const int step = chunk > 0 ? chunk : 128 * channels;
    for (size_t pos = 0; pos < out.size();) {
        const int n = (int)std::min<size_t>((size_t)step, out.size() - pos);
        dsp_process(out.data() + pos, n, channels, rate, volume);
        pos += (size_t)n;
    }
    return out;
}

/**
 * True peak per ITU-R BS.1770-4 Annex 2 (what "dBTP" means): 4x oversampling
 * with the 48-tap interpolation filter from the recommendation, an independent
 * filter from the limiter's own detector. Silence before the buffer (as the
 * limiter saw it); the last 12 frames are not interpolated, because the buffer
 * is cut there, not silent after it.
 */
double true_peak(const std::vector<float>& x, int channels) {
    static const double H[4][12] = {
        {0.0017089843750, 0.0109863281250, -0.0196533203125, 0.0332031250000, -0.0594482421875, 0.1373291015625,
         0.9721679687500, -0.1022949218750, 0.0476074218750, -0.0266113281250, 0.0148925781250, -0.0083007812500},
        {-0.0291748046875, 0.0292968750000, -0.0517578125000, 0.0891113281250, -0.1665039062500, 0.4650878906250,
         0.7797851562500, -0.2003173828125, 0.1015625000000, -0.0582275390625, 0.0330810546875, -0.0189208984375},
        {-0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625000000, -0.2003173828125, 0.7797851562500,
         0.4650878906250, -0.1665039062500, 0.0891113281250, -0.0517578125000, 0.0292968750000, -0.0291748046875},
        {-0.0083007812500, 0.0148925781250, -0.0266113281250, 0.0476074218750, -0.1022949218750, 0.9721679687500,
         0.1373291015625, -0.0594482421875, 0.0332031250000, -0.0196533203125, 0.0109863281250, 0.0017089843750},
    };
    const long frames = (long)x.size() / channels;
    double peak = 0.0;
    for (int c = 0; c < channels; ++c) {
        for (long n = 0; n < frames; ++n) {
            peak = std::max(peak, std::fabs((double)x[(size_t)(n * channels + c)]));
            if (n + 12 > frames) continue;
            for (int p = 0; p < 4; ++p) {
                double acc = 0.0;
                for (int k = 0; k < 12; ++k) {
                    const long m = n + 11 - k; // FIR over x[n - 0 .. n + 11], newest first
                    acc += H[p][k] * x[(size_t)(m * channels + c)];
                }
                peak = std::max(peak, std::fabs(acc));
            }
        }
    }
    return peak;
}

/**
 * A stricter reading for information: 8x oversampling with a 64-tap-per-phase
 * Kaiser sinc, flat to just below Nyquist (finer than BS.1770 and than the
 * limiter's detector, so it also sees full-band content near Nyquist).
 */
double fine_peak(const std::vector<float>& x, int channels) {
    constexpr int OS = 8, HALF = 32;
    double h[OS][2 * HALF];
    for (int p = 0; p < OS; ++p) {
        double sum = 0.0;
        for (int k = 0; k < 2 * HALF; ++k) {
            const double t = (double)(k - HALF + 1) - (double)p / OS;
            const double sinc = std::fabs(t) < 1e-12 ? 1.0 : std::sin(M_PI * t) / (M_PI * t);
            const double r = t / HALF;
            const double w = std::fabs(r) >= 1.0 ? 0.0 : dsp_limiter_bessel_i0(10.0 * std::sqrt(1.0 - r * r)) / dsp_limiter_bessel_i0(10.0);
            h[p][k] = sinc * w;
            sum += h[p][k];
        }
        for (int k = 0; k < 2 * HALF; ++k) h[p][k] /= sum;
    }
    const long frames = (long)x.size() / channels;
    double peak = 0.0;
    for (int c = 0; c < channels; ++c) {
        for (long n = 0; n < frames; ++n) {
            peak = std::max(peak, std::fabs((double)x[(size_t)(n * channels + c)]));
            if (n + HALF >= frames) continue;
            for (int p = 1; p < OS; ++p) {
                double acc = 0.0;
                for (int k = 0; k < 2 * HALF; ++k) {
                    const long m = n - HALF + 1 + k;
                    if (m < 0) continue;
                    acc += h[p][k] * x[(size_t)(m * channels + c)];
                }
                peak = std::max(peak, std::fabs(acc));
            }
        }
    }
    return peak;
}

double db(double linear) { return 20.0 * std::log10(linear); }

/** Same value on every channel of a frame. */
std::vector<float> dc_steps(int channels, const std::vector<std::pair<int, float>>& segments) {
    std::vector<float> x;
    for (const auto& seg : segments) {
        for (int n = 0; n < seg.first; ++n) {
            for (int c = 0; c < channels; ++c) x.push_back(seg.second);
        }
    }
    return x;
}

// 1. Attack / release time constants within 10% of spec at 1, 2, 6, 8 channels.
void ballistics_do_not_depend_on_channel_count() {
    const int latency = dsp_limiter_latency_frames(RATE);
    const int lookahead = dsp_limiter_lookahead_frames(RATE);
    CHECK_EQ(latency, lookahead + DSP_LIMITER_DETECT_LAG + 1);
    for (int channels : {1, 2, 6, 8}) {
        fresh_chain(true);
        // 0.5 (below the ceiling) -> 2.0 (needs ~-7 dB) -> 0.5.
        const int S = RATE / 5, HOT = RATE * 3 / 10;
        const std::vector<float> in = dc_steps(channels, {{S, 0.5f}, {HOT, 2.0f}, {RATE / 2, 0.5f}});
        const std::vector<float> out = run(in, channels);
        // Output frame o carries input frame o - latency, times the gain for that frame.
        auto gain_db = [&](long o) { return db((double)out[(size_t)o * channels] / in[(size_t)(o - latency) * channels]); };

        // Attack: the gain starts falling once the step enters the look-ahead
        // window (output frame S + latency - lookahead - 1) and approaches a
        // constant target. Three equally spaced points give tau without knowing it.
        const long start = S + latency - lookahead - 1;
        const long d = RATE / 1000; // 1 ms
        const long t1 = start + d / 2;
        const double g1 = gain_db(t1), g2 = gain_db(t1 + d), g3 = gain_db(t1 + 2 * d);
        const double attackS = (double)d / RATE / std::log((g2 - g1) / (g3 - g2));

        // Release: well after the hot section has left the window the target is 0 dB.
        const long end = S + HOT + latency; // first output frame of the quiet tail
        const long r1 = end + RATE / 50, r2 = end + RATE / 50 + RATE / 10;
        const double releaseS = (double)(r2 - r1) / RATE / std::log(gain_db(r1) / gain_db(r2));

        // On the plateau the gain holds the level at the ceiling (a little below
        // while it releases from the step's inter-sample overshoot).
        const double plateau = gain_db(S + latency + HOT - RATE / 50);
        std::printf("%d ch: attack tau %.3f ms (spec %.3f), release tau %.1f ms (spec %.1f), plateau %.2f dB\n",
                    channels, attackS * 1e3, DSP_LIMITER_ATTACK_S * 1e3, releaseS * 1e3, DSP_LIMITER_RELEASE_S * 1e3,
                    plateau);
        CHECK(std::fabs(attackS / DSP_LIMITER_ATTACK_S - 1.0) < 0.10);
        CHECK(std::fabs(releaseS / DSP_LIMITER_RELEASE_S - 1.0) < 0.10);
        CHECK(plateau <= db(CEILING / 2.0) + 1e-3);
        CHECK(plateau > db(CEILING / 2.0) - DSP_LIMITER_MARGIN_DB - 0.2);
        // The gain is lowered before the step reaches the output: nothing above the ceiling.
        CHECK(true_peak(out, channels) <= CEILING);
    }
}

// 2. Every channel of a frame gets the same limiter gain, also when frames are
//    split across calls.
void channels_are_linked_per_frame() {
    const int channels = 6;
    const int frames = RATE / 2;
    std::vector<float> in((size_t)frames * channels);
    for (int n = 0; n < frames; ++n) {
        for (int c = 0; c < channels; ++c) {
            const double t = (double)n / RATE;
            // Channel 1 is hot (needs limiting); the others are quiet and never zero.
            const double amp = c == 1 ? 0.6 : 0.2;
            const double offset = c == 1 ? 1.2 : 0.3;
            in[(size_t)n * channels + c] = (float)(offset + amp * std::sin(2.0 * M_PI * (110.0 + 37.0 * c) * t));
        }
    }
    const int latency = dsp_limiter_latency_frames(RATE);
    for (int chunk : {0, 7, 1, 1000}) {
        fresh_chain(true);
        const std::vector<float> out = run(in, channels, RATE, chunk);
        double worst = 0.0;
        double minGain = 1.0;
        for (int o = latency; o < frames; ++o) {
            const double ref = (double)out[(size_t)o * channels] / in[(size_t)(o - latency) * channels];
            minGain = std::min(minGain, ref);
            for (int c = 1; c < channels; ++c) {
                const double g = (double)out[(size_t)o * channels + c] / in[(size_t)(o - latency) * channels + c];
                worst = std::max(worst, std::fabs(g / ref - 1.0));
            }
        }
        std::printf("chunk %d: max relative gain mismatch between channels %.3g, deepest gain %.2f dB\n", chunk,
                    worst, db(minGain));
        CHECK(worst < 1e-6);     // float rounding of one shared gain
        CHECK(minGain < 0.7);    // the hot channel did pull every channel down
    }
}

// 3. Limiter on, every band +12 dB, full-scale input: true peak <= ceiling.
void hot_eq_stays_under_the_ceiling() {
    struct Case { const char* name; int channels; int rate; };
    const Case cases[] = {{"stereo 48k", 2, 48000}, {"5.1 44.1k", 6, 44100}, {"stereo 96k", 2, 96000}};
    for (const Case& k : cases) {
        const int frames = k.rate * 2;
        uint32_t seed = 12345;
        auto noise = [&]() {
            seed = seed * 1664525u + 1013904223u;
            return (double)(seed >> 8) / (double)(1u << 23) - 1.0; // uniform [-1, 1)
        };
        std::vector<float> in((size_t)frames * k.channels);
        for (int n = 0; n < frames; ++n) {
            const double t = (double)n / k.rate;
            const double sweepPhase = 2.0 * M_PI * 20.0 * 2.0 / std::log(1000.0) * (std::exp(std::log(1000.0) * t / 2.0) - 1.0);
            for (int c = 0; c < k.channels; ++c) {
                double v;
                switch ((c + (int)(t * 4)) % 4) { // a new signal every 250 ms, staggered per channel
                    case 0: v = noise(); break;                                         // white noise
                    case 1: v = std::sin(2.0 * M_PI * 997.0 * t) >= 0 ? 1.0 : -1.0; break; // square
                    case 2: v = std::sin(sweepPhase); break;                             // 20 Hz..20 kHz sweep
                    default: v = std::sin(2.0 * M_PI * 50.0 * t); break;                 // bass
                }
                in[(size_t)n * k.channels + c] = (float)v;
            }
        }
        fresh_chain(true, 12.0f);
        const std::vector<float> out = run(in, k.channels, k.rate);
        const double tp = true_peak(out, k.channels);
        std::printf("%s, all bands +12 dB, full scale: output true peak %.3f dBTP (ceiling %.1f); 8x sinc reading %.3f dB\n",
                    k.name, db(tp), DSP_LIMITER_CEILING_DB, db(fine_peak(out, k.channels)));
        CHECK(tp <= CEILING);
    }
}

// 4. Issue scenario: one +12 dB low shelf at 250 Hz, 50 Hz sine at 0.89. The
//    limiter used to run before the EQ and let this out at +11 dBFS.
void limiter_runs_after_the_eq() {
    g_dspState = DspState{};
    dsp_set_eq_band(0, DSP_EQ_LOWSHELF, 250.0f, 1.0f, 12.0f);
    for (int b = 1; b < 5; ++b) dsp_set_eq_band(b, DSP_EQ_PEAKING, 1000.0f, 1.0f, 0.0f);
    dsp_set_replaygain(1.0f, 1);
    dsp_set_playback_rate(1.0f, 0);
    std::vector<float> in((size_t)RATE * 2);
    for (int n = 0; n < RATE; ++n) {
        const float v = (float)(0.89 * std::sin(2.0 * M_PI * 50.0 * n / RATE));
        in[(size_t)n * 2] = v;
        in[(size_t)n * 2 + 1] = v;
    }
    const std::vector<float> out = run(in, 2);
    const double tp = true_peak(out, 2);
    std::printf("+12 dB low shelf, 50 Hz at 0.89: output true peak %.3f dBTP\n", db(tp));
    CHECK(tp <= CEILING);
    CHECK(tp > CEILING * 0.95); // limited to the ceiling, not far below it
}

// 5. Unity settings with the limiter off are bit-exact, with no delay; so is a
//    limiter switched on and back off once its fade has settled.
void unity_is_bit_exact() {
    const int channels = 2, frames = RATE / 4;
    std::vector<float> in((size_t)frames * channels);
    uint32_t seed = 99;
    for (float& v : in) {
        seed = seed * 1664525u + 1013904223u;
        v = (float)((double)(seed >> 8) / (double)(1u << 23) - 1.0) * 0.9f;
    }
    fresh_chain(false);
    const std::vector<float> out = run(in, channels, RATE, 513); // odd chunks: split frames
    CHECK(std::memcmp(out.data(), in.data(), in.size() * sizeof(float)) == 0);

    fresh_chain(false);
    std::vector<float> buf = in;
    const int q = 128 * channels;
    int pos = 0;
    for (int k = 0; pos + q <= (int)buf.size(); ++k, pos += q) {
        if (k == 10) dsp_set_replaygain(1.0f, 1);
        if (k == 40) dsp_set_replaygain(1.0f, 0);
        dsp_process(buf.data() + pos, q, channels, RATE, 1.0f);
    }
    // Quantum 41 is the fade back; from 42 on the output is the input again.
    const size_t settled = (size_t)42 * q;
    CHECK(std::memcmp(buf.data() + settled, in.data() + settled, (size_t)(pos - (int)settled) * sizeof(float)) == 0);
}

// 6. Volume, ReplayGain and EQ changes do not step.
void parameter_changes_are_smoothed() {
    const int channels = 2, frames = 128 * 90; // whole quanta
    std::vector<float> in((size_t)frames * channels);
    for (int n = 0; n < frames; ++n) {
        in[(size_t)n * 2] = 0.5f;
        in[(size_t)n * 2 + 1] = 0.5f;
    }
    // Volume 1 -> 0.25 at quantum 20: a linear ramp over DSP_RAMP_FRAMES, the same on both channels.
    fresh_chain(false);
    std::vector<float> buf = in;
    const int q = 128 * channels;
    for (int k = 0; (k + 1) * q <= (int)buf.size(); ++k) {
        dsp_process(buf.data() + k * q, q, channels, RATE, k >= 20 ? 0.25f : 1.0f);
    }
    double maxStep = 0.0;
    for (int n = 1; n < frames; ++n) {
        maxStep = std::max(maxStep, (double)std::fabs(buf[(size_t)n * 2] - buf[(size_t)(n - 1) * 2]));
        CHECK(buf[(size_t)n * 2] == buf[(size_t)n * 2 + 1]);
    }
    const double expectedStep = 0.5 * 0.75 / DSP_RAMP_FRAMES;
    std::printf("volume 1 -> 0.25: largest step %.5f (ramp step %.5f)\n", maxStep, expectedStep);
    CHECK(maxStep <= expectedStep * 1.001);
    CHECK(std::fabs(buf[(size_t)(20 * 128 + DSP_RAMP_FRAMES) * 2] - 0.125f) < 1e-7f);

    // ReplayGain 1 -> 2 (pre-amp) at quantum 20, through the same kind of ramp.
    fresh_chain(false);
    buf = in;
    for (int k = 0; (k + 1) * q <= (int)buf.size(); ++k) {
        if (k == 20) dsp_set_replaygain(2.0f, 0);
        dsp_process(buf.data() + k * q, q, channels, RATE, 1.0f);
    }
    maxStep = 0.0;
    for (int n = 1; n < frames; ++n) maxStep = std::max(maxStep, (double)std::fabs(buf[(size_t)n * 2] - buf[(size_t)(n - 1) * 2]));
    std::printf("ReplayGain 1 -> 2: largest step %.5f\n", maxStep);
    CHECK(maxStep <= 0.5 / DSP_RAMP_FRAMES * 1.001);

    // EQ: +12 dB at 1 kHz switched on under a 1 kHz tone. With the crossfade the
    // tone's envelope moves over a quantum; it never jumps past either level.
    std::vector<float> tone((size_t)frames * channels);
    for (int n = 0; n < frames; ++n) {
        const float v = (float)(0.05 * std::sin(2.0 * M_PI * 1000.0 * n / RATE));
        tone[(size_t)n * 2] = v;
        tone[(size_t)n * 2 + 1] = v;
    }
    fresh_chain(false);
    buf = tone;
    for (int k = 0; (k + 1) * q <= (int)buf.size(); ++k) {
        if (k == 20) dsp_set_eq_band(2, DSP_EQ_PEAKING, 1000.0f, 1.4f, 12.0f);
        dsp_process(buf.data() + k * q, q, channels, RATE, 1.0f);
    }
    double peakAfter = 0.0;
    for (int n = 60 * 128; n < frames; ++n) peakAfter = std::max(peakAfter, (double)std::fabs(buf[(size_t)n * 2]));
    double peakDuring = 0.0;
    for (int n = 20 * 128; n < 21 * 128; ++n) peakDuring = std::max(peakDuring, (double)std::fabs(buf[(size_t)n * 2]));
    std::printf("EQ +12 dB at 1 kHz: peak during fade %.4f, settled %.4f\n", peakDuring, peakAfter);
    CHECK(peakDuring <= peakAfter * 1.02);
}

} // namespace

int main() {
    ballistics_do_not_depend_on_channel_count();
    channels_are_linked_per_frame();
    hot_eq_stays_under_the_ceiling();
    limiter_runs_after_the_eq();
    unity_is_bit_exact();
    parameter_changes_are_smoothed();
    return native_test_result("dsp_limiter_test");
}
