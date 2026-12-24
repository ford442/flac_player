#pragma once
// Two-deck mixer of the buffered engine (#294). Runs as WASM inside the engine
// AudioWorklet (src/audio/worklets/engineProcessor.ts); the engine worker fills
// one ring per deck at the context rate, and the processor copies each ring into
// its deck's window here before every render slice.
//
//   deck A ─┐                         ┌─ gapless: A's last frame, then B's first
//           ├─ stage 1 (source time) ─┤  crossfade: equal power over A's tail
//   deck B ─┘   channel map → W       │  beat sync: B at A's tempo, bar on bar
//                                     └─ history ─ stage 2 (varispeed) ─ out (W ch)
//
// Stage 1 produces one frame of the mixed stream at a time, in source time: the
// current deck, then the queued deck the frame after the current one ends (any
// channel count, mapped to the output width W) or, with a fade length set, both
// decks under cos/sin gains once the current deck's remaining frames fit the
// fade. Stage 2 reads that stream at `rate` frames per output frame through the
// windowed sinc of dsp_sinc.h, or copies it untouched at 1× on a whole frame,
// so the 1× path is bit-exact. Events (boundary, release, end) are stamped with
// their stream index in stage 1 and emitted when stage 2's playhead reaches it,
// so they line up with what is audible, not with what was read ahead.
//
// A deck that is current, primed and has nothing to give stalls the playhead:
// the rest of that render is silence and the underrun counter goes up. Before a
// deck is primed (load, seek) the silence is expected and not counted.
//
// Beat sync (engine_mix_queue_beats): the main thread works out, from both tracks' beat
// grids (src/audio/engine/beatSync.ts), on which frame of the current deck the queued one
// has to come in, and at which rate, for its bars to fall on the current deck's. Stage 1
// then reads the incoming deck through the same windowed sinc at that rate (varispeed: its
// pitch moves with it), under the same cos/sin gains over a whole number of bars; when the
// other deck is gone the rate glides back to 1 and the read position lands on a whole
// frame, so the copy is bit-exact again. The incoming position is a closed formula of the
// stream index (engine_warp_position): no error builds up, and the playhead, which trails
// stage 1, reads the same one. When the deck is not ready in time the entry slips by whole
// bars; when no bar is left it is the equal-power crossfade.
//
// The audio thread is the only caller; nothing here allocates.

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

#include "dsp_sinc.h"

constexpr int ENGINE_MIX_MAX_CHANNELS = 8;
/** Frames one deck window holds (the processor tops it up before every slice). */
constexpr int ENGINE_MIX_WINDOW_FRAMES = 2048;
/** Output frames per render call at most (the processor slices bigger quanta). */
constexpr int ENGINE_MIX_MAX_RENDER = 256;
/** Mixed-stream history for the varispeed kernel (power of two). */
constexpr int ENGINE_MIX_HISTORY_FRAMES = 1024;
constexpr double ENGINE_MIX_MIN_RATE = 0.25;
constexpr double ENGINE_MIX_MAX_RATE = 4.0;
constexpr int ENGINE_MIX_MAX_EVENTS = 16;

/** Taps each side of the playhead at the top rate (dsp_sinc_half_taps at ENGINE_MIX_MAX_RATE). */
constexpr int ENGINE_MIX_MAX_HALF_TAPS = static_cast<int>(DSP_SINC_ZEROS * ENGINE_MIX_MAX_RATE / DSP_SINC_ROLLOFF) + 2;
// Stage 2 pulls stage 1 one output frame at a time, so the history only spans the kernel.
static_assert(2 * ENGINE_MIX_MAX_HALF_TAPS + 8 < ENGINE_MIX_HISTORY_FRAMES, "history must span the widest kernel");

/** Beat sync bends the incoming deck's rate by this much at most (a DJ deck's pitch fader). */
constexpr double ENGINE_MIX_MAX_BEND = 0.08;
/** Taps each side of a bent deck's read position. */
constexpr int ENGINE_MIX_BEND_HALF_TAPS =
    static_cast<int>(DSP_SINC_ZEROS * (1.0 + ENGINE_MIX_MAX_BEND) / DSP_SINC_ROLLOFF) + 2;
/** Frames a deck window keeps behind the read position for them. */
constexpr int ENGINE_MIX_WINDOW_HISTORY = ENGINE_MIX_BEND_HALF_TAPS + 1;
static_assert((ENGINE_MIX_MAX_RENDER * ENGINE_MIX_MAX_RATE + 2 * ENGINE_MIX_MAX_HALF_TAPS) * (1.0 + ENGINE_MIX_MAX_BEND)
                      + ENGINE_MIX_BEND_HALF_TAPS + ENGINE_MIX_WINDOW_HISTORY
                  < ENGINE_MIX_WINDOW_FRAMES,
              "one render slice at the top rate must fit a full window");

