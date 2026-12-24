#pragma once
// Convolution, a module of the rack (dsp_graph.h): room correction and impulse
// responses, by uniformly partitioned overlap-save (UPOLS) in the frequency domain.
//
//   block B = DSP_CONV_BLOCK frames, FFT of 2B. The IR is cut into P partitions of B
//   taps; H_k = FFT(h[kB .. kB+B), zero-padded to 2B). Each input block j gives
//   X_j = FFT(x[(j-1)B .. (j+1)B)), kept in a frequency-domain delay line (FDL) of P
//   spectra, and y[jB .. (j+1)B) = the last B samples of IFFT(sum_k X_(j-k) H_k).
//
// Output lags the input by B frames (DSP_CONV_BLOCK: 2.7 ms at 48 kHz), whatever the
// render quantum; the latency is reported with the limiter's and the stretch's.
//
// FFT: Signalsmith Linear's RealFFT<float> (signalsmith-linear/fft.h, MIT, already
// pinned for the stretcher by scripts/dsp-third-party.sh), in split-complex form: B
// packed bins, bin 0 carrying DC (real) and Nyquist (imaginary). resize() is the only
// call that allocates; fft() / ifft() use its preallocated work buffers. (dsp_fft.h is
// not used here: it is not real-time safe.) docs/AUDIO_BACKENDS.md records the
// comparison with PFFFT that kept the dependency count at zero.
//
// Capacity and memory: DSP_CONV_MAX_CHANNEL_TAPS channel-taps for the processor's
// channel count (stereo: 65536 taps, 1.37 s at 48 kHz / 0.68 s at 96 kHz). One
// allocation at configure (dsp_conv_configure, from the worklet constructor), never
// on the audio callback:
//   2 IR slots     2 x 8 bytes per channel-tap   (the active IR, and the next or the
//                                                 fading-out one)
//   FDL            8 bytes per channel-tap
//   staging        4 bytes per channel-tap       (time-domain IR as it arrives)
//   = 28 bytes per channel-tap: 3.5 MiB at the cap, plus the FFT's tables and the
//   per-channel block buffers (DSP_CONV_HEAP_BUDGET, 3.53 MiB).
//
// IR loading never spikes a quantum: the main thread writes the time-domain IR into
// the staging area (dsp_conv_stage + dsp_conv_commit), and the audio thread transforms
// DSP_CONV_PREP_PER_BLOCK partitions per block into a free slot. When it is complete
// the module crossfades from the old IR to the new one over DSP_CONV_FADE_BLOCKS
// blocks (both convolutions run meanwhile; they share the FDL). A new IR that arrives
// while one is being prepared restarts the preparation; one that arrives during a
// fade waits for the fade to end.
//
// An IR has 1 channel (applied to every channel) or one per channel (channel c uses IR
// channel c mod irChannels). The 1/(2B) inverse-FFT scale is folded into H.

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <vector>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

#include "signalsmith-linear/fft.h"

#include "dsp_common.h"

constexpr int DSP_CONV_BLOCK = 128;
constexpr int DSP_CONV_FFT = 2 * DSP_CONV_BLOCK;
/** Packed bins of the 2B real FFT: bin 0 = (DC, Nyquist). */
constexpr int DSP_CONV_BINS = DSP_CONV_BLOCK;
/** One spectrum: re[BINS] then im[BINS]. */
constexpr int DSP_CONV_SPECTRUM = 2 * DSP_CONV_BINS;
/** Largest IR length x processor channels (the memory budget). */
constexpr int DSP_CONV_MAX_CHANNEL_TAPS = 131072;
/** IR partitions transformed per block while an IR loads (16 x 2B FFTs: a few microseconds). */
constexpr int DSP_CONV_PREP_PER_BLOCK = 16;
/** IR swap crossfade, in blocks (1024 frames). */
constexpr int DSP_CONV_FADE_BLOCKS = 8;
/** Bytes dsp_conv_configure takes at the cap, the FFT's own tables included (measured by the rack golden). */
constexpr size_t DSP_CONV_HEAP_BUDGET = (size_t)3616 * 1024;

static_assert(DSP_CONV_BINS % 4 == 0, "the complex multiply-add runs 4 bins at a time");
static_assert(DSP_CONV_MAX_CHANNEL_TAPS % (DSP_CONV_BLOCK * DSP_MAX_CHANNELS) == 0, "whole partitions per channel");

