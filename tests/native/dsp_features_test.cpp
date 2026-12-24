// Rhythm and key (dsp_onset.h, dsp_tempo.h, dsp_key.h through dsp_features.h): synthetic
// tracks with exact answers, then the labelled CC0 loops of tests/native/rhythm.
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <random>
#include <sstream>
#include <string>
#include <vector>

#include "../../src/engine/dsp_features.h"
#include "native_test.h"

#ifndef RHYTHM_CORPUS_DIR
#error "RHYTHM_CORPUS_DIR: see tests/native/CMakeLists.txt"
#endif

static DspFeatures* g_features = nullptr;

struct Click {
    double seconds;
    double hz;
    double gain;
};

/** Decaying tone bursts with an instant attack: the grid is measured against their starts. */
static std::vector<float> render_hits(const std::vector<Click>& hits, double seconds, int rate) {
    std::vector<float> out((size_t)(seconds * rate), 0.0f);
    for (const Click& h : hits) {
        const int from = (int)std::ceil(h.seconds * rate);
        for (int i = 0; i < rate / 8; ++i) {
            const size_t at = (size_t)(from + i);
            if (at >= out.size()) break;
            const double t = (from + i) / (double)rate - h.seconds;
            out[at] += (float)(h.gain * std::exp(-t * 35.0) * std::cos(2.0 * M_PI * h.hz * t));
        }
    }
    return out;
}

/** Kick on 1 and 3, snare-ish on 2 and 4, hats on the eighths: a bar has a beginning. */
static std::vector<Click> rock_bars(double bpm, double firstDownbeat, double seconds) {
    std::vector<Click> hits;
    const double beat = 60.0 / bpm;
    const int from = -(int)std::ceil(firstDownbeat / beat) - 4;
    for (int k = from; firstDownbeat + k * beat < seconds; ++k) {
        const double at = firstDownbeat + k * beat;
        const int inBar = ((k % 4) + 4) % 4;
        for (double e : {0.0, 0.5})
            if (at + e * beat >= 0.0) hits.push_back({at + e * beat, 6000.0, 0.12});
        if (at < 0.0) continue;
        if (inBar == 0) hits.push_back({at, 55.0, 0.8});
        if (inBar == 2) hits.push_back({at, 55.0, 0.5});
        if (inBar % 2 == 1) hits.push_back({at, 900.0, 0.4});
    }
    return hits;
}

static void analyze(const std::vector<float>& pcm, int channels, int rate, int block = 4096, int times = 1) {
    if (!dsp_features_configure(g_features, channels, rate)) std::abort();
    for (int n = 0; n < times; ++n)
        for (size_t i = 0; i < pcm.size(); i += (size_t)block)
            dsp_features_push(*g_features, pcm.data() + i, (int)std::min((size_t)block, pcm.size() - i));
    dsp_features_finish(*g_features);
}

/** Distance (seconds) from `t` to the nearest line of a grid. */
static double off_grid(double t, double origin, double period) {
    const double x = (t - origin) / period;
    return (x - std::round(x)) * period;
}

static void test_grid() {
    struct Case { double bpm; int rate; int channels; double first; };
    for (const Case& c : {Case{120.0, 44100, 1, 0.0}, Case{128.0, 48000, 2, 0.31}, Case{87.35, 44100, 2, 1.2},
                          Case{100.0, 22050, 1, 0.05}, Case{140.0, 96000, 1, 0.9}, Case{110.0, 192000, 1, 0.4}}) {
        const double seconds = 45.0;
        const std::vector<float> mono = render_hits(rock_bars(c.bpm, c.first, seconds), seconds, c.rate);
        std::vector<float> pcm(mono.size() * (size_t)c.channels);
        for (size_t i = 0; i < mono.size(); ++i)
            for (int ch = 0; ch < c.channels; ++ch) pcm[i * (size_t)c.channels + (size_t)ch] = mono[i];
        analyze(pcm, c.channels, c.rate);
        const DspTempo& t = g_features->tempo;
        const double beat = 60.0 / c.bpm;
        std::printf("  %6.2f BPM at %6d Hz: %.4f, confidence %.2f, grid %.2f, start %+.1f ms, end %+.1f ms, bar %+.1f ms\n",
                    c.bpm, c.rate, t.bpm, t.confidence, t.gridConfidence, 1000.0 * off_grid(t.firstBeat, c.first, beat),
                    1000.0 * off_grid(t.firstBeat + 88 * t.period, c.first, beat),
                    1000.0 * off_grid(t.firstDownbeat, c.first, 4 * beat));
        CHECK(t.found);
        CHECK(std::abs(t.bpm / c.bpm - 1.0) < 2e-4);
        CHECK(!t.drift);
        CHECK(t.gridConfidence > 0.5);
        // DSP_TEMPO_ONSET_DELAY_S is set on recorded drums; an instant attack reads some 9 ms early.
        CHECK(std::abs(off_grid(t.firstBeat, c.first, beat)) < 0.012);
        CHECK(std::abs(off_grid(t.firstBeat + 88 * t.period, c.first, beat)) < 0.012);
        CHECK(std::abs(off_grid(t.firstDownbeat, c.first, 4 * beat)) < 0.012);
        CHECK(t.firstBeat >= 0.0 && t.firstBeat < t.period);
        CHECK(t.firstDownbeat >= 0.0 && t.firstDownbeat < 4 * t.period);
        // The tracked beats (Ellis) sit on it too.
        int on = 0;
        for (int i = 0; i < t.beats; ++i) on += std::abs(off_grid(t.beat[i], c.first, beat)) < 0.02;
        CHECK(t.beats >= (int)(seconds / beat) - 3);
        CHECK(on >= t.beats * 9 / 10);
    }
}