enum EngineMixEvent {
    /** The playhead entered `deck` (gapless switch); aux = 0. */
    ENGINE_EV_BOUNDARY = 1,
    /** The playhead entered `deck` at the start of a crossfade; aux = fade frames. */
    ENGINE_EV_CROSSFADE = 2,
    /** `deck` is no longer read; its ring may be reused. */
    ENGINE_EV_RELEASED = 3,
    /** The playhead passed the end of the last deck. */
    ENGINE_EV_ENDED = 4,
    /** First audible frame of the current deck after start / seek. */
    ENGINE_EV_STARTED = 5,
    /** A primed deck ran dry; aux = silent frames in this render. */
    ENGINE_EV_UNDERRUN = 6,
    /** As ENGINE_EV_CROSSFADE, on the beat: the other deck has not reached its end yet. */
    ENGINE_EV_BEAT_FADE = 7,
};

struct EngineMixEventRecord {
    int32_t type;
    int32_t deck;
    int32_t offset; // output frame within the render call
    int32_t aux;
};

/** How a beat-synced deck's position follows the stream (engine_warp_position). */
struct EngineMixWarp {
    bool active = false;
    /** Stream index at which the deck came in, and its position then (0 <= first < rate). */
    int64_t at = 0;
    double first = 0.0;
    /** Deck frames per stream frame while the tempi are held together. */
    double rate = 1.0;
    int64_t hold = 0;
    /** Stream frames over which the rate goes back to 1, and what it adds to them on the way. */
    int64_t glide = 0;
    double extra = 0.0;
};

/** When and how to bring the queued deck in on the beat. */
struct EngineMixBeatPlan {
    bool active = false;
    /** Current deck's position (frames, fractional) at which the queued deck's first frame belongs. */
    double startAt = 0.0;
    /** The entry may slip by whole bars, up to here. */
    double barFrames = 0.0;
    double lastStartAt = 0.0;
    int64_t fadeFrames = 0;
    int64_t glideFrames = 0;
    double rate = 1.0;
};

struct EngineMixDeck {
    int channels = 2;
    int start = 0; // first unread frame in buf
    int count = 0; // unread frames
    /** Frames still in the deck's ring (reported before each render). */
    int64_t ringFrames = 0;
    bool ended = false; // the writer finished; ring + window is all there is
    bool primed = false;
    /** Deck-local frame (context rate) of the first frame read after reset. */
    double origin = 0.0;
    /** Frames read since then. */
    int64_t taken = 0;
    EngineMixWarp warp;
    /** channels x W matrix, row per output channel; identity flagged. */
    bool identity = true;
    float matrix[ENGINE_MIX_MAX_CHANNELS][ENGINE_MIX_MAX_CHANNELS] = {};
    alignas(16) float buf[ENGINE_MIX_WINDOW_FRAMES * ENGINE_MIX_MAX_CHANNELS];
};

struct EngineMixPending {
    int32_t type;
    int32_t deck;
    int32_t aux;
    int64_t at; // stream index
};

struct EngineMixer {
    int width = 2;
    int sampleRate = 48000;
    int primeFrames = 4096;
    EngineMixDeck decks[2];

    int cur = -1;      // deck stage 1 reads
    int next = -1;     // queued successor
    int nextFade = 0;  // fade length for the successor, frames (0 = gapless)
    EngineMixBeatPlan beat; // or on the beat
    int fadeOut = -1;  // deck fading out (crossfade in progress)
    bool fading = false; // cur is under a fade-in gain
    int64_t fadePos = 0;
    int64_t fadeLen = 0;
    bool eos = false;
    int64_t eosAt = 0;

    // Stage 1 output: the mixed stream, W wide.
    int64_t produced = 0;
    alignas(16) float history[ENGINE_MIX_HISTORY_FRAMES * ENGINE_MIX_MAX_CHANNELS];

    // Stage 2.
    double rate = 1.0;
    int64_t playInt = 0;
    double playFrac = 0.0;
    bool started = false;
    bool endedEmitted = false;
    int playDeck = -1;
    int64_t playOriginAt = 0;
    double playOrigin = 0.0;

    EngineMixPending pending[ENGINE_MIX_MAX_EVENTS];
    int pendingCount = 0;
    EngineMixEventRecord events[ENGINE_MIX_MAX_EVENTS];
    int eventCount = 0;

    uint32_t underruns = 0;
    double underrunFrames = 0.0;

    alignas(16) float weights[2 * ENGINE_MIX_MAX_HALF_TAPS];
    alignas(16) float out[ENGINE_MIX_MAX_RENDER * ENGINE_MIX_MAX_CHANNELS];
};

// --- channel layouts -------------------------------------------------------

enum EngineSpeaker { SPK_M, SPK_L, SPK_R, SPK_C, SPK_LFE, SPK_BL, SPK_BR, SPK_BC, SPK_SL, SPK_SR, SPK_COUNT };

