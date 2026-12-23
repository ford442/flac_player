// DSP rack golden (src/engine/dsp_graph.h), built with the standalone-dsp codegen
// (wasm32, -msimd128) and run under node: npm run test:dsp-golden
//
//   1. The parametric EQ's wasm-SIMD stereo path is bit-identical to scalar.
//   2. The SIMD convolver equals direct convolution (double) within 1e-5.
//   3. dsp_process never allocates with the rack running (IR loads and swaps, A/B,
//      reorder, reset), counted through operator new.
//   4. dsp_rack_configure fits DSP_CONV_HEAP_BUDGET for 1..8 channels, and the
//      stretcher and the rack together fit the module's fixed memory.
//   5. Benchmark: the full rack (16-band parametric EQ, crossfeed, a 65536-tap stereo
//      IR) plus the tone EQ, ReplayGain and the true-peak limiter at 96 kHz stereo
//      uses less than RACK_BUDGET_FRACTION of each 128-frame quantum's duration.
// Prints an FNV-1a of a rack scenario built only from the C ABI; tests/dspChainWasm.test.ts
// replays it through public/dsp-chain.wasm and expects the same hash.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <vector>

static long g_allocs = 0;
static long g_liveBytes = 0;
static long g_peakBytes = 0;
static bool g_counting = false;

// Size-prefixed so delete can account for it (wasm32: 8 bytes keeps 8-byte alignment).
void* operator new(size_t n) {
    if (g_counting) ++g_allocs;
    auto* p = static_cast<unsigned char*>(std::malloc(n + 8));
    if (!p) std::abort();
    std::memcpy(p, &n, sizeof n);
    g_liveBytes += (long)n;
    if (g_liveBytes > g_peakBytes) g_peakBytes = g_liveBytes;
    return p + 8;
}
void operator delete(void* ptr) noexcept {
    if (!ptr) return;
    auto* p = static_cast<unsigned char*>(ptr) - 8;
    size_t n;
    std::memcpy(&n, p, sizeof n);
    g_liveBytes -= (long)n;
    std::free(p);
}
void operator delete(void* ptr, size_t) noexcept { operator delete(ptr); }

#include "../../src/engine/dsp_chain.h"

/** wasm-ld: the end of static data and the stack, where malloc's heap begins. */
extern "C" unsigned char __heap_base;

#if !defined(__wasm_simd128__)
#error "build with -msimd128"
#endif

/** Fraction of a render quantum's duration the full rack may take at 96 kHz stereo. */
constexpr double RACK_BUDGET_FRACTION = 0.30;
/** scripts/wasm-flags.sh standalone-dsp INITIAL_MEMORY. */
constexpr long MODULE_MEMORY = DSP_WASM_MEMORY_BYTES;

static int g_failures = 0;
#define EXPECT(cond, ...)                                    \
    do {                                                     \
        if (!(cond)) {                                       \
            std::printf("FAIL %s:%d: ", __FILE__, __LINE__); \
            std::printf(__VA_ARGS__);                        \
            std::printf("\n");                               \
            ++g_failures;                                    \
        }                                                    \
    } while (0)

static uint32_t fnv1a(const std::vector<float>& v) {
    uint32_t h = 2166136261u;
    for (float f : v) {
        uint32_t bits;
        std::memcpy(&bits, &f, sizeof bits);
        for (int k = 0; k < 4; ++k) {
            h ^= (bits >> (8 * k)) & 0xffu;
            h *= 16777619u;
        }
    }
    return h;
}

/** Numerical Recipes LCG; (seed >> 8) / 2^24 - 0.5 is exact in f32, so JS reproduces it bit for bit. */
struct Lcg {
    uint32_t seed;
    float next() {
        seed = seed * 1664525u + 1013904223u;
        return (float)((double)(seed >> 8) / 16777216.0 - 0.5);
    }
};

/** Flat chain (no EQ, unity gain, no limiter, no pitch hold) with a configured, empty rack. */
static void fresh_chain(int channels, int rate) {
    g_dspState = DspState{};
    for (int b = 0; b < DSP_EQ_MAX_BANDS; ++b) dsp_set_eq_band(b, DSP_EQ_PEAKING, 1000.0f, 1.0f, 0.0f);
    dsp_set_replaygain(1.0f, 0);
    dsp_set_playback_rate(1.0f, 0);
    dsp_rack_settings(g_dspRack) = DspRackSettings{};
    dsp_rack_configure(g_dspRack, channels, rate);
    dsp_request_reset();
}