struct DspConvSlot {
    float* spec = nullptr; // [irChannel][partition][DSP_CONV_SPECTRUM], stride maxPartitions
    int irChannels = 0;
    int partitions = 0;
};

using DspConvFft = signalsmith::linear::RealFFT<float>;

struct DspConvolver {
    std::vector<float> heap;
    // Created by dsp_conv_configure: even an empty RealFFT allocates, and every
    // instance of the module (analysis, engine) would carry that from static init.
    std::unique_ptr<DspConvFft> fft;
    int channels = 0;
    int sampleRate = 0;
    int maxPartitions = 0; // per channel: DSP_CONV_MAX_CHANNEL_TAPS / channels / B

    DspConvSlot slots[2];
    int active = -1;  // slot heard now, -1 before the first IR
    int fading = -1;  // slot fading out after a swap
    int fadeBlock = 0;

    float* fdl = nullptr; // [channel][maxPartitions][SPECTRUM], a ring
    int fdlHead = 0;      // ring index of the newest spectrum

    float* staging = nullptr; // planar time-domain IR, irChannels x frames
    int stagingChannels = 0;
    int stagingFrames = 0;
    uint32_t stagingVersion = 0; // bumped by dsp_conv_commit
    uint32_t activeVersion = 0;  // staging version the active slot holds

    int prepSlot = -1;
    uint32_t prepVersion = 0;
    int prepIndex = 0;   // next (irChannel, partition) to transform
    int idleFrames = 0;  // frames counted toward the next preparation step while bypassed

    float* inBlock = nullptr;   // [channel][B] input being collected
    float* prevBlock = nullptr; // [channel][B] the block before it
    float* outBlock = nullptr;  // [channel][B] output being played (one block late)
    int fill = 0;

    DspRamp gain;

    alignas(16) float time[DSP_CONV_FFT] = {};
    alignas(16) float accR[DSP_CONV_BINS] = {};
    alignas(16) float accI[DSP_CONV_BINS] = {};
    alignas(16) float out[DSP_CONV_FFT] = {};
    alignas(16) float outOld[DSP_CONV_FFT] = {};
};

/** Taps per channel the convolver holds for `channels` processor channels. */
constexpr int dsp_conv_max_frames(int channels) {
    channels = std::max(1, std::min(channels, DSP_MAX_CHANNELS));
    return (DSP_CONV_MAX_CHANNEL_TAPS / channels / DSP_CONV_BLOCK) * DSP_CONV_BLOCK;
}

/** Floats dsp_conv_configure allocates for `channels`, in one block. */
constexpr size_t dsp_conv_heap_floats(int channels) {
    const size_t maxPartitions = (size_t)dsp_conv_max_frames(channels) / DSP_CONV_BLOCK;
    const size_t slotFloats = (size_t)channels * maxPartitions * DSP_CONV_SPECTRUM;
    return 3 * slotFloats                                    // 2 slots + FDL
           + (size_t)channels * maxPartitions * DSP_CONV_BLOCK // staging
           + 3 * (size_t)channels * DSP_CONV_BLOCK;          // in / prev / out blocks
}

/** The FFT's tables, on top of that block (the rack golden measures under 7 KiB). */
constexpr size_t DSP_CONV_FFT_HEAP_BYTES = 8 * 1024;

/** The most dsp_conv_configure allocates, over every channel count. */
constexpr size_t dsp_conv_peak_heap_bytes() {
    size_t peak = 0;
    for (int channels = 1; channels <= DSP_MAX_CHANNELS; ++channels) {
        const size_t bytes = dsp_conv_heap_floats(channels) * sizeof(float);
        if (bytes > peak) peak = bytes;
    }
    return peak + DSP_CONV_FFT_HEAP_BYTES;
}
static_assert(dsp_conv_peak_heap_bytes() <= DSP_CONV_HEAP_BUDGET,
              "DSP_CONV_MAX_CHANNEL_TAPS needs more heap than DSP_CONV_HEAP_BUDGET");