/** WAVE / FLAC default order per channel count (1..8). */
inline const int* engine_layout(int channels) {
    static const int l1[] = {SPK_M};
    static const int l2[] = {SPK_L, SPK_R};
    static const int l3[] = {SPK_L, SPK_R, SPK_C};
    static const int l4[] = {SPK_L, SPK_R, SPK_BL, SPK_BR};
    static const int l5[] = {SPK_L, SPK_R, SPK_C, SPK_BL, SPK_BR};
    static const int l6[] = {SPK_L, SPK_R, SPK_C, SPK_LFE, SPK_BL, SPK_BR};
    static const int l7[] = {SPK_L, SPK_R, SPK_C, SPK_LFE, SPK_BC, SPK_SL, SPK_SR};
    static const int l8[] = {SPK_L, SPK_R, SPK_C, SPK_LFE, SPK_BL, SPK_BR, SPK_SL, SPK_SR};
    static const int* layouts[] = {l1, l2, l3, l4, l5, l6, l7, l8};
    return layouts[std::max(1, std::min(8, channels)) - 1];
}

inline int engine_slot(int outCh, int speaker) {
    const int* layout = engine_layout(outCh);
    for (int i = 0; i < outCh; ++i) {
        if (layout[i] == speaker) return i;
    }
    return -1;
}

/**
 * Up/down-mix matrix from `inCh` to `outCh` (Web Audio's speaker rules where it
 * has them: mono → L/R on 2 and 4 channels, → C on 5.1; surround folds into the
 * front at √½; LFE is dropped when there is no LFE out).
 */
inline void engine_build_matrix(int inCh, int outCh, float m[ENGINE_MIX_MAX_CHANNELS][ENGINE_MIX_MAX_CHANNELS], bool& identity) {
    for (int o = 0; o < ENGINE_MIX_MAX_CHANNELS; ++o) {
        for (int i = 0; i < ENGINE_MIX_MAX_CHANNELS; ++i) m[o][i] = 0.0f;
    }
    identity = inCh == outCh;
    if (identity) {
        for (int c = 0; c < inCh; ++c) m[c][c] = 1.0f;
        return;
    }
    const float s = static_cast<float>(std::sqrt(0.5));
    const int* in = engine_layout(inCh);
    auto add = [&](int speaker, int inIndex, float gain) {
        const int slot = engine_slot(outCh, speaker);
        if (slot >= 0) m[slot][inIndex] += gain;
        return slot >= 0;
    };
    if (outCh == 1) {
        for (int i = 0; i < inCh; ++i) {
            const int spk = in[i];
            float g = 0.0f;
            if (spk == SPK_M || spk == SPK_C) g = 1.0f;
            else if (spk == SPK_L || spk == SPK_R) g = inCh == 2 ? 0.5f : s;
            else if (spk != SPK_LFE) g = 0.5f;
            m[0][i] += g;
        }
        return;
    }
    for (int i = 0; i < inCh; ++i) {
        switch (in[i]) {
        case SPK_M:
            if (engine_slot(outCh, SPK_C) >= 0) add(SPK_C, i, 1.0f);
            else { add(SPK_L, i, 1.0f); add(SPK_R, i, 1.0f); }
            break;
        case SPK_L: add(SPK_L, i, 1.0f); break;
        case SPK_R: add(SPK_R, i, 1.0f); break;
        case SPK_C:
            if (!add(SPK_C, i, 1.0f)) { add(SPK_L, i, s); add(SPK_R, i, s); }
            break;
        case SPK_LFE: add(SPK_LFE, i, 1.0f); break;
        case SPK_BL:
            if (!add(SPK_BL, i, 1.0f) && !add(SPK_SL, i, 1.0f)) add(SPK_L, i, s);
            break;
        case SPK_BR:
            if (!add(SPK_BR, i, 1.0f) && !add(SPK_SR, i, 1.0f)) add(SPK_R, i, s);
            break;
        case SPK_SL:
            if (!add(SPK_SL, i, 1.0f) && !add(SPK_BL, i, 1.0f)) add(SPK_L, i, s);
            break;
        case SPK_SR:
            if (!add(SPK_SR, i, 1.0f) && !add(SPK_BR, i, 1.0f)) add(SPK_R, i, s);
            break;
        case SPK_BC:
            if (engine_slot(outCh, SPK_BC) >= 0) add(SPK_BC, i, 1.0f);
            else if (engine_slot(outCh, SPK_BL) >= 0) { add(SPK_BL, i, s); add(SPK_BR, i, s); }
            else if (engine_slot(outCh, SPK_SL) >= 0) { add(SPK_SL, i, s); add(SPK_SR, i, s); }
            else { add(SPK_L, i, 0.5f); add(SPK_R, i, 0.5f); }
            break;
        default: break;
        }
    }
}

