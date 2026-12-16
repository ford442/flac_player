// The DSP rack (src/engine/dsp_graph.h) through dsp_chain.h, host build:
//
//   1. Parametric EQ: the measured response of every band type (and of 16 bands at
//      once) is within 0.1 dB of the cookbook design, recomputed here in long double;
//      design anchors (peak gain at f0, shelf plateaus, LP / HP at f0 = Q, the notch).
//   2. Crossfeed: direct and crossfed responses within 0.1 dB of the bs2b design;
//      mono DC at unity, the crossfed bass `feed` dB below the direct one.
//   3. Partitioned convolution equals direct convolution (double) within 1e-5, for
//      per-channel and mono IRs, IR lengths off the block grid, odd call sizes, and
//      the longest IR the budget holds.
//   4. Everything bypassed is bit-exact, before and after modules ran.
//   5. dsp_process never allocates: enable / disable, IR loads and swaps, A/B, reorder.
//   6. An IR swap crossfades; A/B fades every module out and the trim in; latency.
#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <vector>

static long g_allocs = 0;
static bool g_counting = false; // only allocations inside dsp_process count
void* operator new(size_t n) {
    if (g_counting) ++g_allocs;
    void* p = std::malloc(n ? n : 1);
    if (!p) std::abort();
    return p;
}
void operator delete(void* p) noexcept { std::free(p); }
void operator delete(void* p, size_t) noexcept { std::free(p); }

#include "native_test.h"
#include "../../src/engine/dsp_chain.h"