/** A breakdown must not make the grid slip: 16 s without drums, then in step again. */
static void test_breakdown() {
    const double bpm = 126.0, beat = 60.0 / bpm, seconds = 80.0;
    std::vector<Click> hits;
    for (const Click& h : rock_bars(bpm, 0.5, seconds))
        if (h.seconds < 32.0 || h.seconds > 48.0) hits.push_back(h);
    std::vector<float> pcm = render_hits(hits, seconds, 44100);
    std::mt19937 rng(1);
    std::normal_distribution<float> noise(0.0f, 0.004f);
    for (float& v : pcm) v += noise(rng);
    analyze(pcm, 1, 44100);
    const DspTempo& t = g_features->tempo;
    CHECK(std::abs(t.bpm / bpm - 1.0) < 2e-4);
    CHECK(!t.drift);
    CHECK(std::abs(off_grid(t.firstBeat + 160 * t.period, 0.5, beat)) < 0.012);
}

static void test_drift() {
    // 118 -> 128 BPM over a minute, as a band might: there is no one grid.
    std::vector<Click> hits;
    double at = 0.1;
    for (int k = 0; at < 60.0; ++k) {
        hits.push_back({at, k % 2 ? 900.0 : 55.0, 0.6});
        at += 60.0 / (118.0 + 10.0 * at / 60.0);
    }
    analyze(render_hits(hits, 60.0, 44100), 1, 44100);
    const DspTempo& t = g_features->tempo;
    std::printf("  118 -> 128 BPM: %.2f, coherence %.2f, on grid %.2f, drift %d\n", t.bpm, t.coherence, t.inliers, t.drift);
    CHECK(t.found);
    CHECK(t.drift);
    // The tracked beats follow what the grid cannot.
    int on = 0;
    for (int i = 0; i < t.beats; ++i) {
        double best = 1.0;
        for (const Click& h : hits) best = std::min(best, std::abs(h.seconds - t.beat[i]));
        on += best < 0.03;
    }
    CHECK(on >= t.beats * 8 / 10);
}

static void test_nothing_to_find() {
    analyze(std::vector<float>(44100 * 20, 0.0f), 1, 44100);
    CHECK(!g_features->tempo.found);
    CHECK(!g_features->key.found);
    analyze(std::vector<float>(1000, 0.5f), 1, 44100); // far shorter than a window
    CHECK(!g_features->tempo.found);
    analyze({}, 2, 48000);
    CHECK(!g_features->tempo.found);
    CHECK(!g_features->key.found);
    // Noise has neither a beat nor a key: whatever comes out is not trusted.
    std::mt19937 rng(7);
    std::normal_distribution<float> noise(0.0f, 0.1f);
    std::vector<float> pcm(44100 * 40);
    for (float& v : pcm) v = noise(rng);
    analyze(pcm, 1, 44100);
    const DspTempo& t = g_features->tempo;
    std::printf("  noise: grid confidence %.2f, drift %d, key confidence %.2f\n", t.gridConfidence, t.drift, g_features->key.confidence);
    CHECK(!t.found || t.drift);
    CHECK(!g_features->key.found || g_features->key.confidence < 0.5);
}

/** The same track in other block sizes gives the same bits: results do not depend on the decoder's packets. */
static void test_blocks() {
    const std::vector<float> pcm = render_hits(rock_bars(122.0, 0.2, 20.0), 20.0, 44100);
    analyze(pcm, 1, 44100, 4096);
    const DspTempo a = g_features->tempo;
    const double key = g_features->key.confidence;
    analyze(pcm, 1, 44100, 977);
    CHECK(a.bpm == g_features->tempo.bpm);
    CHECK(a.firstDownbeat == g_features->tempo.firstDownbeat);
    CHECK_EQ(a.beats, g_features->tempo.beats);
    CHECK(key == g_features->key.confidence);
}