static void process_quanta(std::vector<float>& buf, int channels, int rate, bool simd = true, float volume = 1.0f) {
    const size_t step = (size_t)128 * channels;
    for (size_t pos = 0; pos < buf.size(); pos += step) {
        dsp_process(buf.data() + pos, (int)std::min(step, buf.size() - pos), channels, rate, volume, simd);
    }
}

static void stage_ir(const std::vector<std::vector<float>>& ir) {
    const int frames = (int)ir[0].size();
    float* dst = dsp_conv_stage(g_dspRack.conv, (int)ir.size(), frames);
    EXPECT(dst != nullptr, "IR refused");
    if (!dst) return;
    for (size_t c = 0; c < ir.size(); ++c) std::memcpy(dst + c * frames, ir[c].data(), sizeof(float) * frames);
    dsp_conv_commit(g_dspRack.conv);
}

static void settle_ir(int channels, int rate) {
    std::vector<float> silence((size_t)128 * channels, 0.0f);
    for (int guard = 0; dsp_conv_pending(g_dspRack.conv) && guard < 100000; ++guard) {
        dsp_process(silence.data(), (int)silence.size(), channels, rate, 1.0f);
    }
    dsp_request_reset();
}

static std::vector<std::vector<float>> lcg_ir(int channels, int frames, uint32_t seed, float decay) {
    Lcg rng{seed};
    std::vector<std::vector<float>> ir((size_t)channels, std::vector<float>((size_t)frames));
    for (auto& ch : ir) {
        float d = 1.0f;
        for (float& v : ch) {
            v = rng.next() * d;
            d *= decay;
        }
    }
    return ir;
}

static void peq_simd_matches_scalar() {
    std::vector<float> outs[2];
    for (int simd = 0; simd < 2; ++simd) {
        fresh_chain(2, 48000);
        DspRackSettings& s = dsp_rack_settings(g_dspRack);
        s.enabled[DSP_RACK_PEQ] = true;
        s.peqCount = DSP_PEQ_MAX_BANDS;
        s.peqPreampDb = -4.0;
        for (int b = 0; b < DSP_PEQ_MAX_BANDS; ++b) {
            s.peq[b] = DspPeqBand{b % DSP_PEQ_TYPE_COUNT, 30.0 * std::pow(1.5, b), 0.5 + 0.3 * b, (b % 7) - 3.0, true};
        }
        dsp_rack_commit(g_dspRack);
        Lcg rng{7};
        std::vector<float> buf(48000 * 2);
        for (float& v : buf) v = rng.next();
        process_quanta(buf, 2, 48000, simd != 0);
        // A coefficient change mid-stream (crossfade on both paths).
        s.peq[3].gainDb = 9.0;
        s.peq[10].freq = 2500.0;
        dsp_rack_commit(g_dspRack);
        std::vector<float> more(9600 * 2);
        for (float& v : more) v = rng.next();
        process_quanta(more, 2, 48000, simd != 0);
        buf.insert(buf.end(), more.begin(), more.end());
        outs[simd] = buf;
    }
    double worst = 0.0;
    for (size_t i = 0; i < outs[0].size(); ++i) worst = std::max(worst, (double)std::fabs(outs[0][i] - outs[1][i]));
    std::printf("parametric EQ max |scalar - simd| = %g\n", worst);
    EXPECT(worst == 0.0, "PEQ SIMD differs from scalar by %g", worst);
}

static void simd_convolution_matches_direct() {
    fresh_chain(2, 48000);
    dsp_rack_settings(g_dspRack).enabled[DSP_RACK_CONVOLVER] = true;
    dsp_rack_commit(g_dspRack);
    const auto ir = lcg_ir(2, 4000, 99, 0.999f);
    stage_ir(ir);
    settle_ir(2, 48000);
    const int inFrames = 3000, total = inFrames + 4000 + DSP_CONV_BLOCK;
    Lcg rng{5};
    std::vector<float> in((size_t)total * 2, 0.0f);
    for (int i = 0; i < inFrames * 2; ++i) in[(size_t)i] = rng.next();
    std::vector<float> out = in;
    process_quanta(out, 2, 48000);
    double worst = 0.0;
    for (int ch = 0; ch < 2; ++ch) {
        for (int n = 0; n + DSP_CONV_BLOCK < total; ++n) {
            double y = 0.0;
            for (int k = std::max(0, n - inFrames + 1); k <= std::min(n, 3999); ++k) {
                y += (double)ir[(size_t)ch][(size_t)k] * in[(size_t)(n - k) * 2 + ch];
            }
            worst = std::max(worst, std::fabs(y - (double)out[(size_t)(n + DSP_CONV_BLOCK) * 2 + ch]));
        }
    }
    std::printf("wasm SIMD convolution max |partitioned - direct| = %.3g\n", worst);
    EXPECT(worst <= 1e-5, "convolution error %g", worst);
}