inline void dsp_conv_clear_history(DspConvolver& c) {
    if (c.channels <= 0) return;
    std::memset(c.fdl, 0, sizeof(float) * (size_t)c.channels * c.maxPartitions * DSP_CONV_SPECTRUM);
    std::memset(c.inBlock, 0, sizeof(float) * (size_t)c.channels * DSP_CONV_BLOCK);
    std::memset(c.prevBlock, 0, sizeof(float) * (size_t)c.channels * DSP_CONV_BLOCK);
    std::memset(c.outBlock, 0, sizeof(float) * (size_t)c.channels * DSP_CONV_BLOCK);
    c.fdlHead = 0;
    c.fill = 0;
}

/**
 * Size the convolver for the processor's channel count. The only call that allocates
 * (one block of 28 bytes per channel-tap plus the FFT tables). The IR and its slots
 * are dropped; returns the taps per channel it holds.
 */
inline int dsp_conv_configure(DspConvolver& c, int channels, int sampleRate) {
    channels = std::max(1, std::min(channels, DSP_MAX_CHANNELS));
    const int maxPartitions = dsp_conv_max_frames(channels) / DSP_CONV_BLOCK;
    const size_t slotFloats = (size_t)channels * maxPartitions * DSP_CONV_SPECTRUM;
    const size_t floats = dsp_conv_heap_floats(channels);
    if (c.channels != channels || c.heap.size() != floats) c.heap.assign(floats, 0.0f);
    if (!c.fft) c.fft.reset(new DspConvFft(DSP_CONV_FFT));
    float* p = c.heap.data();
    c.slots[0].spec = p;
    c.slots[1].spec = p + slotFloats;
    c.fdl = p + 2 * slotFloats;
    c.staging = p + 3 * slotFloats;
    c.inBlock = c.staging + (size_t)channels * maxPartitions * DSP_CONV_BLOCK;
    c.prevBlock = c.inBlock + (size_t)channels * DSP_CONV_BLOCK;
    c.outBlock = c.prevBlock + (size_t)channels * DSP_CONV_BLOCK;
    c.channels = channels;
    c.sampleRate = sampleRate;
    c.maxPartitions = maxPartitions;
    c.slots[0].irChannels = c.slots[0].partitions = 0;
    c.slots[1].irChannels = c.slots[1].partitions = 0;
    c.active = c.fading = c.prepSlot = -1;
    c.stagingChannels = c.stagingFrames = 0;
    c.activeVersion = c.stagingVersion;
    c.prepIndex = 0;
    c.idleFrames = 0;
    dsp_ramp_snap(c.gain, 1.0);
    dsp_conv_clear_history(c);
    return dsp_conv_max_frames(channels);
}

/**
 * Where to write the next IR: planar, `irChannels` x `frames` floats. Null when the
 * convolver is not configured or the IR does not fit (irChannels must be 1 or at most
 * the processor's channels, frames at most dsp_conv_max_frames). Call dsp_conv_commit
 * after writing; nothing changes until then.
 */
inline float* dsp_conv_stage(DspConvolver& c, int irChannels, int frames) {
    if (c.channels <= 0 || irChannels < 1 || irChannels > c.channels) return nullptr;
    if (frames < 1 || frames > c.maxPartitions * DSP_CONV_BLOCK) return nullptr;
    c.stagingChannels = irChannels;
    c.stagingFrames = frames;
    return c.staging;
}

inline void dsp_conv_commit(DspConvolver& c) {
    if (c.stagingFrames > 0) ++c.stagingVersion;
}

/** An IR is being prepared or waits for a free slot. */
inline bool dsp_conv_pending(const DspConvolver& c) {
    return c.stagingFrames > 0 && c.stagingVersion != c.activeVersion;
}

inline bool dsp_conv_has_ir(const DspConvolver& c) {
    return c.active >= 0;
}

/** acc += X * H over the packed bins (bin 0 is fixed up by the caller). */
inline void dsp_conv_cmac(float* __restrict ar, float* __restrict ai, const float* __restrict xr,
                          const float* __restrict xi, const float* __restrict hr, const float* __restrict hi) {
#if defined(__wasm_simd128__)
    for (int i = 0; i < DSP_CONV_BINS; i += 4) {
        const v128_t vxr = wasm_v128_load(xr + i);
        const v128_t vxi = wasm_v128_load(xi + i);
        const v128_t vhr = wasm_v128_load(hr + i);
        const v128_t vhi = wasm_v128_load(hi + i);
        const v128_t re = wasm_f32x4_sub(wasm_f32x4_mul(vxr, vhr), wasm_f32x4_mul(vxi, vhi));
        const v128_t im = wasm_f32x4_add(wasm_f32x4_mul(vxr, vhi), wasm_f32x4_mul(vxi, vhr));
        wasm_v128_store(ar + i, wasm_f32x4_add(wasm_v128_load(ar + i), re));
        wasm_v128_store(ai + i, wasm_f32x4_add(wasm_v128_load(ai + i), im));
    }
#else
    for (int i = 0; i < DSP_CONV_BINS; ++i) {
        ar[i] += xr[i] * hr[i] - xi[i] * hi[i];
        ai[i] += xr[i] * hi[i] + xi[i] * hr[i];
    }
#endif
}