inline void engine_map_frame(const EngineMixDeck& d, const float* in, float* out, int width, float gain) {
    if (d.identity) {
        if (gain == 1.0f) {
            for (int c = 0; c < width; ++c) out[c] = in[c];
        } else {
            for (int c = 0; c < width; ++c) out[c] = gain * in[c];
        }
        return;
    }
    for (int o = 0; o < width; ++o) {
        float acc = 0.0f;
        const float* row = d.matrix[o];
        for (int i = 0; i < d.channels; ++i) acc += row[i] * in[i];
        out[o] = gain * acc;
    }
}

// --- setup -----------------------------------------------------------------

inline void engine_mix_clear_stream(EngineMixer& m) {
    m.produced = 0;
    m.playInt = 0;
    m.playFrac = 0.0;
    m.pendingCount = 0;
    m.eos = false;
    m.eosAt = 0;
    m.endedEmitted = false;
    m.started = false;
    m.fadeOut = -1;
    m.fading = false;
    m.fadePos = 0;
    m.fadeLen = 0;
    std::memset(m.history, 0, sizeof(m.history));
}

inline void engine_mix_configure(EngineMixer& m, int width, int sampleRate, int primeFrames) {
    dsp_sinc_init();
    m.width = std::max(1, std::min(ENGINE_MIX_MAX_CHANNELS, width));
    m.sampleRate = std::max(1, sampleRate);
    m.primeFrames = std::max(1, primeFrames);
    m.cur = -1;
    m.next = -1;
    m.nextFade = 0;
    m.beat.active = false;
    m.playDeck = -1;
    m.playOrigin = 0.0;
    m.playOriginAt = 0;
    m.rate = 1.0;
    m.underruns = 0;
    m.underrunFrames = 0.0;
    m.eventCount = 0;
    for (EngineMixDeck& d : m.decks) {
        d.start = d.count = 0;
        d.ringFrames = 0;
        d.ended = false;
        d.primed = false;
        d.origin = 0.0;
        d.taken = 0;
        d.warp = EngineMixWarp{};
        engine_build_matrix(d.channels, m.width, d.matrix, d.identity);
    }
    engine_mix_clear_stream(m);
}

inline bool engine_mix_valid_deck(int deck) { return deck == 0 || deck == 1; }

/** New stream (load or seek) on `deck`: empty window, unprimed, not ended. */
inline void engine_mix_deck_reset(EngineMixer& m, int deck, int channels, double origin) {
    if (!engine_mix_valid_deck(deck)) return;
    EngineMixDeck& d = m.decks[deck];
    d.channels = std::max(1, std::min(ENGINE_MIX_MAX_CHANNELS, channels));
    d.start = d.count = 0;
    d.ringFrames = 0;
    d.ended = false;
    d.primed = false;
    d.origin = origin;
    d.taken = 0;
    d.warp = EngineMixWarp{};
    engine_build_matrix(d.channels, m.width, d.matrix, d.identity);
}

/** Frames the deck window can take now; compacts it first. */
inline int engine_mix_window_space(EngineMixer& m, int deck) {
    if (!engine_mix_valid_deck(deck)) return 0;
    EngineMixDeck& d = m.decks[deck];
    // Frames already read stay as long as a bent read may need them for its kernel.
    const int keep = d.warp.active ? std::min(d.start, ENGINE_MIX_WINDOW_HISTORY) : 0;
    const int drop = d.start - keep;
    if (drop > 0) {
        std::memmove(d.buf, d.buf + static_cast<size_t>(drop) * d.channels,
                     static_cast<size_t>(keep + d.count) * d.channels * sizeof(float));
        d.start = keep;
    }
    return ENGINE_MIX_WINDOW_FRAMES - d.start - d.count;
}

/** Where the processor writes after engine_mix_window_space(). */
inline float* engine_mix_window_write_ptr(EngineMixer& m, int deck) {
    EngineMixDeck& d = m.decks[engine_mix_valid_deck(deck) ? deck : 0];
    return d.buf + static_cast<size_t>(d.start + d.count) * d.channels;
}

inline void engine_mix_window_commit(EngineMixer& m, int deck, int frames) {
    if (!engine_mix_valid_deck(deck)) return;
    EngineMixDeck& d = m.decks[deck];
    d.count = std::min(ENGINE_MIX_WINDOW_FRAMES - d.start, d.count + std::max(0, frames));
}

inline void engine_mix_update_prime(EngineMixer& m, EngineMixDeck& d) {
    if (!d.primed && (d.ended || d.count + d.ringFrames >= m.primeFrames)) d.primed = true;
}

/** What is left in the deck's ring and whether its writer is done. */
inline void engine_mix_deck_status(EngineMixer& m, int deck, double ringFrames, int ended) {
    if (!engine_mix_valid_deck(deck)) return;
    EngineMixDeck& d = m.decks[deck];
    d.ringFrames = static_cast<int64_t>(std::max(0.0, ringFrames));
    d.ended = ended != 0;
    engine_mix_update_prime(m, d);
}