/** The scenario tests/dspChainWasm.test.ts replays through the C ABI (rack_* exports). */
static uint32_t abi_scenario() {
    fresh_chain(2, 48000);
    dsp_set_replaygain(1.5f, 1); // the limiter runs after the rack
    // rack_set_module(position, module, enabled)
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    s.order[0] = DSP_RACK_CONVOLVER;
    s.order[1] = DSP_RACK_PEQ;
    s.order[2] = DSP_RACK_CROSSFEED;
    s.enabled[DSP_RACK_PEQ] = s.enabled[DSP_RACK_CROSSFEED] = s.enabled[DSP_RACK_CONVOLVER] = true;
    s.peqCount = 3;
    s.peqPreampDb = -2.5;
    s.peq[0] = DspPeqBand{DSP_PEQ_LOWSHELF, 105.0, 0.7, 5.5, true};
    s.peq[1] = DspPeqBand{DSP_PEQ_PEAK, 2200.0, 1.8, -4.0, true};
    s.peq[2] = DspPeqBand{DSP_PEQ_HIGHPASS, 25.0, 0.5, 0.0, true};
    s.crossfeedHz = 650.0;
    s.crossfeedFeedDb = 9.5;
    s.convolverGainDb = -3.0;
    dsp_rack_commit(g_dspRack);
    stage_ir(lcg_ir(2, 3000, 1234, 0.998f));
    settle_ir(2, 48000);
    Lcg rng{42};
    std::vector<float> buf(24000 * 2);
    for (float& v : buf) v = rng.next();
    process_quanta(buf, 2, 48000, true, 0.9f);
    return fnv1a(buf);
}

static void process_never_allocates() {
    fresh_chain(2, 48000);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    for (int m = 0; m < DSP_RACK_MODULES; ++m) s.enabled[m] = true;
    s.peqCount = 4;
    dsp_rack_commit(g_dspRack);
    Lcg rng{3};
    std::vector<float> buf(4096 * 2);
    auto run = [&]() {
        for (float& v : buf) v = rng.next();
        g_counting = true;
        process_quanta(buf, 2, 48000);
        g_counting = false;
    };
    const auto irA = lcg_ir(2, 20000, 1, 0.9995f), irB = lcg_ir(1, 60000, 2, 0.9999f);
    run();
    for (const auto* ir : {&irA, &irB, &irA}) {
        stage_ir(*ir);
        for (int k = 0; k < 30; ++k) run();
    }
    s.ab = true;
    s.abTrimDb = 3.0;
    s.order[0] = DSP_RACK_CROSSFEED;
    s.order[1] = DSP_RACK_PEQ;
    dsp_rack_commit(g_dspRack);
    run();
    s.ab = false;
    dsp_rack_commit(g_dspRack);
    run();
    dsp_request_reset();
    run();
    std::printf("allocations inside dsp_process (rack running): %ld\n", g_allocs);
    EXPECT(g_allocs == 0, "dsp_process allocated %ld times", g_allocs);
}

static void heap_budget() {
    long worst = 0;
    int worstChannels = 0;
    for (int channels = 1; channels <= DSP_MAX_CHANNELS; ++channels) {
        g_dspRack.conv.heap = std::vector<float>(); // release the previous format first
        g_dspRack.conv.fft.reset();
        g_dspRack.conv.channels = 0;
        const long base = g_liveBytes;
        g_peakBytes = g_liveBytes;
        dsp_rack_configure(g_dspRack, channels, 96000);
        const long peak = g_peakBytes - base;
        if (peak > worst) {
            worst = peak;
            worstChannels = channels;
        }
        EXPECT((long long)dsp_conv_max_frames(channels) * channels <= DSP_CONV_MAX_CHANNEL_TAPS, "%d ch over the cap",
               channels);
    }
    std::printf("rack heap peak %.1f KiB at %d ch (budget %.1f KiB)\n", worst / 1024.0, worstChannels,
                DSP_CONV_HEAP_BUDGET / 1024.0);
    EXPECT(worst <= (long)DSP_CONV_HEAP_BUDGET, "rack heap %ld > budget %zu", worst, DSP_CONV_HEAP_BUDGET);
    // What dsp_convolver.h's static_assert checks against the budget must bound the measurement.
    EXPECT(worst <= (long)dsp_conv_peak_heap_bytes(), "rack heap %ld > computed peak %zu", worst, dsp_conv_peak_heap_bytes());
    // Both allocators at their caps, plus this binary's static data, fit the fixed memory.
    const long heapBase = (long)(uintptr_t)&__heap_base;
    const long total = heapBase + (long)DSP_STRETCH_HEAP_BUDGET + (long)DSP_CONV_HEAP_BUDGET;
    std::printf("static + stack %.2f MiB + stretch %.2f MiB + rack %.2f MiB = %.2f MiB of %.0f MiB\n",
                heapBase / 1048576.0, DSP_STRETCH_HEAP_BUDGET / 1048576.0, DSP_CONV_HEAP_BUDGET / 1048576.0,
                total / 1048576.0, MODULE_MEMORY / 1048576.0);
    EXPECT(total < MODULE_MEMORY, "budgets exceed the module memory");
}

