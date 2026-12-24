// engine_mixer.h + dsp_sinc.h (host build), driven the way the engine
// processor drives the WASM build: top up each deck window from its "ring",
// report what is left, render a slice, read the events.
//
//   - gapless: the successor's first frame follows the current deck's last,
//     sample-exact, across a channel-count change; the boundary event lands on it
//   - crossfade: equal-power gains over exactly the current deck's tail
//   - 1x is a bit-exact copy; back at 1x after varispeed it is exact again
//   - varispeed through the windowed sinc: a sine stays a clean sine
//   - beat sync: bars on bars for the whole fade at another tempo, equal power, then the
//     incoming deck back at 1x bit-exact with the playhead on the right frame; a late or
//     impossible entry slips by a bar or falls back to the tail crossfade
//   - underruns: counted only for a primed deck, no frame lost across one
//   - the fixed-ratio converter: exact output counts and a seek pre-roll that
//     reproduces the continuous stream bit for bit
#include <cmath>
#include <cstdint>
#include <cstring>
#include <random>
#include <vector>
#include "native_test.h"
#include "../../src/engine/engine_mixer.h"

namespace {

struct Source {
    int channels = 2;
    std::vector<float> data; // interleaved
    size_t read = 0;         // frames handed to the window
    bool ended = true;
    size_t available = SIZE_MAX; // frames the "writer" has produced so far
    size_t frames() const { return data.size() / channels; }
    size_t ready() const { return std::min(frames(), available) - read; }
};

EngineMixer g_mix;

void feed(EngineMixer& m, int deck, Source& s) {
    const int space = engine_mix_window_space(m, deck);
    const size_t n = std::min<size_t>(space, s.ready());
    if (n > 0) {
        std::memcpy(engine_mix_window_write_ptr(m, deck), s.data.data() + s.read * s.channels,
                    n * s.channels * sizeof(float));
        engine_mix_window_commit(m, deck, static_cast<int>(n));
        s.read += n;
    }
    const bool writerDone = s.ended && std::min(s.frames(), s.available) == s.frames();
    engine_mix_deck_status(m, deck, static_cast<double>(s.ready()), writerDone ? 1 : 0);
}

struct Rendered {
    std::vector<float> pcm;
    std::vector<EngineMixEventRecord> events; // offsets made absolute
};

void render(EngineMixer& m, Source* a, Source* b, int frames, Rendered& out, int slice = 128) {
    for (int done = 0; done < frames; done += slice) {
        const int n = std::min(slice, frames - done);
        if (a) feed(m, 0, *a);
        if (b) feed(m, 1, *b);
        engine_mix_render(m, n);
        const size_t base = out.pcm.size() / m.width;
        out.pcm.insert(out.pcm.end(), m.out, m.out + static_cast<size_t>(n) * m.width);
        for (int i = 0; i < m.eventCount; ++i) {
            EngineMixEventRecord e = m.events[i];
            e.offset += static_cast<int32_t>(base);
            out.events.push_back(e);
        }
        engine_mix_clear_events(m);
    }
}

Source ramp(int channels, int first, int frames) {
    Source s;
    s.channels = channels;
    s.data.resize(static_cast<size_t>(frames) * channels);
    for (int i = 0; i < frames; ++i) {
        for (int c = 0; c < channels; ++c) s.data[static_cast<size_t>(i) * channels + c] = static_cast<float>(first + i);
    }
    return s;
}

const EngineMixEventRecord* find_event(const Rendered& r, int type) {
    for (const auto& e : r.events)
        if (e.type == type) return &e;
    return nullptr;
}

void gapless_across_channel_change() {
    engine_mix_configure(g_mix, 2, 48000, 64);
    Source a = ramp(2, 1, 1000);   // values 1..1000
    Source b = ramp(1, 1001, 500); // mono 1001..1500
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 1, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_queue(g_mix, 1, 0);
    Rendered r;
    render(g_mix, &a, &b, 1600, r);
    // Every frame n is n + 1 on both channels, through the switch, then silence.
    bool contiguous = true;
    for (int i = 0; i < 1500; ++i) {
        if (r.pcm[i * 2] != static_cast<float>(i + 1) || r.pcm[i * 2 + 1] != static_cast<float>(i + 1)) {
            std::printf("frame %d: %f %f\n", i, r.pcm[i * 2], r.pcm[i * 2 + 1]);
            contiguous = false;
            break;
        }
    }
    CHECK(contiguous);
    CHECK(r.pcm[1500 * 2] == 0.0f);
    const auto* boundary = find_event(r, ENGINE_EV_BOUNDARY);
    CHECK(boundary != nullptr);
    if (boundary) {
        CHECK_EQ(boundary->offset, 1000);
        CHECK_EQ(boundary->deck, 1);
    }
    const auto* released = find_event(r, ENGINE_EV_RELEASED);
    CHECK(released != nullptr && released->deck == 0);
    const auto* ended = find_event(r, ENGINE_EV_ENDED);
    CHECK(ended != nullptr);
    if (ended) CHECK_EQ(ended->offset, 1500);
    CHECK(find_event(r, ENGINE_EV_UNDERRUN) == nullptr);
    CHECK_EQ(g_mix.underruns, 0u);
}

void position_follows_origin_and_boundary() {
    engine_mix_configure(g_mix, 2, 48000, 64);
    Source a = ramp(2, 1, 1000);
    Source b = ramp(2, 1001, 1000);
    engine_mix_deck_reset(g_mix, 0, 2, 5000.0); // a seek origin
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    CHECK(engine_mix_position(g_mix) == 5000.0);
    Rendered r;
    render(g_mix, &a, nullptr, 256, r);
    CHECK(engine_mix_position(g_mix) == 5256.0);
    engine_mix_queue(g_mix, 1, 0);
    render(g_mix, &a, &b, 1000, r);
    CHECK(engine_mix_position(g_mix) == 256.0); // 1256 rendered, A had 1000
    CHECK_EQ(g_mix.playDeck, 1);
}

void crossfade_is_equal_power_over_the_tail() {
    engine_mix_configure(g_mix, 1, 48000, 64);
    Source a;
    a.channels = 1;
    a.data.assign(4000, 1.0f);
    Source b;
    b.channels = 1;
    b.data.assign(4000, -1.0f);
    engine_mix_deck_reset(g_mix, 0, 1, 0.0);
    engine_mix_deck_reset(g_mix, 1, 1, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_queue(g_mix, 1, 1000);
    Rendered r;
    render(g_mix, &a, &b, 6000, r);
    const auto* fade = find_event(r, ENGINE_EV_CROSSFADE);
    CHECK(fade != nullptr);
    if (!fade) return;
    CHECK_EQ(fade->offset, 3000); // starts with exactly 1000 frames of A left
    CHECK_EQ(fade->aux, 1000);
    CHECK_EQ(fade->deck, 1);
    // out = cos(x)·1 + sin(x)·(-1), x = π/2 · k / 1000.
    double worst = 0.0;
    for (int k = 0; k < 1000; ++k) {
        const double x = 0.5 * M_PI * k / 1000.0;
        const double expected = std::cos(x) - std::sin(x);
        worst = std::max(worst, std::fabs(r.pcm[3000 + k] - expected));
        // Equal power: the two gains' squares sum to 1.
        const double ga = std::cos(x), gb = std::sin(x);
        CHECK(std::fabs(ga * ga + gb * gb - 1.0) < 1e-9);
    }
    CHECK(worst < 1e-6);
    CHECK(r.pcm[2999] == 1.0f);
    CHECK(r.pcm[4000] == -1.0f); // B alone after the fade: 4000 + 3000 - 1000 = 6000 total
    const auto* released = find_event(r, ENGINE_EV_RELEASED);
    CHECK(released != nullptr);
    if (released) {
        CHECK_EQ(released->deck, 0);
        CHECK_EQ(released->offset, 4000);
    }
    CHECK(engine_mix_position(g_mix) == 3000.0); // B's position: audible since 3000
    CHECK(find_event(r, ENGINE_EV_ENDED) == nullptr);
    CHECK_EQ(g_mix.underruns, 0u);
}

void crossfade_waits_for_the_writer() {
    // The fade cannot start before the current deck's end is known.
    engine_mix_configure(g_mix, 1, 48000, 64);
    Source a;
    a.channels = 1;
    a.data.assign(3000, 0.5f);
    a.ended = false;
    Source b;
    b.channels = 1;
    b.data.assign(3000, 0.25f);
    engine_mix_deck_reset(g_mix, 0, 1, 0.0);
    engine_mix_deck_reset(g_mix, 1, 1, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_queue(g_mix, 1, 2000);
    Rendered r;
    render(g_mix, &a, &b, 1024, r);
    CHECK(find_event(r, ENGINE_EV_CROSSFADE) == nullptr);
    a.ended = true; // 1976 left: shorter than the fade, so the fade is the tail
    render(g_mix, &a, &b, 128, r);
    const auto* fade = find_event(r, ENGINE_EV_CROSSFADE);
    CHECK(fade != nullptr);
    if (fade) {
        CHECK_EQ(fade->offset, 1024);
        CHECK_EQ(fade->aux, 1976);
    }
}

void unity_is_bit_exact_and_returns_exact() {
    engine_mix_configure(g_mix, 2, 48000, 64);
    std::mt19937 rng(7);
    std::uniform_real_distribution<float> dist(-1.0f, 1.0f);
    Source a;
    a.channels = 2;
    a.data.resize(20000 * 2);
    for (float& v : a.data) v = dist(rng);
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_start(g_mix, 0);
    Rendered r;
    render(g_mix, &a, nullptr, 4000, r);
    CHECK(std::memcmp(r.pcm.data(), a.data.data(), 4000 * 2 * sizeof(float)) == 0);

    engine_mix_set_rate(g_mix, 1.37);
    render(g_mix, &a, nullptr, 1000, r);
    engine_mix_set_rate(g_mix, 1.0);
    Rendered back;
    render(g_mix, &a, nullptr, 2000, back);
    // Back on a whole frame: an exact copy of some contiguous run of the source.
    int64_t start = -1;
    for (size_t i = 0; i + 1 < a.frames(); ++i) {
        if (a.data[i * 2] == back.pcm[0] && a.data[i * 2 + 1] == back.pcm[1]) {
            start = static_cast<int64_t>(i);
            break;
        }
    }
    CHECK(start > 4000);
    if (start > 0) {
        CHECK(std::memcmp(back.pcm.data(), a.data.data() + start * 2, 2000 * 2 * sizeof(float)) == 0);
        // 1000 frames at 1.37 moved ~1370 source frames.
        CHECK(std::llabs(start - (4000 + 1370)) <= 1);
    }
}

/** Residual of the least-squares fit of a sine at `freq` (relative to its amplitude), dB. */
double sine_residual_db(const float* x, int n, int stride, double freq, double rate) {
    double ss = 0, cc = 0, sc = 0, xs = 0, xc = 0, xm = 0;
    for (int i = 0; i < n; ++i) {
        const double ph = 2.0 * M_PI * freq * i / rate;
        const double s = std::sin(ph), c = std::cos(ph), v = x[i * stride];
        ss += s * s; cc += c * c; sc += s * c; xs += v * s; xc += v * c; xm += v;
    }
    const double det = ss * cc - sc * sc;
    const double a = (xs * cc - xc * sc) / det;
    const double b = (xc * ss - xs * sc) / det;
    double err = 0;
    for (int i = 0; i < n; ++i) {
        const double ph = 2.0 * M_PI * freq * i / rate;
        const double e = x[i * stride] - (a * std::sin(ph) + b * std::cos(ph));
        err += e * e;
    }
    const double amp2 = (a * a + b * b) / 2.0;
    (void)xm;
    return 10.0 * std::log10(err / n / amp2);
}

void varispeed_sine_stays_clean() {
    const double rate = 48000.0;
    for (double speed : {0.5, 0.8, 1.5, 2.0}) {
        engine_mix_configure(g_mix, 2, 48000, 64);
        Source a;
        a.channels = 2;
        const int frames = 48000 * 2;
        a.data.resize(static_cast<size_t>(frames) * 2);
        for (int i = 0; i < frames; ++i) {
            const float v = static_cast<float>(0.5 * std::sin(2.0 * M_PI * 1000.0 * i / rate));
            a.data[i * 2] = v;
            a.data[i * 2 + 1] = -v;
        }
        engine_mix_deck_reset(g_mix, 0, 2, 0.0);
        engine_mix_start(g_mix, 0);
        engine_mix_set_rate(g_mix, speed);
        Rendered r;
        render(g_mix, &a, nullptr, 16384, r, 256);
        // Skip the start (kernel reads silence before frame 0).
        const double db = sine_residual_db(r.pcm.data() + 1024 * 2, 8192, 2, 1000.0 * speed, rate);
        std::printf("  varispeed %.2fx: residual %.1f dB\n", speed, db);
        CHECK(db < -95.0);
        CHECK_EQ(g_mix.underruns, 0u);
    }
}

void underruns_count_only_primed_and_lose_nothing() {
    engine_mix_configure(g_mix, 2, 48000, 512);
    Source a = ramp(2, 1, 4000);
    a.ended = false;
    a.available = 100; // not primed yet: silence, not an underrun
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_start(g_mix, 0);
    Rendered r;
    render(g_mix, &a, nullptr, 256, r);
    CHECK_EQ(g_mix.underruns, 0u);
    CHECK(find_event(r, ENGINE_EV_STARTED) == nullptr);
    a.available = 700; // primed
    render(g_mix, &a, nullptr, 640, r);
    CHECK(find_event(r, ENGINE_EV_STARTED) != nullptr);
    CHECK_EQ(g_mix.underruns, 0u);
    render(g_mix, &a, nullptr, 128, r); // 640 + 128 > 700: runs dry
    CHECK_EQ(g_mix.underruns, 1u);
    CHECK(g_mix.underrunFrames == 68.0);
    a.available = 4000;
    a.ended = true;
    Rendered after;
    render(g_mix, &a, nullptr, 128, after);
    CHECK(after.pcm[0] == 701.0f); // continues with the next frame
    CHECK_EQ(g_mix.underruns, 1u);
}

void successor_not_buffered_is_an_underrun() {
    engine_mix_configure(g_mix, 2, 48000, 64);
    Source a = ramp(2, 1, 300);
    Source b = ramp(2, 301, 300);
    b.ended = false;
    b.available = 0;
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_queue(g_mix, 1, 0);
    Rendered r;
    render(g_mix, &a, &b, 384, r);
    CHECK_EQ(g_mix.underruns, 1u);
    b.available = 300;
    b.ended = true;
    Rendered after;
    render(g_mix, &a, &b, 128, after);
    CHECK(after.pcm[0] == 301.0f);
}

void late_queue_after_lookahead_end() {
    // Varispeed reads ahead; a successor queued after stage 1 saw the end still follows.
    engine_mix_configure(g_mix, 2, 48000, 64);
    Source a = ramp(2, 1, 1000);
    Source b = ramp(2, 1001, 1000);
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_set_rate(g_mix, 1.5);
    Rendered r;
    render(g_mix, &a, nullptr, 640, r); // 960 source frames: look-ahead passed the end
    CHECK(g_mix.eos);
    engine_mix_queue(g_mix, 1, 0);
    render(g_mix, &a, &b, 256, r);
    CHECK(find_event(r, ENGINE_EV_BOUNDARY) != nullptr);
    CHECK(find_event(r, ENGINE_EV_ENDED) == nullptr);
}

void channel_matrices() {
    float m[ENGINE_MIX_MAX_CHANNELS][ENGINE_MIX_MAX_CHANNELS];
    bool identity = false;
    const float s = static_cast<float>(std::sqrt(0.5));
    engine_build_matrix(1, 2, m, identity);
    CHECK(!identity && m[0][0] == 1.0f && m[1][0] == 1.0f);
    engine_build_matrix(1, 6, m, identity);
    CHECK(m[2][0] == 1.0f && m[0][0] == 0.0f);
    engine_build_matrix(6, 2, m, identity); // L R C LFE BL BR
    CHECK(m[0][0] == 1.0f && m[0][2] == s && m[0][3] == 0.0f && m[0][4] == s && m[0][5] == 0.0f);
    CHECK(m[1][1] == 1.0f && m[1][2] == s && m[1][5] == s);
    engine_build_matrix(8, 6, m, identity); // 7.1 -> 5.1: back + side fold into the surround pair
    CHECK(m[4][4] == 1.0f && m[4][6] == 1.0f && m[5][5] == 1.0f && m[5][7] == 1.0f && m[3][3] == 1.0f);
    engine_build_matrix(2, 1, m, identity);
    CHECK(m[0][0] == 0.5f && m[0][1] == 0.5f);
    engine_build_matrix(6, 6, m, identity);
    CHECK(identity);
}

void converter_counts_are_exact() {
    static DspSincConverter c;
    struct Case { int in, out, frames; };
    for (const Case k : {Case{44100, 48000, 132300}, Case{48000, 44100, 48000}, Case{96000, 48000, 9601},
                         Case{44100, 96000, 4410}, Case{88200, 44100, 1}}) {
        dsp_sinc_converter_reset(c, 2, k.in, k.out, 0);
        std::vector<float> in(DSP_SINC_CONVERTER_PUSH_FRAMES * 2, 0.25f);
        std::vector<float> out(4096 * 2);
        int64_t pushed = 0, got = 0;
        while (pushed < k.frames) {
            const int space = dsp_sinc_converter_space(c);
            const int n = static_cast<int>(std::min<int64_t>(space, k.frames - pushed));
            std::memcpy(dsp_sinc_converter_write_ptr(c), in.data(), n * 2 * sizeof(float));
            dsp_sinc_converter_commit(c, n);
            pushed += n;
            for (int g; (g = dsp_sinc_converter_pull(c, out.data(), 4096)) > 0;) got += g;
        }
        dsp_sinc_converter_end(c);
        for (int g; (g = dsp_sinc_converter_pull(c, out.data(), 4096)) > 0;) got += g;
        const int64_t expected = (static_cast<int64_t>(k.frames) * k.out + k.in - 1) / k.in;
        CHECK_EQ(got, expected);
        CHECK_EQ(dsp_sinc_converter_remaining(c), 0);
    }
}

std::vector<float> convert_all(DspSincConverter& c, const float* in, int64_t frames, int channels) {
    std::vector<float> out;
    std::vector<float> buf(4096 * channels);
    int64_t pushed = 0;
    auto drain = [&]() {
        for (int g; (g = dsp_sinc_converter_pull(c, buf.data(), 4096)) > 0;)
            out.insert(out.end(), buf.begin(), buf.begin() + static_cast<size_t>(g) * channels);
    };
    while (pushed < frames) {
        const int space = dsp_sinc_converter_space(c);
        const int n = static_cast<int>(std::min<int64_t>(space, frames - pushed));
        std::memcpy(dsp_sinc_converter_write_ptr(c), in + pushed * channels, static_cast<size_t>(n) * channels * sizeof(float));
        dsp_sinc_converter_commit(c, n);
        pushed += n;
        drain();
    }
    dsp_sinc_converter_end(c);
    drain();
    return out;
}

void converter_quality_and_preroll() {
    static DspSincConverter c;
    const int frames = 44100;
    std::vector<float> sine(frames * 2);
    for (int i = 0; i < frames; ++i) {
        const float v = static_cast<float>(0.5 * std::sin(2.0 * M_PI * 997.0 * i / 44100.0));
        sine[i * 2] = v;
        sine[i * 2 + 1] = v;
    }
    dsp_sinc_converter_reset(c, 2, 44100, 48000, 0);
    const std::vector<float> full = convert_all(c, sine.data(), frames, 2);
    CHECK_EQ(full.size(), static_cast<size_t>(48000 * 2));
    const double db = sine_residual_db(full.data() + 4800 * 2, 32768, 2, 997.0, 48000.0);
    std::printf("  converter 44.1k->48k: residual %.1f dB\n", db);
    CHECK(db < -95.0);

    // A seek to n0 = 11025 (output 12000) with the kernel's history pushed first
    // reproduces the continuous output exactly.
    const int n0 = 11025;
    dsp_sinc_converter_reset(c, 2, 44100, 48000, 10000);
    const int preroll = static_cast<int>(-c.bufStart);
    CHECK(preroll == c.half);
    const std::vector<float> resumed = convert_all(c, sine.data() + static_cast<size_t>(n0 - preroll) * 2, frames - n0 + preroll, 2);
    CHECK_EQ(resumed.size(), full.size() - 12000 * 2);
    CHECK(std::memcmp(resumed.data(), full.data() + 12000 * 2, resumed.size() * sizeof(float)) == 0);
}

// --- beat sync ---------------------------------------------------------------------

constexpr int BEAT_RATE = 48000;

/** A smooth 1 ms pulse on every beat; on `side` of a stereo track, so the decks can be told apart. */
Source beats(double bpm, double first, double seconds, int side) {
    Source s;
    s.channels = 2;
    s.data.assign(static_cast<size_t>(seconds * BEAT_RATE) * 2, 0.0f);
    const double beat = 60.0 / bpm * BEAT_RATE;
    for (double at = first * BEAT_RATE; at < seconds * BEAT_RATE - 200; at += beat) {
        for (int i = std::max(0, static_cast<int>(at) - 48); i < static_cast<int>(at) + 50; ++i) {
            const double u = (i - at) / 48.0;
            if (std::fabs(u) < 1.0) s.data[static_cast<size_t>(i) * 2 + side] += static_cast<float>(0.5 + 0.5 * std::cos(M_PI * u));
        }
    }
    return s;
}

/** Centres of the pulses on one side of the output, in frames. */
std::vector<double> pulse_times(const Rendered& r, int side, double from, double to) {
    std::vector<double> out;
    for (int i = static_cast<int>(from); i < static_cast<int>(to); ++i) {
        double sum = 0.0, moment = 0.0;
        if (r.pcm[static_cast<size_t>(i) * 2 + side] < 0.005f) continue;
        for (; i < static_cast<int>(to) && r.pcm[static_cast<size_t>(i) * 2 + side] >= 0.005f; ++i) {
            sum += r.pcm[static_cast<size_t>(i) * 2 + side];
            moment += static_cast<double>(r.pcm[static_cast<size_t>(i) * 2 + side]) * i;
        }
        if (sum > 1.0) out.push_back(moment / sum); // not a kernel's ripple
    }
    return out;
}

struct BeatCase {
    double bpmA, firstA, bpmB, firstB;
    double rate;    // B frames per output frame
    double startAt; // frames of A
    double bar;     // frames of A
};

/** B's beats onto A's from bar 4 of A on. */
BeatCase beat_case(double bpmA, double firstA, double bpmB, double firstB) {
    BeatCase c{bpmA, firstA, bpmB, firstB, bpmA / bpmB, 0.0, 240.0 / bpmA * BEAT_RATE};
    c.startAt = firstA * BEAT_RATE + 5 * c.bar - firstB * BEAT_RATE / c.rate;
    return c;
}

void beat_sync_locks_the_bars() {
    for (const BeatCase& c : {beat_case(120.0, 0.0, 124.0, 0.25), beat_case(128.0, 0.137, 120.0, 0.9), beat_case(100.0, 0.31, 100.0, 0.02)}) {
        engine_mix_configure(g_mix, 2, BEAT_RATE, 1024);
        Source a = beats(c.bpmA, c.firstA, 30.0, 0);
        Source b = beats(c.bpmB, c.firstB, 40.0, 1);
        engine_mix_deck_reset(g_mix, 0, 2, 0.0);
        engine_mix_deck_reset(g_mix, 1, 2, 0.0);
        engine_mix_start(g_mix, 0);
        const int fade = static_cast<int>(std::lround(4 * c.bar)), glide = BEAT_RATE * 4;
        engine_mix_queue_beats(g_mix, 1, 0, c.startAt, c.bar, c.startAt + 8 * c.bar, fade, glide, c.rate);
        Rendered r;
        render(g_mix, &a, &b, BEAT_RATE * 30, r);
        const auto* entry = find_event(r, ENGINE_EV_BEAT_FADE);
        CHECK(entry != nullptr);
        if (!entry) return;
        CHECK_EQ(entry->offset, static_cast<int>(std::ceil(c.startAt)));
        CHECK_EQ(entry->aux, fade);
        CHECK_EQ(entry->deck, 1);
        // While both play, every beat of B is on a beat of A.
        const double from = entry->offset + fade * 0.1, to = entry->offset + fade * 0.9;
        const std::vector<double> ta = pulse_times(r, 0, from, to), tb = pulse_times(r, 1, from, to);
        CHECK(ta.size() >= 11 && tb.size() >= 11);
        double worst = 0.0;
        for (double t : tb) {
            double nearest = 1e9;
            for (double u : ta) nearest = std::min(nearest, std::fabs(u - t));
            if (t > from + 1000 && t < to - 1000) worst = std::max(worst, nearest);
        }
        std::printf("  beat sync %.0f <- %.0f BPM: beats at most %.2f frames apart over %d frames\n", c.bpmA, c.bpmB, worst, fade);
        CHECK(worst < 0.5);
        const auto* released = find_event(r, ENGINE_EV_RELEASED);
        CHECK(released != nullptr && released->deck == 0 && released->offset == entry->offset + fade);
        // After the glide B is a plain copy, and the playhead knows where in B it is.
        const int64_t end = entry->offset + fade + glide;
        const int64_t rendered = static_cast<int64_t>(r.pcm.size() / 2);
        const double position = engine_mix_position(g_mix);
        CHECK(position == std::floor(position));
        const int64_t shift = static_cast<int64_t>(position) - rendered;
        bool exact = true;
        for (int64_t i = end; i < rendered && exact; ++i)
            exact = r.pcm[static_cast<size_t>(i) * 2 + 1] == b.data[static_cast<size_t>(i + shift) * 2 + 1];
        CHECK(exact);
        CHECK(rendered - end > BEAT_RATE * 2);
        // What it read so far: `rate` over the fade, half the bend over the glide.
        const double expected = c.rate * fade + glide * (1.0 + 0.5 * (c.rate - 1.0)) + static_cast<double>(rendered - end);
        CHECK(std::fabs(position - expected) < 2.0);
        CHECK_EQ(g_mix.underruns, 0u);
    }
}

void beat_sync_is_equal_power_and_clean() {
    engine_mix_configure(g_mix, 2, BEAT_RATE, 1024);
    Source a, b;
    const int frames = BEAT_RATE * 12;
    a.data.assign(static_cast<size_t>(frames) * 2, 0.0f);
    b.data.assign(static_cast<size_t>(frames) * 2, 0.0f);
    for (int i = 0; i < frames; ++i) {
        a.data[static_cast<size_t>(i) * 2] = 1.0f;
        b.data[static_cast<size_t>(i) * 2 + 1] = 1.0f;
    }
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    const int fade = BEAT_RATE * 4;
    engine_mix_queue_beats(g_mix, 1, 0, 48000.0, 96000.0, 48000.0, fade, 48000, 1.05);
    Rendered r;
    render(g_mix, &a, &b, BEAT_RATE * 7, r);
    double worst = 0.0;
    for (int i = 48000 + 100; i < 48000 + fade; ++i) {
        const double l = r.pcm[static_cast<size_t>(i) * 2], rr = r.pcm[static_cast<size_t>(i) * 2 + 1];
        worst = std::max(worst, std::fabs(l * l + rr * rr - 1.0));
    }
    CHECK(worst < 1e-3);
    CHECK(std::fabs(r.pcm[static_cast<size_t>(48000 + fade) * 2 + 1] - 1.0f) < 1e-3f);

    // A tone in the incoming deck comes out as one tone at the bent pitch.
    for (int i = 0; i < frames; ++i) {
        a.data[static_cast<size_t>(i) * 2] = 0.0f;
        b.data[static_cast<size_t>(i) * 2] = b.data[static_cast<size_t>(i) * 2 + 1] = static_cast<float>(0.5 * std::sin(2.0 * M_PI * 997.0 * i / BEAT_RATE));
    }
    a.read = b.read = 0;
    engine_mix_configure(g_mix, 2, BEAT_RATE, 1024);
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    // A fade of one frame: the rest of the hold is the glide, here so long that it is flat.
    engine_mix_queue_beats(g_mix, 1, 0, 4800.0, 96000.0, 4800.0, BEAT_RATE * 6, 48000, 1.05);
    Rendered t;
    render(g_mix, &a, &b, BEAT_RATE * 6, t);
    // Undo the (known) fade-in gain before looking at the tone.
    std::vector<float> tone(32768 * 2);
    for (int i = 0; i < 32768; ++i) {
        const int at = 4800 + BEAT_RATE * 3 + i;
        const double gain = std::sin(0.5 * M_PI * (at - 4800) / (BEAT_RATE * 6.0));
        tone[static_cast<size_t>(i) * 2] = tone[static_cast<size_t>(i) * 2 + 1] = static_cast<float>(t.pcm[static_cast<size_t>(at) * 2] / gain);
    }
    const double db = sine_residual_db(tone.data(), 32768, 2, 997.0 * 1.05, static_cast<double>(BEAT_RATE));
    std::printf("  beat sync at 1.05: tone residual %.1f dB\n", db);
    CHECK(db < -90.0);
}

void beat_sync_slips_and_falls_back() {
    const BeatCase c = beat_case(120.0, 0.0, 118.0, 0.1);
    const int fade = static_cast<int>(std::lround(2 * c.bar));
    auto run = [&](size_t bufferedB, double lastStart, double rate, int lateBy, int seconds, Rendered& r) {
        engine_mix_configure(g_mix, 2, BEAT_RATE, 1024);
        Source a = beats(c.bpmA, c.firstA, 20.0, 0);
        Source b = beats(c.bpmB, c.firstB, 20.0, 1);
        b.available = bufferedB;
        engine_mix_deck_reset(g_mix, 0, 2, 0.0);
        engine_mix_deck_reset(g_mix, 1, 2, 0.0);
        engine_mix_start(g_mix, 0);
        render(g_mix, &a, &b, lateBy, r);
        engine_mix_queue_beats(g_mix, 1, 24000, c.startAt, c.bar, lastStart, fade, 48000, rate);
        const int rest = BEAT_RATE * seconds - lateBy;
        // B's writer gets going one second after the planned entry.
        const int stall = static_cast<int>(c.startAt) + BEAT_RATE - lateBy;
        render(g_mix, &a, &b, stall, r);
        b.available = SIZE_MAX;
        render(g_mix, &a, &b, rest - stall, r);
    };
    const int planned = static_cast<int>(std::ceil(c.startAt));
    {
        Rendered r; // the successor is not there on time: one bar later
        run(100, c.startAt + 3 * c.bar, c.rate, 0, 19, r);
        const auto* entry = find_event(r, ENGINE_EV_BEAT_FADE);
        CHECK(entry != nullptr);
        if (entry) CHECK_EQ(entry->offset, static_cast<int>(std::ceil(c.startAt + c.bar)));
        CHECK(find_event(r, ENGINE_EV_UNDERRUN) == nullptr);
    }
    {
        Rendered r; // queued two bars and a bit late: the next bar line
        run(SIZE_MAX, c.startAt + 6 * c.bar, c.rate, planned + static_cast<int>(2.2 * c.bar), 19, r);
        const auto* entry = find_event(r, ENGINE_EV_BEAT_FADE);
        CHECK(entry != nullptr);
        if (entry) CHECK_EQ(entry->offset, static_cast<int>(std::ceil(c.startAt + 3 * c.bar)));
    }
    {
        Rendered r; // no bar left: the equal-power tail (24000 frames before A's end at 20 s)
        run(100, c.startAt + 0.5 * c.bar, c.rate, 0, 21, r);
        CHECK(find_event(r, ENGINE_EV_BEAT_FADE) == nullptr);
        const auto* tail = find_event(r, ENGINE_EV_CROSSFADE);
        CHECK(tail != nullptr);
        if (tail) CHECK_EQ(tail->offset, BEAT_RATE * 20 - 24000);
    }
    for (double rate : {1.2, 0.5, static_cast<double>(NAN)}) {
        Rendered r; // tempi too far apart for the bend: never planned
        run(SIZE_MAX, c.startAt + 6 * c.bar, rate, 0, 21, r);
        CHECK(find_event(r, ENGINE_EV_BEAT_FADE) == nullptr);
        CHECK(find_event(r, ENGINE_EV_CROSSFADE) != nullptr);
    }
}

/** The current deck runs out inside the fade (its duration was wrong): no jump in the incoming gain. */
void beat_sync_survives_a_short_deck() {
    engine_mix_configure(g_mix, 2, BEAT_RATE, 1024);
    Source a, b;
    a.data.assign(static_cast<size_t>(BEAT_RATE) * 3 * 2, 0.0f);
    b.data.assign(static_cast<size_t>(BEAT_RATE) * 9 * 2, 1.0f);
    a.ended = false; // not known when the fade starts
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_queue_beats(g_mix, 1, 0, 48000.0, 96000.0, 48000.0, BEAT_RATE * 4, 48000, 0.97);
    Rendered r;
    render(g_mix, &a, &b, BEAT_RATE * 3 - 2048, r);
    a.ended = true;
    render(g_mix, &a, &b, BEAT_RATE * 4, r);
    float step = 0.0f;
    for (size_t i = 48000 + 200; i + 1 < r.pcm.size() / 2; ++i) step = std::max(step, std::fabs(r.pcm[(i + 1) * 2] - r.pcm[i * 2]));
    CHECK(step < 1e-3f);
    CHECK(std::fabs(r.pcm[r.pcm.size() - 1] - 1.0f) < 1e-3f);
    const auto* released = find_event(r, ENGINE_EV_RELEASED);
    CHECK(released != nullptr);
    if (released) CHECK_EQ(released->offset, BEAT_RATE * 3);
    CHECK(find_event(r, ENGINE_EV_UNDERRUN) == nullptr);
}

/** Under varispeed the whole mix scales; the playhead stays monotonic through entry and glide. */
void beat_sync_under_varispeed() {
    const BeatCase c = beat_case(125.0, 0.0, 122.0, 0.2);
    engine_mix_configure(g_mix, 2, BEAT_RATE, 1024);
    Source a = beats(c.bpmA, c.firstA, 30.0, 0);
    Source b = beats(c.bpmB, c.firstB, 40.0, 1);
    engine_mix_deck_reset(g_mix, 0, 2, 0.0);
    engine_mix_deck_reset(g_mix, 1, 2, 0.0);
    engine_mix_start(g_mix, 0);
    engine_mix_set_rate(g_mix, 1.31);
    engine_mix_queue_beats(g_mix, 1, 0, c.startAt, c.bar, c.startAt, static_cast<int>(2 * c.bar), 48000, c.rate);
    double last = 0.0;
    int deck = 0;
    bool monotonic = true;
    Rendered r;
    for (int i = 0; i < BEAT_RATE * 14 / 128; ++i) {
        render(g_mix, &a, &b, 128, r);
        const double at = engine_mix_position(g_mix);
        if (g_mix.playDeck != deck) { deck = g_mix.playDeck; last = 0.0; CHECK(at < 256.0); }
        monotonic = monotonic && at >= last && at - last < 128 * 1.31 * 1.09 + 2.0;
        last = at;
    }
    CHECK(monotonic);
    CHECK_EQ(deck, 1);
    const auto* entry = find_event(r, ENGINE_EV_BEAT_FADE);
    CHECK(entry != nullptr);
    if (entry) CHECK(std::fabs(entry->offset * 1.31 - c.startAt) < 4.0);
    CHECK_EQ(g_mix.underruns, 0u);
}

} // namespace

int main() {
    gapless_across_channel_change();
    position_follows_origin_and_boundary();
    crossfade_is_equal_power_over_the_tail();
    crossfade_waits_for_the_writer();
    beat_sync_locks_the_bars();
    beat_sync_is_equal_power_and_clean();
    beat_sync_slips_and_falls_back();
    beat_sync_survives_a_short_deck();
    beat_sync_under_varispeed();
    unity_is_bit_exact_and_returns_exact();
    varispeed_sine_stays_clean();
    underruns_count_only_primed_and_lose_nothing();
    successor_not_buffered_is_an_underrun();
    late_queue_after_lookahead_end();
    channel_matrices();
    converter_counts_are_exact();
    converter_quality_and_preroll();
    return native_test_result("engine_mixer_test");
}