inline void engine_mix_push_pending(EngineMixer& m, int type, int deck, int aux, int64_t at) {
    if (m.pendingCount >= ENGINE_MIX_MAX_EVENTS) return;
    m.pending[m.pendingCount++] = {type, deck, aux, at};
}

inline void engine_mix_emit(EngineMixer& m, int type, int deck, int offset, int aux) {
    if (m.eventCount >= ENGINE_MIX_MAX_EVENTS) return;
    m.events[m.eventCount++] = {type, deck, offset, aux};
}

/**
 * Hard cut to `deck` (load or seek): the stream restarts at the deck's origin.
 * Whatever played before is dropped without events (the caller asked for it).
 */
inline void engine_mix_start(EngineMixer& m, int deck) {
    if (!engine_mix_valid_deck(deck)) return;
    engine_mix_clear_stream(m);
    if (m.next == deck) m.next = -1;
    m.cur = deck;
    m.playDeck = deck;
    m.playOriginAt = 0;
    m.playOrigin = m.decks[deck].origin;
}

/** Nothing plays (stop / unload); queued successor dropped too. */
inline void engine_mix_stop(EngineMixer& m) {
    engine_mix_clear_stream(m);
    m.cur = -1;
    m.next = -1;
    m.playDeck = -1;
}

/** `deck` follows the current one: gapless (fadeFrames 0) or crossfaded. */
inline void engine_mix_queue(EngineMixer& m, int deck, int fadeFrames) {
    if (!engine_mix_valid_deck(deck) || deck == m.cur) return;
    m.next = deck;
    m.nextFade = std::max(0, fadeFrames);
    m.beat.active = false;
    if (m.eos && !m.endedEmitted) {
        // Stage 1 read past the end ahead of the playhead (varispeed look-ahead):
        // take the successor from the end instead of the silence after it.
        m.eos = false;
        m.produced = m.eosAt;
    }
}

/**
 * `deck` follows the current one on the beat: its first frame belongs at the current
 * deck's position `startAt` (or a whole number of `barFrames` later, up to `lastStartAt`)
 * and it runs at `rate` for `fadeFrames`, then back to 1 within `glideFrames`. Falls back
 * to `fallbackFade`, as engine_mix_queue, when the numbers make no sense or no entry is left.
 */
inline void engine_mix_queue_beats(EngineMixer& m, int deck, int fallbackFade, double startAt, double barFrames,
                                   double lastStartAt, int fadeFrames, int glideFrames, double rate) {
    engine_mix_queue(m, deck, fallbackFade);
    if (m.next != deck || !std::isfinite(startAt) || !std::isfinite(barFrames) || !std::isfinite(lastStartAt)) return;
    // The bend has some slack for rounding on the way here.
    if (!(std::abs(rate - 1.0) <= ENGINE_MIX_MAX_BEND + 1e-9) || !(barFrames >= 1.0) || fadeFrames < 1) return;
    m.beat = EngineMixBeatPlan{true, startAt, barFrames, lastStartAt, fadeFrames, std::max(1, glideFrames), rate};
}

inline void engine_mix_unqueue(EngineMixer& m) {
    m.next = -1;
    m.beat.active = false;
}

inline void engine_mix_set_rate(EngineMixer& m, double rate) {
    if (!std::isfinite(rate)) rate = 1.0;
    m.rate = std::max(ENGINE_MIX_MIN_RATE, std::min(ENGINE_MIX_MAX_RATE, rate));
}

// --- a deck bent to another tempo --------------------------------------------

/** Deck frames read `x` stream frames after the deck came in. */
inline double engine_warp_position(const EngineMixWarp& w, double x) {
    if (!w.active) return x;
    if (x <= static_cast<double>(w.hold)) return w.first + w.rate * x;
    const double held = w.first + w.rate * static_cast<double>(w.hold);
    const double y = x - static_cast<double>(w.hold);
    if (y >= static_cast<double>(w.glide)) return std::round(held + static_cast<double>(w.glide) + w.extra) + (y - static_cast<double>(w.glide));
    // The bend fades out along 1 - 3u^2 + 2u^3; this is its integral, 1/2 over the glide.
    const double u = y / static_cast<double>(w.glide);
    return held + y + w.extra * (2.0 * u - 2.0 * u * u * u + u * u * u * u);
}

/** The deck is still read between frames (not yet back at 1 on a whole frame). */
inline bool engine_warp_bends(const EngineMixer& m, const EngineMixDeck& d) {
    return d.warp.active && m.produced - d.warp.at < d.warp.hold + d.warp.glide;
}