static void add_tone(std::vector<float>& out, int rate, double from, double seconds, double midi, double gain, double cents) {
    const double hz = 440.0 * std::pow(2.0, (midi - 69.0 + cents / 100.0) / 12.0);
    for (int i = 0; i < (int)(seconds * rate); ++i) {
        const size_t at = (size_t)(from * rate) + (size_t)i;
        if (at >= out.size()) return;
        const double t = i / (double)rate, env = std::min(1.0, t * 100.0) * std::exp(-t * 1.5);
        for (int h = 1; h <= 4; ++h) out[at] += (float)(gain * env * std::pow(0.5, h - 1) * std::sin(2.0 * M_PI * hz * h * t));
    }
}

/** I-IV-V-I (i-iv-V-i in minor) with a bass, in all 24 keys and off concert pitch. */
static void test_keys() {
    const int rate = 44100;
    double score = 0.0;
    int exact = 0;
    for (int key = 0; key < DSP_KEY_COUNT; ++key) {
        const bool minor = key >= 12;
        const double cents = (key % 5 - 2) * 15.0;
        std::vector<float> pcm((size_t)rate * 16, 0.0f);
        const int roots[8] = {0, 5, 7, 0, 0, 5, 7, 0};
        for (int c = 0; c < 8; ++c) {
            const int root = 48 + key % 12 + roots[c];
            const int third = minor && roots[c] != 7 ? 3 : 4;
            add_tone(pcm, rate, c * 2.0, 2.0, root - 12, 0.2, cents);
            for (int n : {0, third, 7, 12}) add_tone(pcm, rate, c * 2.0, 2.0, root + 12 + n, 0.1, cents);
        }
        analyze(pcm, 1, rate);
        const DspKey& k = g_features->key;
        CHECK(k.found);
        const int said = k.tonic + (k.minor ? 12 : 0);
        score += dsp_key_score(said, key);
        exact += said == key;
        CHECK(std::abs(k.tuningCents - cents) < 5.0);
    }
    std::printf("  cadences: %d of 24 keys exact, MIREX %.3f\n", exact, score / DSP_KEY_COUNT);
    CHECK(exact >= 22);

    CHECK_EQ(dsp_key_camelot(0, false), 8);  // C major 8B
    CHECK_EQ(dsp_key_camelot(9, true), 8);   // A minor 8A
    CHECK_EQ(dsp_key_camelot(7, false), 9);  // G major 9B
    CHECK_EQ(dsp_key_camelot(11, false), 1); // B major 1B
    CHECK_EQ(dsp_key_camelot(8, true), 1);   // G sharp minor 1A
    CHECK_EQ(dsp_key_camelot(4, false), 12); // E major 12B
    CHECK(dsp_key_score(7, 0) == 0.5 && dsp_key_score(5, 0) == 0.5);
    CHECK(dsp_key_score(12 + 9, 0) == 0.3 && dsp_key_score(0, 12 + 9) == 0.3);
    CHECK(dsp_key_score(12, 0) == 0.2 && dsp_key_score(2, 0) == 0.0);
}

// --- labelled loops --------------------------------------------------------------------

static uint32_t le(const std::string& d, size_t at, int bytes) {
    uint32_t v = 0;
    for (int i = 0; i < bytes; ++i) v |= (uint32_t)(uint8_t)d[at + (size_t)i] << (8 * i);
    return v;
}

