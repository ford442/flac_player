#pragma once
// Rhythm and key of a track in one streaming pass: dsp_onset.h -> dsp_tempo.h, dsp_key.h.
//
//   dsp_features_configure(channels, rate)   the only allocation, first call only
//   dsp_features_push(pcm, floats)           interleaved PCM, any amount at a time
//   dsp_features_finish()                    -> tempo, key
//
// Offline: the track analysis worker owns one instance next to its loudness meter
// (features_* in src/dsp/dsp_wasm_entry.cpp). The arrays (5 MiB of envelope frames for 50
// minutes, two FFT states) take the heap that the speaker chain's instance spends on the
// time stretcher and the convolver; an instance is only ever one of the two.

#include <cstdint>
#include <cstdlib>
#include <new>

#include "dsp_key.h"
#include "dsp_onset.h"
#include "dsp_tempo.h"

struct DspFeatures {
    DspFront front;
    DspOnset onset;
    DspTempo tempo;
    DspKey key;
    /** One plan each: the onset and key windows alternate, and planning is the slow part. */
    DspFftState shortFft;
    DspFftState longFft;
    float flux[DSP_ONSET_MAX_FRAMES];
    float low[DSP_ONSET_MAX_FRAMES];
    float env[DSP_ONSET_MAX_FRAMES];
    float beat[DSP_ONSET_MAX_FRAMES];
    int32_t back[DSP_ONSET_MAX_FRAMES];
};

/** Heap dsp_features_configure() takes, once. */
constexpr int64_t DSP_FEATURES_HEAP_BUDGET = (int64_t)sizeof(DspFeatures) + 1024;

/** Start a track. Allocates the state when `f` is still null; false when that fails. */
inline bool dsp_features_configure(DspFeatures*& f, int channels, int sampleRate) {
    if (f == nullptr) {
        // malloc: exceptions are off, and null is an answer here. It is never freed.
        void* memory = std::malloc(sizeof(DspFeatures) + alignof(DspFeatures));
        if (memory == nullptr) return false;
        const uintptr_t at = ((uintptr_t)memory + alignof(DspFeatures) - 1) / alignof(DspFeatures) * alignof(DspFeatures);
        f = new (reinterpret_cast<void*>(at)) DspFeatures; // the long arrays stay unwritten
        f->onset.flux = f->flux;
        f->onset.low = f->low;
        f->tempo.env = f->env;
        f->tempo.beat = f->beat;
        f->tempo.back = f->back;
    }
    dsp_front_reset(f->front, channels, sampleRate);
    dsp_onset_reset(f->onset, f->front.rate);
    dsp_key_reset(f->key, f->front.rate);
    f->tempo.found = false;
    f->tempo.beats = 0;
    f->tempo.frames = 0;
    return true;
}

inline void dsp_features_push(DspFeatures& f, const float* pcm, int floats) {
    for (int i = 0; i < floats; ++i) {
        float x;
        if (!dsp_front_push(f.front, pcm[i], x)) continue;
        dsp_onset_push(f.onset, f.shortFft, x);
        dsp_key_push(f.key, f.longFft, x);
    }
}

inline void dsp_features_finish(DspFeatures& f) {
    // The onset windows are centred: silence until the last sample has been in the middle of one.
    for (int i = 0; i < DSP_ONSET_FFT / 2; ++i) dsp_onset_push(f.onset, f.shortFft, 0.0f);
    dsp_tempo_analyze(f.tempo, f.onset, f.shortFft);
    dsp_key_finish(f.key, f.longFft);
}