namespace {

constexpr int RATE = 48000;
constexpr double RESPONSE_TOLERANCE_DB = 0.1;

using Planar = std::vector<std::vector<float>>;

/** Flat chain (no EQ, unity gain, no limiter, no pitch hold) with a configured, empty rack. */
void fresh_chain(int channels, int rate = RATE) {
    g_dspState = DspState{};
    for (int b = 0; b < DSP_EQ_MAX_BANDS; ++b) dsp_set_eq_band(b, DSP_EQ_PEAKING, 1000.0f, 1.0f, 0.0f);
    dsp_set_replaygain(1.0f, 0);
    dsp_set_playback_rate(1.0f, 0);
    dsp_rack_settings(g_dspRack) = DspRackSettings{};
    dsp_rack_configure(g_dspRack, channels, rate);
    dsp_request_reset();
}

void commit() { dsp_rack_commit(g_dspRack); }

/** Run interleaved PCM through dsp_process in `chunkFrames` pieces (128-frame quanta by default). */
std::vector<float> run(const std::vector<float>& in, int channels, int rate = RATE, int chunkFrames = 128) {
    std::vector<float> out = in;
    const size_t step = (size_t)chunkFrames * channels;
    for (size_t pos = 0; pos < out.size();) {
        const int n = (int)std::min(step, out.size() - pos);
        dsp_process(out.data() + pos, n, channels, rate, 1.0f);
        pos += (size_t)n;
    }
    return out;
}

/** Stage an IR, then run silence until it is prepared, then reset (clean history, fades settled). */
void load_ir(const Planar& ir, int channels, int rate = RATE) {
    const int frames = (int)ir[0].size();
    float* dst = dsp_conv_stage(g_dspRack.conv, (int)ir.size(), frames);
    CHECK(dst != nullptr);
    if (!dst) return;
    for (size_t c = 0; c < ir.size(); ++c) std::memcpy(dst + c * frames, ir[c].data(), sizeof(float) * frames);
    dsp_conv_commit(g_dspRack.conv);
    std::vector<float> silence((size_t)128 * channels, 0.0f);
    for (int guard = 0; dsp_conv_pending(g_dspRack.conv) && guard < 100000; ++guard) {
        dsp_process(silence.data(), (int)silence.size(), channels, rate, 1.0f);
    }
    CHECK(!dsp_conv_pending(g_dspRack.conv));
    dsp_request_reset();
}

/** |sum h[n] e^-jwn| in dB for channel `ch` of interleaved `h`. */
double measured_db(const std::vector<float>& h, int channels, int ch, double f, double fs) {
    const double w = 2.0 * M_PI * f / fs;
    double re = 0.0, im = 0.0;
    const size_t frames = h.size() / channels;
    for (size_t n = 0; n < frames; ++n) {
        const double x = h[n * channels + ch];
        if (x == 0.0) continue;
        re += x * std::cos(w * (double)n);
        im -= x * std::sin(w * (double)n);
    }
    return 10.0 * std::log10(re * re + im * im);
}

/** Cookbook biquad, recomputed independently in long double. */
struct RefBiquad {
    long double b0, b1, b2, a0, a1, a2;
};

RefBiquad ref_design(int type, long double f0, long double q, long double gainDb, long double fs) {
    const long double A = std::pow(10.0L, gainDb / 40.0L);
    const long double w0 = 2.0L * (long double)M_PI * f0 / fs;
    const long double cw = std::cos(w0), sw = std::sin(w0);
    const long double alpha = sw / (2.0L * q);
    const long double sA = 2.0L * std::sqrt(A) * alpha;
    switch (type) {
    case DSP_PEQ_LOWSHELF:
        return {A * ((A + 1) - (A - 1) * cw + sA), 2 * A * ((A - 1) - (A + 1) * cw), A * ((A + 1) - (A - 1) * cw - sA),
                (A + 1) + (A - 1) * cw + sA, -2 * ((A - 1) + (A + 1) * cw), (A + 1) + (A - 1) * cw - sA};
    case DSP_PEQ_HIGHSHELF:
        return {A * ((A + 1) + (A - 1) * cw + sA), -2 * A * ((A - 1) + (A + 1) * cw), A * ((A + 1) + (A - 1) * cw - sA),
                (A + 1) - (A - 1) * cw + sA, 2 * ((A - 1) - (A + 1) * cw), (A + 1) - (A - 1) * cw - sA};
    case DSP_PEQ_LOWPASS:
        return {(1 - cw) / 2, 1 - cw, (1 - cw) / 2, 1 + alpha, -2 * cw, 1 - alpha};
    case DSP_PEQ_HIGHPASS:
        return {(1 + cw) / 2, -(1 + cw), (1 + cw) / 2, 1 + alpha, -2 * cw, 1 - alpha};
    case DSP_PEQ_NOTCH:
        return {1, -2 * cw, 1, 1 + alpha, -2 * cw, 1 - alpha};
    default:
        return {1 + alpha * A, -2 * cw, 1 - alpha * A, 1 + alpha / A, -2 * cw, 1 - alpha / A};
    }
}

long double ref_db(const RefBiquad& c, long double f, long double fs) {
    const std::complex<long double> z1 = std::polar(1.0L, -2.0L * (long double)M_PI * f / fs);
    const std::complex<long double> z2 = z1 * z1;
    const std::complex<long double> h = (c.b0 + c.b1 * z1 + c.b2 * z2) / (c.a0 + c.a1 * z1 + c.a2 * z2);
    return 20.0L * std::log10(std::abs(h));
}

std::vector<double> test_freqs(double fs) {
    std::vector<double> f;
    for (double x = 20.0; x < fs * 0.49; x *= std::pow(2.0, 1.0 / 12.0)) f.push_back(x);
    return f;
}

/** Impulse response of the chain on channel 0 of a stereo stream, `seconds` long. */
std::vector<float> impulse_response(int channels, double seconds, int rate = RATE) {
    std::vector<float> in((size_t)std::lround(seconds * rate) * channels, 0.0f);
    in[0] = 1.0f;
    return run(in, channels, rate);
}

struct Band {
    int type;
    double freq, q, gainDb;
};

void peq_band_types() {
    const Band cases[] = {
        {DSP_PEQ_PEAK, 1000.0, 1.41, 6.0},    {DSP_PEQ_PEAK, 63.0, 4.0, -9.5},
        {DSP_PEQ_LOWSHELF, 105.0, 0.7, 5.5},  {DSP_PEQ_HIGHSHELF, 8000.0, 0.7, -4.0},
        {DSP_PEQ_LOWSHELF, 250.0, 1.5, -6.0}, {DSP_PEQ_LOWPASS, 9000.0, 0.7071, 0.0},
        {DSP_PEQ_HIGHPASS, 40.0, 0.5, 0.0},   {DSP_PEQ_NOTCH, 3000.0, 8.0, 0.0},
        {DSP_PEQ_PEAK, 19000.0, 2.0, 3.0},
    };
    for (int rate : {44100, 48000, 96000}) {
        for (const Band& b : cases) {
            fresh_chain(2, rate);
            DspRackSettings& s = dsp_rack_settings(g_dspRack);
            s.enabled[DSP_RACK_PEQ] = true;
            s.peqCount = 1;
            s.peq[0] = DspPeqBand{b.type, b.freq, b.q, b.gainDb, true};
            commit();
            const std::vector<float> h = impulse_response(2, 1.0, rate);
            const RefBiquad ref = ref_design(b.type, b.freq, b.q, b.gainDb, rate);
            double worst = 0.0;
            for (double f : test_freqs(rate)) {
                const long double want = ref_db(ref, f, rate);
                if (want < -60.0L) continue; // deep in a notch or stopband: compare where it is audible
                worst = std::max(worst, std::fabs(measured_db(h, 2, 0, f, rate) - (double)want));
            }
            if (worst > RESPONSE_TOLERANCE_DB) {
                std::printf("FAIL type %d %.0f Hz Q %.2f %.1f dB at %d Hz: worst %.4f dB\n", b.type, b.freq, b.q,
                            b.gainDb, rate, worst);
            }
            CHECK(worst <= RESPONSE_TOLERANCE_DB);
        }
    }
    // Design anchors at 48 kHz.
    auto single = [](Band b) {
        fresh_chain(2);
        DspRackSettings& s = dsp_rack_settings(g_dspRack);
        s.enabled[DSP_RACK_PEQ] = true;
        s.peqCount = 1;
        s.peq[0] = DspPeqBand{b.type, b.freq, b.q, b.gainDb, true};
        commit();
        return impulse_response(2, 2.0);
    };
    CHECK(std::fabs(measured_db(single({DSP_PEQ_PEAK, 1000, 2.0, 7.5}), 2, 0, 1000, RATE) - 7.5) < 0.01);
    CHECK(std::fabs(measured_db(single({DSP_PEQ_LOWSHELF, 200, 0.7, 6.0}), 2, 0, 10, RATE) - 6.0) < 0.05);
    CHECK(std::fabs(measured_db(single({DSP_PEQ_HIGHSHELF, 2000, 0.7, -5.0}), 2, 0, 23000, RATE) + 5.0) < 0.05);
    CHECK(std::fabs(measured_db(single({DSP_PEQ_LOWPASS, 2000, 0.7071, 0}), 2, 0, 2000, RATE) + 3.0103) < 0.01);
    CHECK(std::fabs(measured_db(single({DSP_PEQ_HIGHPASS, 500, 2.0, 0}), 2, 0, 500, RATE) - 20.0 * std::log10(2.0)) < 0.01);
    CHECK(measured_db(single({DSP_PEQ_NOTCH, 1000, 5.0, 0}), 2, 0, 1000, RATE) < -60.0);
    // A shelf at Q = 1/sqrt(2) is the Web Audio shelf the tone EQ uses.
    const DspBiquadCoeffs web = dsp_biquad_coeffs(DSP_EQ_LOWSHELF, 300, 1.0, 4.0, RATE);
    const DspBiquadCoeffs rbj = dsp_rbj_coeffs(DSP_PEQ_LOWSHELF, 300, M_SQRT1_2, 4.0, RATE);
    CHECK(std::fabs(web.b0 - rbj.b0) < 1e-12 && std::fabs(web.a1 - rbj.a1) < 1e-12 && std::fabs(web.a2 - rbj.a2) < 1e-12);
}

void peq_sixteen_bands() {
    fresh_chain(2);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.enabled[DSP_RACK_PEQ] = true;
    s.peqCount = DSP_PEQ_MAX_BANDS;
    s.peqPreampDb = -6.4;
    std::vector<RefBiquad> refs;
    for (int b = 0; b < DSP_PEQ_MAX_BANDS; ++b) {
        const int type = b == 0 ? DSP_PEQ_LOWSHELF : b == DSP_PEQ_MAX_BANDS - 1 ? DSP_PEQ_HIGHSHELF : DSP_PEQ_PEAK;
        const double f = 25.0 * std::pow(2.0, b * 0.62);
        const double g = ((b * 7) % 11) - 5.0;
        const double q = 0.5 + (b % 5) * 0.6;
        s.peq[b] = DspPeqBand{type, f, q, g, b != 5}; // band 5 switched off
        if (b != 5) refs.push_back(ref_design(type, f, q, g, RATE));
    }
    commit();
    const std::vector<float> h = impulse_response(2, 2.0);
    double worst = 0.0;
    for (double f : test_freqs(RATE)) {
        long double want = -6.4L;
        for (const RefBiquad& r : refs) want += ref_db(r, f, RATE);
        worst = std::max(worst, std::fabs(measured_db(h, 2, 0, f, RATE) - (double)want));
    }
    std::printf("16-band PEQ: worst deviation %.5f dB\n", worst);
    CHECK(worst <= RESPONSE_TOLERANCE_DB);
}

void crossfeed_response() {
    struct Preset {
        double hz, feedDb;
    };
    for (Preset p : {Preset{700, 4.5}, Preset{700, 6.0}, Preset{650, 9.5}, Preset{300, 1.0}, Preset{2000, 15.0}}) {
        fresh_chain(2);
        DspRackSettings& s = dsp_rack_settings(g_dspRack);
        s.enabled[DSP_RACK_CROSSFEED] = true;
        s.crossfeedHz = p.hz;
        s.crossfeedFeedDb = p.feedDb;
        commit();
        const std::vector<float> h = impulse_response(2, 1.0); // impulse on the left only
        // bs2b design, recomputed here.
        const long double fs = RATE;
        const long double gbLo = p.feedDb * -5.0L / 6.0L - 3.0L;
        const long double gbHi = p.feedDb / 6.0L - 3.0L;
        const long double gLo = std::pow(10.0L, gbLo / 20.0L);
        const long double gHi = 1.0L - std::pow(10.0L, gbHi / 20.0L);
        const long double hiHz = p.hz * std::pow(2.0L, (gbLo - 20.0L * std::log10(gHi)) / 12.0L);
        const long double xl = std::exp(-2.0L * (long double)M_PI * p.hz / fs);
        const long double xh = std::exp(-2.0L * (long double)M_PI * hiHz / fs);
        const long double gain = 1.0L / (1.0L - gHi + gLo);
        double worst = 0.0;
        for (double f : test_freqs(RATE)) {
            const std::complex<long double> z1 = std::polar(1.0L, -2.0L * (long double)M_PI * f / fs);
            const std::complex<long double> direct = gain * ((1.0L - gHi * (1.0L - xh)) - xh * z1) / (1.0L - xh * z1);
            const std::complex<long double> cross = gain * (gLo * (1.0L - xl)) / (1.0L - xl * z1);
            worst = std::max(worst, std::fabs(measured_db(h, 2, 0, f, RATE) - 20.0 * (double)std::log10(std::abs(direct))));
            worst = std::max(worst, std::fabs(measured_db(h, 2, 1, f, RATE) - 20.0 * (double)std::log10(std::abs(cross))));
        }
        CHECK(worst <= RESPONSE_TOLERANCE_DB);
        // Low-frequency anchors: crossfed bass sits `feed` dB under the direct path; mono is unity.
        const double d = measured_db(h, 2, 0, 5.0, RATE), c = measured_db(h, 2, 1, 5.0, RATE);
        CHECK(std::fabs((d - c) - p.feedDb) < 0.05);
        CHECK(std::fabs(10.0 * std::log10(std::pow(std::pow(10.0, d / 20.0) + std::pow(10.0, c / 20.0), 2.0))) < 0.05);
    }
}

uint32_t g_rng = 0x12345678u;
float noise() {
    g_rng ^= g_rng << 13;
    g_rng ^= g_rng >> 17;
    g_rng ^= g_rng << 5;
    return (float)((double)g_rng / 4294967296.0 * 2.0 - 1.0);
}

/** A decaying random IR, per channel, scaled to unit energy. */
Planar random_ir(int channels, int frames, double decayFrames) {
    Planar ir((size_t)channels, std::vector<float>((size_t)frames));
    for (auto& ch : ir) {
        double e = 0.0;
        for (int i = 0; i < frames; ++i) {
            ch[i] = noise() * (float)std::exp(-i / decayFrames);
            e += (double)ch[i] * ch[i];
        }
        const float k = (float)(1.0 / std::sqrt(e));
        for (float& v : ch) v *= k;
    }
    return ir;
}

/** Max |partitioned - direct| over every output sample, the rack's latency accounted for. */
double convolution_error(int channels, const Planar& ir, int inFrames, const int* calls, int callCount) {
    fresh_chain(channels);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.enabled[DSP_RACK_CONVOLVER] = true;
    commit();
    load_ir(ir, channels);
    const int irFrames = (int)ir[0].size();
    const int total = inFrames + irFrames + DSP_CONV_BLOCK;
    std::vector<float> in((size_t)total * channels, 0.0f);
    for (int i = 0; i < inFrames * channels; ++i) in[(size_t)i] = 0.5f * noise();
    std::vector<float> out = in;
    size_t pos = 0;
    for (int k = 0; pos < out.size(); ++k) {
        const int frames = std::min(calls[k % callCount], (int)((out.size() - pos) / channels));
        dsp_process(out.data() + pos, frames * channels, channels, RATE, 1.0f);
        pos += (size_t)frames * channels;
    }
    double worst = 0.0;
    for (int ch = 0; ch < channels; ++ch) {
        const std::vector<float>& h = ir[(size_t)ch % ir.size()];
        for (int n = 0; n + DSP_CONV_BLOCK < total; ++n) {
            double y = 0.0;
            const int kEnd = std::min(n, irFrames - 1);
            for (int k = std::max(0, n - inFrames + 1); k <= kEnd; ++k) y += (double)h[k] * in[(size_t)(n - k) * channels + ch];
            worst = std::max(worst, std::fabs(y - (double)out[(size_t)(n + DSP_CONV_BLOCK) * channels + ch]));
        }
        // Nothing before the latency.
        for (int n = 0; n < DSP_CONV_BLOCK; ++n) worst = std::max(worst, (double)std::fabs(out[(size_t)n * channels + ch]));
    }
    return worst;
}

void convolution_matches_direct() {
    const int quanta[] = {128};
    const int odd[] = {1, 7, 300, 128, 129, 1000, 5};
    double e = convolution_error(2, random_ir(2, 3000, 600.0), 6000, quanta, 1);
    std::printf("convolution, stereo IR 3000 taps: max |partitioned - direct| = %.3g\n", e);
    CHECK(e <= 1e-5);
    e = convolution_error(2, random_ir(1, 1001, 300.0), 4000, odd, 7);
    std::printf("convolution, mono IR 1001 taps, odd calls: %.3g\n", e);
    CHECK(e <= 1e-5);
    e = convolution_error(6, random_ir(6, 257, 80.0), 3000, odd, 7);
    std::printf("convolution, 6 channels 257 taps: %.3g\n", e);
    CHECK(e <= 1e-5);
    const int maxFrames = dsp_conv_max_frames(2);
    CHECK_EQ(maxFrames, 65536);
    e = convolution_error(2, random_ir(2, maxFrames, 12000.0), 1500, quanta, 1);
    std::printf("convolution, stereo IR %d taps (the cap): %.3g\n", maxFrames, e);
    CHECK(e <= 1e-5);
    // Over the cap, or more IR channels than the processor has: refused.
    CHECK(dsp_conv_stage(g_dspRack.conv, 2, maxFrames + 1) == nullptr);
    CHECK(dsp_conv_stage(g_dspRack.conv, 3, 100) == nullptr);
}

std::vector<float> stereo_tone(double f, int frames, double amp = 0.5) {
    std::vector<float> v((size_t)frames * 2);
    for (int i = 0; i < frames; ++i) {
        v[2 * (size_t)i] = (float)(amp * std::sin(2 * M_PI * f * i / RATE));
        v[2 * (size_t)i + 1] = (float)(amp * std::sin(2 * M_PI * f * 1.37 * i / RATE));
    }
    return v;
}

/** Every module configured but off: output == input, bit for bit, also after they ran. */
void bypass_is_bit_exact() {
    fresh_chain(2);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.peqCount = 3;
    s.peq[0] = DspPeqBand{DSP_PEQ_PEAK, 1000, 1, 6, true};
    s.peq[1] = DspPeqBand{DSP_PEQ_LOWPASS, 5000, 0.7, 0, true};
    s.peq[2] = DspPeqBand{DSP_PEQ_NOTCH, 50, 3, 0, true};
    s.peqPreampDb = -3;
    s.convolverGainDb = -2;
    commit();
    load_ir(random_ir(2, 2000, 400.0), 2);
    const std::vector<float> in = stereo_tone(997, 48000);
    CHECK(run(in, 2) == in);
    CHECK(!dsp_rack_active(g_dspRack));

    // On, then off again: once the fades settle the rack is out of the path.
    for (int m = 0; m < DSP_RACK_MODULES; ++m) s.enabled[m] = true;
    commit();
    CHECK(run(in, 2) != in);
    CHECK(dsp_rack_active(g_dspRack));
    CHECK_EQ(dsp_rack_latency_frames(g_dspRack), DSP_CONV_BLOCK);
    for (int m = 0; m < DSP_RACK_MODULES; ++m) s.enabled[m] = false;
    commit();
    run(std::vector<float>((size_t)g_dspRack.fadeFrames * 2 + 256, 0.25f), 2); // the fade-out
    CHECK(!dsp_rack_active(g_dspRack));
    CHECK_EQ(dsp_rack_latency_frames(g_dspRack), 0);
    CHECK(run(in, 2) == in);

    // A rack configured for another format passes through untouched.
    fresh_chain(2, 44100);
    dsp_rack_settings(g_dspRack).enabled[DSP_RACK_PEQ] = true;
    dsp_rack_settings(g_dspRack).peqCount = 1;
    dsp_rack_settings(g_dspRack).peq[0] = DspPeqBand{DSP_PEQ_PEAK, 1000, 1, 6, true};
    commit();
    CHECK(run(in, 2, RATE) == in);
}

/** dsp_process over a copy of `in` in quanta, counting allocations inside it only. */
void run_counted(const std::vector<float>& in, std::vector<float>& buf) {
    std::copy(in.begin(), in.end(), buf.begin());
    for (size_t pos = 0; pos < buf.size(); pos += 256) {
        g_counting = true;
        dsp_process(buf.data() + pos, (int)std::min<size_t>(256, buf.size() - pos), 2, RATE, 1.0f);
        g_counting = false;
    }
}

void process_never_allocates() {
    fresh_chain(2);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    const std::vector<float> in = stereo_tone(440, 4096);
    std::vector<float> buf(in.size());
    auto run = [&](const std::vector<float>& x, int) { run_counted(x, buf); };
    const Planar irA = random_ir(2, 9000, 2000.0), irB = random_ir(1, 30000, 5000.0);
    const long before = g_allocs;
    for (int m = 0; m < DSP_RACK_MODULES; ++m) s.enabled[m] = true;
    s.peqCount = 2;
    s.peq[0] = DspPeqBand{DSP_PEQ_PEAK, 300, 1, 4, true};
    s.peq[1] = DspPeqBand{DSP_PEQ_HIGHSHELF, 6000, 0.7, -3, true};
    commit();
    run(in, 2);
    for (const Planar* ir : {&irA, &irB, &irA}) {
        float* dst = dsp_conv_stage(g_dspRack.conv, (int)ir->size(), (int)(*ir)[0].size());
        for (size_t c = 0; c < ir->size(); ++c) std::memcpy(dst + c * (*ir)[0].size(), (*ir)[c].data(), sizeof(float) * (*ir)[0].size());
        dsp_conv_commit(g_dspRack.conv);
        for (int k = 0; k < 40; ++k) run(in, 2);
    }
    s.order[0] = DSP_RACK_CONVOLVER;
    s.order[2] = DSP_RACK_PEQ;
    s.ab = true;
    s.abTrimDb = -4;
    commit();
    run(in, 2);
    s.ab = false;
    s.peq[0].gainDb = -2;
    s.crossfeedFeedDb = 9.5;
    commit();
    run(in, 2);
    dsp_request_reset();
    run(in, 2);
    const long allocs = g_allocs - before;
    std::printf("allocations inside dsp_process (rack on, IR loads and swaps, A/B, reorder, reset): %ld\n", allocs);
    CHECK_EQ(allocs, 0);
}

/** A swap between two pure-gain IRs moves the level linearly over the fade, without a step. */
void ir_swap_crossfades() {
    fresh_chain(1);
    dsp_rack_settings(g_dspRack).enabled[DSP_RACK_CONVOLVER] = true;
    commit();
    load_ir(Planar{{1.0f}}, 1);
    std::vector<float> dc(4096, 0.5f);
    std::vector<float> out = run(dc, 1);
    CHECK(std::fabs(out.back() - 0.5f) < 1e-6f);
    float* dst = dsp_conv_stage(g_dspRack.conv, 1, 1);
    dst[0] = 0.25f;
    dsp_conv_commit(g_dspRack.conv);
    out = run(std::vector<float>(8192, 0.5f), 1);
    // 0.5 until the IR is ready, a linear ramp to 0.125 over DSP_CONV_FADE_BLOCKS blocks, then 0.125.
    double maxStep = 0.0;
    for (size_t i = 1; i < out.size(); ++i) maxStep = std::max(maxStep, (double)std::fabs(out[i] - out[i - 1]));
    const double rampStep = 0.375 / (DSP_CONV_FADE_BLOCKS * DSP_CONV_BLOCK);
    CHECK(maxStep <= rampStep * 1.01);
    CHECK(std::fabs(out.back() - 0.125f) < 1e-6f);
    CHECK(std::fabs(out.front() - 0.5f) < 1e-6f);
}

void ab_trim_and_fades() {
    fresh_chain(2);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.enabled[DSP_RACK_PEQ] = true;
    s.peqCount = 1;
    s.peq[0] = DspPeqBand{DSP_PEQ_LOWSHELF, 20000, 0.7071, 6.0, true}; // exactly +6 dB at DC
    commit();
    const std::vector<float> in(9600 * 2, 0.25f);
    std::vector<float> out = run(in, 2);
    const double processed = out.back() / (double)in.back();
    CHECK(std::fabs(20.0 * std::log10(std::fabs(processed)) - 6.0) < 0.05);
    s.ab = true;
    s.abTrimDb = -3.0;
    commit();
    out = run(in, 2);
    // Faded within DSP_RACK_FADE_S; afterwards the input at the trim, exactly a gain.
    const size_t settled = (size_t)(g_dspRack.fadeFrames + 1) * 2;
    const double trim = std::pow(10.0, -3.0 / 20.0);
    double worst = 0.0;
    for (size_t i = settled; i < out.size(); ++i) worst = std::max(worst, std::fabs(out[i] - in[i] * trim));
    CHECK(worst < 1e-6);
    CHECK(!g_dspRack.running[DSP_RACK_PEQ]);
    // Back to A: the trim fades out, the module in.
    s.ab = false;
    commit();
    out = run(in, 2);
    CHECK(std::fabs(out.back() / (double)in.back() - processed) < 1e-3);
    CHECK(g_dspRack.trim.value == 1.0);
    // Bypass fade length: DSP_RACK_FADE_S.
    CHECK_EQ(g_dspRack.fadeFrames, (int)std::lround(DSP_RACK_FADE_S * RATE));
}

void order_and_reset() {
    // Crossfeed around a convolver with different left / right IRs: order matters.
    auto render = [](int first) {
        fresh_chain(2);
        DspRackSettings& s = dsp_rack_settings(g_dspRack);
        s.enabled[DSP_RACK_CROSSFEED] = s.enabled[DSP_RACK_CONVOLVER] = true;
        s.order[0] = first;
        s.order[1] = first == DSP_RACK_CONVOLVER ? DSP_RACK_CROSSFEED : DSP_RACK_CONVOLVER;
        s.order[2] = DSP_RACK_PEQ;
        commit();
        Planar ir(2, std::vector<float>(64, 0.0f));
        ir[0][0] = 1.0f;
        ir[1][40] = 0.5f;
        load_ir(ir, 2);
        return impulse_response(2, 0.1);
    };
    const std::vector<float> a = render(DSP_RACK_CROSSFEED), b = render(DSP_RACK_CONVOLVER);
    CHECK(a != b);
    // A broken order falls back to the default.
    int sane[DSP_RACK_MODULES];
    const int dup[DSP_RACK_MODULES] = {1, 1, 0};
    dsp_rack_sanitize_order(dup, sane);
    CHECK(sane[0] == 0 && sane[1] == 1 && sane[2] == 2);
    // A reset forgets the convolver's history: the same impulse twice gives the same response.
    fresh_chain(1);
    dsp_rack_settings(g_dspRack).enabled[DSP_RACK_CONVOLVER] = true;
    commit();
    load_ir(random_ir(1, 5000, 1000.0), 1);
    std::vector<float> x(8000, 0.0f);
    x[0] = 1.0f;
    const std::vector<float> first = run(x, 1);
    dsp_request_reset();
    CHECK(run(x, 1) == first);
}

} // namespace

int main() {
    peq_band_types();
    peq_sixteen_bands();
    crossfeed_response();
    convolution_matches_direct();
    bypass_is_bit_exact();
    process_never_allocates();
    ir_swap_crossfades();
    ab_trim_and_fades();
    order_and_reset();
    return native_test_result("dsp_rack_test");
}