inline void engine_warp_begin(EngineMixDeck& d, int64_t at, double first, const EngineMixBeatPlan& plan, int64_t hold) {
    EngineMixWarp& w = d.warp;
    w.active = true;
    w.at = at;
    w.first = first;
    w.rate = plan.rate;
    w.hold = hold;
    w.glide = plan.glideFrames;
    // What the glide adds on top of 1x, give or take half a frame so that it ends on a whole one.
    const double held = first + plan.rate * static_cast<double>(hold);
    const double bend = 0.5 * (plan.rate - 1.0) * static_cast<double>(w.glide);
    w.extra = std::round(held + static_cast<double>(w.glide) + bend) - held - static_cast<double>(w.glide);
}

// --- stage 1: the mixed stream in source time -------------------------------

inline bool engine_mix_deck_drained(const EngineMixDeck& d) {
    return d.ended && d.count == 0 && d.ringFrames == 0;
}
inline int64_t engine_mix_deck_remaining(const EngineMixDeck& d) { return d.count + d.ringFrames; }

/** Whether the deck can give a frame now; a bent one needs its kernel's right side too. */
inline bool engine_mix_deck_has(const EngineMixer& m, const EngineMixDeck& d) {
    if (!engine_warp_bends(m, d)) return d.count > 0;
    return d.count > ENGINE_MIX_BEND_HALF_TAPS || (d.count > 0 && d.ended && d.ringFrames == 0);
}

inline void engine_mix_deck_advance(const EngineMixer&, EngineMixDeck& d, int64_t frames) {
    const int n = static_cast<int>(std::min<int64_t>(frames, d.count));
    d.start += n;
    d.count -= n;
    d.taken += n;
    if (d.count == 0 && !d.warp.active) d.start = 0;
}

/** Read the deck's frame for stream index m.produced, mapped to the output width. */
inline void engine_mix_deck_read(EngineMixer& m, EngineMixDeck& d, float* out, float gain) {
    if (!engine_warp_bends(m, d)) {
        engine_map_frame(d, d.buf + static_cast<size_t>(d.start) * d.channels, out, m.width, gain);
        engine_mix_deck_advance(m, d, 1);
        return;
    }
    // `taken` frames are behind the read position; the kernel reaches to both sides of it.
    const double x = static_cast<double>(m.produced - d.warp.at);
    const double at = engine_warp_position(d.warp, x);
    const double frac = std::max(0.0, std::min(1.0, at - static_cast<double>(d.taken)));
    const double fc = dsp_sinc_cutoff(std::max(1.0, d.warp.rate));
    const int half = std::min(ENGINE_MIX_BEND_HALF_TAPS, dsp_sinc_half_taps(fc));
    dsp_sinc_weights(frac, fc, half, m.weights);
    float acc[ENGINE_MIX_MAX_CHANNELS] = {};
    for (int j = 0; j < 2 * half; ++j) {
        const int i = d.start - half + 1 + j;
        if (i < 0 || i >= d.start + d.count) continue; // before the first frame, after the last
        const float* f = d.buf + static_cast<size_t>(i) * d.channels;
        const float wj = m.weights[j];
        for (int c = 0; c < d.channels; ++c) acc[c] += wj * f[c];
    }
    engine_map_frame(d, acc, out, m.width, gain);
    engine_mix_deck_advance(m, d, static_cast<int64_t>(std::floor(engine_warp_position(d.warp, x + 1.0))) - d.taken);
}

/** Switch stage 1 to the queued deck at the current stream index: `event` 0 = gapless. */
inline void engine_mix_enter_next(EngineMixer& m, int event, int64_t fadeLen) {
    const int from = m.cur;
    m.cur = m.next;
    m.next = -1;
    m.beat.active = false;
    if (event != 0) {
        m.fadeOut = from;
        m.fading = true;
        m.fadePos = 0;
        m.fadeLen = fadeLen;
        engine_mix_push_pending(m, event, m.cur, static_cast<int>(fadeLen), m.produced);
    } else {
        engine_mix_push_pending(m, ENGINE_EV_BOUNDARY, m.cur, 0, m.produced);
        engine_mix_push_pending(m, ENGINE_EV_RELEASED, from, 0, m.produced);
    }
}