static void benchmark() {
    const int rate = 96000, channels = 2;
    fresh_chain(channels, rate);
    // Tone EQ, ReplayGain and the limiter on too: the chain as heard, minus pitch hold (1x).
    const float tone[5] = {3.0f, -2.0f, 1.5f, 2.0f, -3.0f};
    const float toneHz[5] = {60, 250, 1000, 4000, 12000};
    for (int b = 0; b < 5; ++b) {
        dsp_set_eq_band(b, b == 0 ? DSP_EQ_LOWSHELF : b == 4 ? DSP_EQ_HIGHSHELF : DSP_EQ_PEAKING, toneHz[b], 1.4f, tone[b]);
    }
    dsp_set_replaygain(1.2f, 1);
    DspRackSettings& s = dsp_rack_settings(g_dspRack);
    for (int m = 0; m < DSP_RACK_MODULES; ++m) s.enabled[m] = true;
    s.peqCount = DSP_PEQ_MAX_BANDS;
    for (int b = 0; b < DSP_PEQ_MAX_BANDS; ++b) {
        s.peq[b] = DspPeqBand{b == 0 ? DSP_PEQ_LOWSHELF : DSP_PEQ_PEAK, 30.0 * std::pow(1.45, b), 1.2, (b % 5) - 2.0 + 0.5, true};
    }
    dsp_rack_commit(g_dspRack);
    const int taps = dsp_conv_max_frames(channels);
    stage_ir(lcg_ir(channels, taps, 77, 0.99995f));
    settle_ir(channels, rate);
    Lcg rng{11};
    const int quantum = 128, quanta = 7500; // 10 s of audio
    std::vector<float> src((size_t)quantum * channels * 64);
    for (float& v : src) v = rng.next() * 0.5f;
    std::vector<float> buf((size_t)quantum * channels);
    auto quantumAt = [&](int q) {
        std::memcpy(buf.data(), src.data() + (size_t)(q % 64) * buf.size(), sizeof(float) * buf.size());
        dsp_process(buf.data(), (int)buf.size(), channels, rate, 1.0f);
    };
    for (int q = 0; q < 750; ++q) quantumAt(q); // 1 s of warm-up (wasm tier-up)
    std::vector<double> times((size_t)quanta);
    const auto start = std::chrono::steady_clock::now();
    for (int q = 0; q < quanta; ++q) {
        const auto t0 = std::chrono::steady_clock::now();
        quantumAt(q);
        times[(size_t)q] = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - t0).count();
    }
    const double totalUs =
        std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - start).count();
    const double quantumUs = 1e6 * quantum / rate;
    const double mean = totalUs / quanta;
    std::sort(times.begin(), times.end());
    const double p99 = times[(size_t)(quanta * 0.99)];
    std::printf(
        "benchmark: full rack (16-band PEQ, crossfeed, %d-tap stereo IR) + tone EQ + limiter, %d Hz stereo: "
        "%.1f us per %d-frame quantum = %.1f%% of %.0f us (p99 %.1f us = %.1f%%)\n",
        taps, rate, mean, quantum, 100.0 * mean / quantumUs, quantumUs, p99, 100.0 * p99 / quantumUs);
    EXPECT(mean / quantumUs < RACK_BUDGET_FRACTION, "rack takes %.1f%% of the quantum budget", 100.0 * mean / quantumUs);
}

int main() {
    peq_simd_matches_scalar();
    simd_convolution_matches_direct();
    std::printf("rack C ABI scenario fnv1a = 0x%08x\n", abi_scenario());
    process_never_allocates();
    heap_budget();
    benchmark();
    std::printf(g_failures == 0 ? "PASS\n" : "FAIL\n");
    return g_failures == 0 ? 0 : 1;
}