/** Mono IMA ADPCM WAVE (the corpus' only format). */
static std::vector<float> read_adpcm(const std::string& path, int& rate) {
    static const int index[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};
    static const int steps[89] = {
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
        130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060,
        1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132,
        7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767};
    std::ifstream file(path, std::ios::binary);
    const std::string d((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
    std::vector<float> out;
    if (d.size() < 44 || d.compare(0, 4, "RIFF") != 0) return out;
    size_t blockSize = 0;
    for (size_t at = 12; at + 8 <= d.size();) {
        const std::string id = d.substr(at, 4);
        const size_t size = le(d, at + 4, 4);
        if (id == "fmt ") {
            if (le(d, at + 8, 2) != 0x11 || le(d, at + 10, 2) != 1) return out;
            rate = (int)le(d, at + 12, 4);
            blockSize = le(d, at + 20, 2);
        }
        if (id == "data") {
            const size_t end = std::min(d.size(), at + 8 + size);
            for (size_t block = at + 8; block + 4 < end; block += blockSize) {
                int value = (int16_t)le(d, block, 2), step = (uint8_t)d[block + 2];
                out.push_back((float)value / 32768.0f);
                for (size_t i = block + 4; i < std::min(end, block + blockSize); ++i)
                    for (int shift : {0, 4}) {
                        const int code = ((uint8_t)d[i] >> shift) & 15;
                        int diff = steps[step] >> 3;
                        if (code & 1) diff += steps[step] >> 2;
                        if (code & 2) diff += steps[step] >> 1;
                        if (code & 4) diff += steps[step];
                        value = std::max(-32768, std::min(32767, code & 8 ? value - diff : value + diff));
                        step = std::max(0, std::min(88, step + index[code]));
                        out.push_back((float)value / 32768.0f);
                    }
            }
        }
        at += 8 + size + (size & 1);
    }
    return out;
}

/** x2 with a windowed sinc: the key loops are stored at 11 kHz, below the analysis rate. */
static std::vector<float> upsample2(const std::vector<float>& x) {
    constexpr int ZEROS = 16;
    const int n = (int)x.size();
    std::vector<float> out((size_t)n * 2);
    for (int i = 0; i < n; ++i) {
        out[(size_t)i * 2] = x[(size_t)i];
        double v = 0.0;
        for (int k = -ZEROS + 1; k <= ZEROS; ++k) {
            const double t = k - 0.5;
            const double w = 0.5 + 0.5 * std::cos(M_PI * t / ZEROS);
            v += x[(size_t)(((i + k) % n + n) % n)] * w * std::sin(M_PI * t) / (M_PI * t); // a loop: wrap
        }
        out[(size_t)i * 2 + 1] = (float)v;
    }
    return out;
}

static int parse_key(const std::string& label) {
    static const char* names[12] = {"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"};
    const std::string note = label.substr(0, label.find(' '));
    for (int i = 0; i < 12; ++i)
        if (note == names[i]) return i + (label.find("minor") != std::string::npos ? 12 : 0);
    return -1;
}

static void test_corpus() {
    std::ifstream list(std::string(RHYTHM_CORPUS_DIR) + "/labels.tsv");
    std::string line;
    int tempi = 0, strict = 0, octave = 0, keys = 0, exact = 0;
    double score = 0.0;
    while (std::getline(list, line)) {
        if (line.empty() || line[0] == '#') continue;
        std::istringstream row(line);
        std::string kind, file, frames, label;
        std::getline(row, kind, '\t');
        std::getline(row, file, '\t');
        std::getline(row, frames, '\t');
        std::getline(row, label, '\t');
        int rate = 0;
        std::vector<float> pcm = read_adpcm(std::string(RHYTHM_CORPUS_DIR) + "/" + file, rate);
        const size_t length = (size_t)std::atol(frames.c_str());
        CHECK(pcm.size() >= length && rate > 0);
        if (pcm.size() < length || rate == 0) continue;
        pcm.resize(length); // the codec pads its last block, and a loop must stay in time
        if (rate < 22050) { pcm = upsample2(pcm); rate *= 2; }
        // Loops of a few seconds: play them for forty.
        const double seconds = (double)pcm.size() / rate;
        analyze(pcm, 1, rate, 4096, std::max(1, (int)std::ceil(40.0 / seconds)));
        if (kind == "tempo") {
            const double truth = std::atof(label.c_str()), said = g_features->tempo.bpm;
            auto near = [&](double factor) { return std::abs(said / (truth * factor) - 1.0) <= 0.02; };
            const bool hit = near(1.0), family = hit || near(2.0) || near(0.5);
            ++tempi;
            strict += hit;
            octave += family;
            if (!hit) std::printf("    %s: %.2f, labelled %.0f%s\n", file.c_str(), said, truth, family ? " (octave)" : "");
        } else {
            const int truth = parse_key(label), said = g_features->key.tonic + (g_features->key.minor ? 12 : 0);
            CHECK(truth >= 0);
            const double s = g_features->key.found ? dsp_key_score(said, truth) : 0.0;
            ++keys;
            exact += s == 1.0;
            score += s;
            if (s < 1.0) std::printf("    %s: %d%c, labelled %s (%.1f)\n", file.c_str(), dsp_key_camelot(said % 12, said >= 12), said >= 12 ? 'A' : 'B', label.c_str(), s);
        }
    }
    std::printf("  loops: BPM within 2%%: %d of %d (%d with octave errors allowed); key: MIREX %.3f, %d of %d exact\n",
                strict, tempi, octave, score / std::max(1, keys), exact, keys);
    CHECK(tempi >= 20 && keys >= 15);
    // The targets of the analysis: 90 % of the tempi, 0.7 MIREX on the keys. Which of a tempo
    // and its double is meant is partly the labeller's taste; the strict count is held to a
    // floor instead (it was 21 of 24, see the README for the larger held-out sets).
    CHECK(octave >= 0.9 * tempi);
    CHECK(strict >= 0.8 * tempi);
    CHECK(score >= 0.7 * keys);
}

int main() {
    test_grid();
    test_breakdown();
    test_drift();
    test_nothing_to_find();
    test_blocks();
    test_keys();
    test_corpus();
    return native_test_result("dsp_features_test");
}