/** Beat sync: bring the queued deck in when the current one is on the planned frame. */
inline void engine_mix_try_beats(EngineMixer& m) {
    EngineMixBeatPlan& plan = m.beat;
    EngineMixDeck& a = m.decks[m.cur];
    EngineMixDeck& b = m.decks[m.next];
    const double here = a.origin + (a.warp.active ? engine_warp_position(a.warp, static_cast<double>(m.produced - a.warp.at))
                                                  : static_cast<double>(a.taken));
    if (here < plan.startAt) return;
    const double late = here - plan.startAt;
    // The first frame at or after the entry, with the incoming deck as far in as that is late.
    const bool ready = late < 1.0 && b.primed && b.taken == 0 && b.count > ENGINE_MIX_BEND_HALF_TAPS;
    if (!ready) {
        plan.startAt += plan.barFrames * std::max(1.0, std::ceil(late / plan.barFrames));
        if (plan.startAt > plan.lastStartAt) plan.active = false; // the equal-power fade is left
        return;
    }
    int64_t hold = plan.fadeFrames;
    if (a.ended) hold = std::max<int64_t>(1, std::min(hold, engine_mix_deck_remaining(a)));
    const EngineMixBeatPlan used = plan;
    engine_warp_begin(b, m.produced, late * used.rate, used, hold);
    // `first` may be past the first frame when the rate is above 1.
    engine_mix_deck_advance(m, b, static_cast<int64_t>(std::floor(b.warp.first)));
    engine_mix_enter_next(m, ENGINE_EV_BEAT_FADE, hold);
}

/**
 * Append one frame of the mixed stream to the history. False when a deck that
 * should give a frame has none yet (the caller stalls).
 */
inline bool engine_mix_produce(EngineMixer& m) {
    float* dst = m.history + static_cast<size_t>(m.produced & (ENGINE_MIX_HISTORY_FRAMES - 1)) * m.width;
    const int w = m.width;
    if (m.cur < 0 || m.eos) {
        for (int c = 0; c < w; ++c) dst[c] = 0.0f;
        ++m.produced;
        return true;
    }

    if (!m.fading && m.next >= 0 && m.beat.active) engine_mix_try_beats(m);

    // Crossfade starts once the current deck's tail fits the fade.
    if (!m.fading && m.next >= 0 && m.nextFade > 0 && !m.beat.active) {
        EngineMixDeck& a = m.decks[m.cur];
        EngineMixDeck& b = m.decks[m.next];
        if (a.ended && b.primed && engine_mix_deck_has(m, b) && engine_mix_deck_remaining(a) <= m.nextFade) {
            const int64_t len = engine_mix_deck_remaining(a);
            engine_mix_enter_next(m, len > 0 ? ENGINE_EV_CROSSFADE : 0, len);
        }
    }

    if (m.fading) {
        EngineMixDeck* a = m.fadeOut >= 0 ? &m.decks[m.fadeOut] : nullptr;
        EngineMixDeck& b = m.decks[m.cur];
        const bool aHas = a != nullptr && engine_mix_deck_has(m, *a);
        const bool bHas = engine_mix_deck_has(m, b);
        if ((a != nullptr && !aHas && !engine_mix_deck_drained(*a)) || (!bHas && !engine_mix_deck_drained(b))) return false;
        const double x = static_cast<double>(m.fadePos) / static_cast<double>(std::max<int64_t>(1, m.fadeLen));
        const float ga = static_cast<float>(std::cos(0.5 * M_PI * x));
        const float gb = static_cast<float>(std::sin(0.5 * M_PI * x));
        float fa[ENGINE_MIX_MAX_CHANNELS] = {};
        float fb[ENGINE_MIX_MAX_CHANNELS] = {};
        if (aHas) engine_mix_deck_read(m, *a, fa, ga);
        if (bHas) engine_mix_deck_read(m, b, fb, gb);
        for (int c = 0; c < w; ++c) dst[c] = fa[c] + fb[c];
        ++m.produced;
        const bool done = ++m.fadePos >= m.fadeLen;
        if (a != nullptr && (done || engine_mix_deck_drained(*a))) {
            engine_mix_push_pending(m, ENGINE_EV_RELEASED, m.fadeOut, 0, m.produced);
            m.fadeOut = -1;
        }
        // The outgoing deck may end before the fade does (its length was not known): the
        // incoming one still comes up along its curve.
        if (done) m.fading = false;
        return true;
    }

    EngineMixDeck* d = &m.decks[m.cur];
    if (!engine_mix_deck_has(m, *d)) {
        if (!engine_mix_deck_drained(*d)) return false;
        if (m.next >= 0) {
            EngineMixDeck& b = m.decks[m.next];
            if (!engine_mix_deck_has(m, b)) {
                if (!engine_mix_deck_drained(b)) return false;
                // An empty successor: skip straight past it.
            }
            engine_mix_enter_next(m, 0, 0);
            d = &m.decks[m.cur];
            if (!engine_mix_deck_has(m, *d)) {
                if (!engine_mix_deck_drained(*d)) return false;
                m.eos = true;
                m.eosAt = m.produced;
                for (int c = 0; c < w; ++c) dst[c] = 0.0f;
                ++m.produced;
                return true;
            }
        } else {
            m.eos = true;
            m.eosAt = m.produced;
            for (int c = 0; c < w; ++c) dst[c] = 0.0f;
            ++m.produced;
            return true;
        }
    }
    engine_mix_deck_read(m, *d, dst, 1.0f);
    ++m.produced;
    return true;
}

// --- stage 2: varispeed read of the mixed stream ---------------------------