/** The current block of channel `ch` through `slot`: the full 2B inverse transform lands in `dst`. */
inline void dsp_conv_convolve(DspConvolver& c, const DspConvSlot& slot, int ch, float* dst) {
    const int irc = ch % slot.irChannels;
    std::memset(c.accR, 0, sizeof c.accR);
    std::memset(c.accI, 0, sizeof c.accI);
    float dc = 0.0f, nyquist = 0.0f;
    const float* fdl = c.fdl + (size_t)ch * c.maxPartitions * DSP_CONV_SPECTRUM;
    const float* ir = slot.spec + (size_t)irc * c.maxPartitions * DSP_CONV_SPECTRUM;
    int idx = c.fdlHead;
    for (int k = 0; k < slot.partitions; ++k) {
        const float* X = fdl + (size_t)idx * DSP_CONV_SPECTRUM;
        const float* H = ir + (size_t)k * DSP_CONV_SPECTRUM;
        dc += X[0] * H[0];
        nyquist += X[DSP_CONV_BINS] * H[DSP_CONV_BINS];
        dsp_conv_cmac(c.accR, c.accI, X, X + DSP_CONV_BINS, H, H + DSP_CONV_BINS);
        idx = idx == 0 ? c.maxPartitions - 1 : idx - 1;
    }
    c.accR[0] = dc;
    c.accI[0] = nyquist;
    c.fft->ifft(c.accR, c.accI, dst);
}

/**
 * Transform up to `budget` IR partitions into a free slot. `running` = the module is
 * heard: a finished IR then crossfades from the old one; bypassed it swaps at once.
 */
inline void dsp_conv_prepare(DspConvolver& c, int budget, bool running) {
    if (!dsp_conv_pending(c)) return;
    if (c.prepSlot < 0 || c.prepVersion != c.stagingVersion) {
        int slot = c.prepSlot;
        if (slot < 0) {
            for (int s = 0; s < 2; ++s) {
                if (s != c.active && s != c.fading) {
                    slot = s;
                    break;
                }
            }
        }
        if (slot < 0) return; // both slots busy: wait for the fade to finish
        c.prepSlot = slot;
        c.prepVersion = c.stagingVersion;
        c.prepIndex = 0;
        c.slots[slot].irChannels = c.stagingChannels;
        c.slots[slot].partitions = (c.stagingFrames + DSP_CONV_BLOCK - 1) / DSP_CONV_BLOCK;
    }
    DspConvSlot& slot = c.slots[c.prepSlot];
    const int total = slot.irChannels * slot.partitions;
    const float scale = 1.0f / DSP_CONV_FFT;
    for (int n = 0; n < budget && c.prepIndex < total; ++n, ++c.prepIndex) {
        const int irc = c.prepIndex / slot.partitions;
        const int k = c.prepIndex % slot.partitions;
        const float* src = c.staging + (size_t)irc * c.stagingFrames + (size_t)k * DSP_CONV_BLOCK;
        const int count = std::min(DSP_CONV_BLOCK, c.stagingFrames - k * DSP_CONV_BLOCK);
        for (int i = 0; i < count; ++i) c.time[i] = src[i] * scale;
        std::fill(c.time + count, c.time + DSP_CONV_FFT, 0.0f);
        float* H = slot.spec + ((size_t)irc * c.maxPartitions + k) * DSP_CONV_SPECTRUM;
        c.fft->fft(c.time, H, H + DSP_CONV_BINS);
    }
    if (c.prepIndex < total) return;
    if (running && c.active >= 0) {
        c.fading = c.active;
        c.fadeBlock = 0;
    } else {
        c.fading = -1;
    }
    c.active = c.prepSlot;
    c.activeVersion = c.prepVersion;
    c.prepSlot = -1;
}

/** One block: transform the input, convolve every channel, crossfade a swap. */
inline void dsp_conv_block(DspConvolver& c) {
    const int B = DSP_CONV_BLOCK;
    c.fdlHead = c.fdlHead + 1 == c.maxPartitions ? 0 : c.fdlHead + 1;
    for (int ch = 0; ch < c.channels; ++ch) {
        float* in = c.inBlock + (size_t)ch * B;
        float* prev = c.prevBlock + (size_t)ch * B;
        std::memcpy(c.time, prev, sizeof(float) * B);
        std::memcpy(c.time + B, in, sizeof(float) * B);
        std::memcpy(prev, in, sizeof(float) * B);
        float* X = c.fdl + ((size_t)ch * c.maxPartitions + c.fdlHead) * DSP_CONV_SPECTRUM;
        c.fft->fft(c.time, X, X + DSP_CONV_BINS);
    }
    for (int ch = 0; ch < c.channels; ++ch) {
        float* dst = c.outBlock + (size_t)ch * B;
        if (c.active < 0) {
            std::memset(dst, 0, sizeof(float) * B);
            continue;
        }
        dsp_conv_convolve(c, c.slots[c.active], ch, c.out);
        if (c.fading >= 0) {
            dsp_conv_convolve(c, c.slots[c.fading], ch, c.outOld);
            const double span = (double)DSP_CONV_FADE_BLOCKS * B;
            for (int i = 0; i < B; ++i) {
                const double t = (double)(c.fadeBlock * B + i + 1) / span;
                const double o = c.outOld[B + i];
                dst[i] = (float)(o + ((double)c.out[B + i] - o) * t);
            }
        } else {
            std::memcpy(dst, c.out + B, sizeof(float) * B);
        }
    }
    if (c.fading >= 0 && ++c.fadeBlock >= DSP_CONV_FADE_BLOCKS) c.fading = -1;
    dsp_conv_prepare(c, DSP_CONV_PREP_PER_BLOCK, true);
}

/** Wet gain (dB), ramped. */
inline void dsp_conv_set_gain(DspConvolver& c, double gainDb, bool ramp) {
    const double g = std::isfinite(gainDb) && gainDb != 0.0 ? std::pow(10.0, std::max(-48.0, std::min(24.0, gainDb)) / 20.0)
                                                            : 1.0;
    if (ramp) dsp_ramp_set(c.gain, g);
    else dsp_ramp_snap(c.gain, g);
}

/** Forget the input history (seek, new stream, module restart) and finish a swap at once. */
inline void dsp_conv_reset(DspConvolver& c) {
    dsp_conv_clear_history(c);
    c.fading = -1;
    dsp_ramp_snap(c.gain, c.gain.target);
}

/** In place over `frames` whole interleaved frames of the configured channel count; output is B frames late. */
inline void dsp_conv_process(DspConvolver& c, float* samples, int frames) {
    const int C = c.channels;
    const int B = DSP_CONV_BLOCK;
    for (int f = 0; f < frames;) {
        const int n = std::min(frames - f, B - c.fill);
        for (int ch = 0; ch < C; ++ch) {
            float* in = c.inBlock + (size_t)ch * B + c.fill;
            const float* out = c.outBlock + (size_t)ch * B + c.fill;
            float* s = samples + (size_t)f * C + ch;
            for (int i = 0; i < n; ++i, s += C) {
                in[i] = *s;
                *s = out[i];
            }
        }
        f += n;
        c.fill += n;
        if (c.fill == B) {
            dsp_conv_block(c);
            c.fill = 0;
        }
    }
    dsp_ramp_apply(c.gain, samples, frames * C, C, 0);
}

/** While the module is bypassed: keep preparing a pending IR at the running pace. */
inline void dsp_conv_idle(DspConvolver& c, int frames) {
    if (!dsp_conv_pending(c)) {
        c.idleFrames = 0;
        return;
    }
    c.idleFrames += frames;
    while (c.idleFrames >= DSP_CONV_BLOCK) {
        c.idleFrames -= DSP_CONV_BLOCK;
        dsp_conv_prepare(c, DSP_CONV_PREP_PER_BLOCK, false);
    }
}