inline void engine_mix_fire_pending(EngineMixer& m, int offset) {
    int keep = 0;
    for (int i = 0; i < m.pendingCount; ++i) {
        const EngineMixPending p = m.pending[i];
        if (p.at > m.playInt) {
            m.pending[keep++] = p;
            continue;
        }
        if (p.type == ENGINE_EV_BOUNDARY || p.type == ENGINE_EV_CROSSFADE || p.type == ENGINE_EV_BEAT_FADE) {
            m.playDeck = p.deck;
            m.playOriginAt = p.at;
            m.playOrigin = m.decks[p.deck].origin;
        }
        engine_mix_emit(m, p.type, p.deck, offset, p.aux);
    }
    m.pendingCount = keep;
}

/** Whether stage 1 can give the current deck's first frame (start gate). */
inline bool engine_mix_ready(EngineMixer& m) {
    if (m.cur < 0) return false;
    EngineMixDeck& d = m.decks[m.cur];
    engine_mix_update_prime(m, d);
    return d.primed;
}

/**
 * Render `frames` (≤ ENGINE_MIX_MAX_RENDER) output frames, W-interleaved, into
 * m.out. Events append to m.events until the caller clears them
 * (engine_mix_clear_events), so none is lost between reads.
 */
inline void engine_mix_render(EngineMixer& m, int frames) {
    frames = std::max(0, std::min(ENGINE_MIX_MAX_RENDER, frames));
    const int w = m.width;
    float* out = m.out;
    std::memset(out, 0, sizeof(float) * static_cast<size_t>(frames) * w);
    if (m.cur < 0) return;
    if (!m.started) {
        if (!engine_mix_ready(m)) return;
        m.started = true;
        engine_mix_emit(m, ENGINE_EV_STARTED, m.cur, 0, 0);
    }

    const bool unity = m.rate == 1.0;
    if (unity && m.playFrac != 0.0) {
        // Back at 1×: land on the nearest whole frame so the bypass is exact again.
        if (m.playFrac >= 0.5) ++m.playInt;
        m.playFrac = 0.0;
    }
    const double fc = dsp_sinc_cutoff(m.rate);
    const int half = unity ? 0 : dsp_sinc_half_taps(fc);
    const int64_t mask = ENGINE_MIX_HISTORY_FRAMES - 1;

    for (int k = 0; k < frames; ++k) {
        if (!(m.eos && m.playInt >= m.eosAt)) {
            const int64_t need = m.playInt + half;
            bool starved = false;
            while (m.produced <= need) {
                if (!engine_mix_produce(m)) {
                    starved = true;
                    break;
                }
            }
            if (starved) {
                engine_mix_fire_pending(m, k);
                ++m.underruns;
                m.underrunFrames += frames - k;
                engine_mix_emit(m, ENGINE_EV_UNDERRUN, m.cur, k, frames - k);
                return;
            }
        }
        // Events stamped at or before the frame about to play fire on it.
        engine_mix_fire_pending(m, k);
        if (m.eos && m.playInt >= m.eosAt) {
            if (!m.endedEmitted) {
                m.endedEmitted = true;
                engine_mix_emit(m, ENGINE_EV_ENDED, m.playDeck, k, 0);
            }
            return;
        }
        float* o = out + static_cast<size_t>(k) * w;
        if (unity) {
            const float* f = m.history + static_cast<size_t>(m.playInt & mask) * w;
            for (int c = 0; c < w; ++c) o[c] = f[c];
            ++m.playInt;
        } else {
            dsp_sinc_weights(m.playFrac, fc, half, m.weights);
            const int taps = 2 * half;
            float acc[ENGINE_MIX_MAX_CHANNELS] = {};
            const int64_t first = m.playInt - half + 1;
            for (int j = 0; j < taps; ++j) {
                const float wj = m.weights[j];
                const int64_t idx = first + j;
                if (idx < 0 || wj == 0.0f) continue; // before the stream: silence
                const float* f = m.history + static_cast<size_t>(idx & mask) * w;
                for (int c = 0; c < w; ++c) acc[c] += wj * f[c];
            }
            for (int c = 0; c < w; ++c) o[c] = acc[c];
            const double next = m.playFrac + m.rate;
            const double whole = std::floor(next);
            m.playInt += static_cast<int64_t>(whole);
            m.playFrac = next - whole;
        }
    }
    engine_mix_fire_pending(m, frames);
}

inline void engine_mix_clear_events(EngineMixer& m) { m.eventCount = 0; }

/** Deck-local position of the playhead, frames at the context rate. */
inline double engine_mix_position(const EngineMixer& m) {
    const double x = static_cast<double>(m.playInt - m.playOriginAt) + m.playFrac;
    if (!engine_mix_valid_deck(m.playDeck)) return m.playOrigin + x;
    return m.playOrigin + engine_warp_position(m.decks[m.playDeck].warp, x);
}
