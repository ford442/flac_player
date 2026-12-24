# WASM toolchain and compile commands

Every `public/*.wasm` is committed and rebuilt only by `npm run build:wasm` (=
`build:wasm:dsp`) / `npm run build:projectm`. Those scripts compile with one pinned Emscripten
release, so an unchanged source tree rebuilds byte-identically and CI's
`wasm-build` job can diff the bytes.

## Pinned Emscripten

`scripts/emsdk-version`: **6.0.11**

```
emcc (Emscripten gcc/clang-like replacement + linker emulating GNU ld) 6.0.11 (a0014542110d6078c3a1a7941fa1ddb3a2281f16)
clang version 24.0.0git (https:/github.com/llvm/llvm-project f718ebe873411a562ef6e5c27da36d75b7aaec98)
Target: wasm32-unknown-emscripten
Thread model: posix
```

6.0.11 is the release that produced the committed `dsp-chain.wasm` (#249; the
old playback engine's artifacts were built with it too until #294 removed them).
Rebuilding with it reproduces the committed files byte for byte; 6.0.9 does not (`dsp-chain.wasm` differs at byte 112). Before the
pin, CI ran `emsdk install latest`, so a comment-only C++ change could fail the
artifact diff because LLVM moved.

### Install

```bash
git clone https://github.com/emscripten-core/emsdk.git   # in the repo root; ./emsdk is gitignored
cd emsdk && ./emsdk install 6.0.11 && ./emsdk activate 6.0.11
```

`scripts/emsdk-env.sh` (sourced by every build script) looks in `$EMSDK`,
`$PROJECT_ROOT/emsdk`, `./emsdk`, `../emsdk`, `../../emsdk` and uses the first
whose release is the pin, so a stale global `$EMSDK` does not shadow `./emsdk`.
It refuses to build when:

- no candidate (or `emcc` on `PATH`) is the pinned release, or
- `EMSDK_VERSION` is set to anything but the pin (CI exports it from the pin file).

`WASM_ALLOW_EMSDK_MISMATCH=1` builds with whatever `emcc` it finds, for throwaway
experiments only. Do not commit artifacts built that way.

### Bumping the pin

1. Edit `scripts/emsdk-version`; install and activate the new release.
2. Rebuild both graphs: `npm run build:wasm:dsp && npm run build:projectm`.
3. Commit all rebuilt `public/` artifacts and `*.sha256` files, and update the
   `emcc -v` block above and in `.github/workflows/ci.yml`.

Every source hash includes `scripts/emsdk-version`, so `npm run verify:wasm`
fails until step 3 is done. Never bump the pin in the same PR as `-flto`.

## Compile commands

Every flag lives in **`scripts/wasm-flags.sh`** as a named profile; each build script
sources it after `emsdk-env.sh` and calls `wasm_profile <name>`, which prints one
line (`emsdk 6.0.11 profile standalone-dsp: ...`), so both builds log the same
emsdk release. Export lists, sources and output names stay in the build scripts,
next to the C ABI they mirror (`dsp_wasm_entry.cpp`, `projectm_host.cpp`). Every source hash covers `wasm-flags.sh`: changing a flag
means rebuilding the graphs and committing their artifacts and `*.sha256`.

| Profile | Script | Output | Codegen | Heap |
|---|---|---|---|---|
| `standalone-dsp` (speaker DSP, pitch hold, DSP rack, engine mixer, sinc converter, FFT, loudness, tempo and key) | `scripts/build-dsp-wasm.sh`, `scripts/test-dsp-golden.sh` | `public/dsp-chain.*` | `-O3 -DNDEBUG -msimd128 -std=c++17 -fno-exceptions -fno-rtti -fno-threadsafe-statics` | 10 MiB fixed (`STANDALONE_WASM`, no growth; budget next to the constant), 64 KiB stack |
| `projectm` (video host) | `scripts/build-projectm-wasm.sh` | `public/projectm/projectm-host.*` | `-O2` | 16 MiB initial (default), growth, **256 MiB max** |

`npm run test:dsp-golden` compiles `tests/native/*_golden.cpp` with the
`standalone-dsp` codegen flags (`WASM_CODEGEN_FLAGS`), so the golden checks the
code `dsp-chain.wasm` ships with, not a separate `-O2` build. `src/engine/*.h`
(`dsp_chain.h` included) is compiled only by `standalone-dsp`: one module, one
instance per role (speaker chain in the `dsp-chain` worklet, the two-deck mixer in
the `engine-processor` worklet, the sinc converters in the engine worker, analysis
on the main thread). Do not add another build.

**Warnings.** `standalone-dsp` compiles with `-Wall -Wextra -Werror`, like the host
tests; Signalsmith headers come in through `-isystem`, so only first-party code can
fail the build. `projectm` is third-party code and takes no warning flags.

**Third-party DSP headers.** `dsp_stretch.h` (pitch hold, #283) compiles
Signalsmith Stretch 1.4.0 and Signalsmith Linear 0.6.4 — MIT, header-only,
pinned by tarball SHA-256 in `scripts/dsp-third-party.sh`, which
`build-dsp-wasm.sh`, `test-dsp-golden.sh` and `test-native.sh` source (it fetches
once into `.build/dsp-third-party/`). That script is in the dsp-chain source hash,
so a pin bump is a stale artifact until `npm run build:wasm:dsp`. Builds from
another checkout path reproduce the committed `dsp-chain.wasm` byte for byte.
Rubber Band is not an option (GPL).

**dsp-chain memory.** Growth stays off: the worklet keeps views over the module
memory for its life. When a stage needs more heap, raise `INITIAL_MEMORY` in the
`standalone-dsp` profile and update the budget comment beside it
(`dsp_stretch_golden.cpp` measures the stretcher's peak on wasm32). A budget that no
longer fits does not compile: `dsp_stretch.h` and `dsp_convolver.h` `static_assert`
their worst case against their heap budget, and `dsp_wasm_entry.cpp` asserts static
data + stack + both heaps against the profile's memory size. The track analysis worker's instance never
sizes those two; it takes 6.3 MiB of the same heap for tempo and key (`DSP_FEATURES_HEAP_BUDGET`,
`dsp_features.h`), asserted the same way.

Why every growable heap has a `MAXIMUM_MEMORY`: without one, Emscripten lets
growth reach 2 GiB. #212 fixed that for playback; projectM had the same footgun
until #268.

- **Engine (#294).** The playback engine is no longer a WASM module of its own:
  its mixer (`engine_mixer.h`) and converter (`dsp_sinc.h`) are part of
  `dsp-chain.wasm`. PCM lives in JS rings (SharedArrayBuffer or transferred
  chunks), never in WASM memory beyond a render quantum, so there is no
  `-pthread`, no shared WASM memory and no growable heap. The former
  `sdl-audio.*` and `speex-resampler.*` graphs are gone.
- **DSP chain.** `src/engine/*.h`, `-msimd128`. `npm run test:dsp-golden`
  checks scalar vs SIMD bit-identity and runs in `wasm-build` whenever the
  headers or `tests/native/` change. Their host-clang tests (limiter, loudness,
  mixer and converter: `engine_mixer_test.cpp`) run with `npm run test:native`
  (`tests/native/CMakeLists.txt`, `-Wall -Wextra -Werror`, compile database in
  `.build/native` for clangd).
- **projectM.** WebGL2 video host (no SDL), `FULL_ES3`, which implies `FULL_ES2`
  and only adds emulation for `glMapBufferRange`,
  `glGetBufferSubData` and client-side u32 indices, none of which libprojectM
  v4.1.6 calls (it draws from VAOs/VBOs). Measured heap with the bundled presets:
  16.4 MiB, flat across PCM input and hard-cut preset changes
  (`tests/browser/projectmHeap.test.ts`, which also checks that growing past
  256 MiB is refused). `-O2`, not `-O3`, until someone measures size and frame
  time. `public/projectm/projectm-source.sha256` covers the host source, the
  build script (which pins `PROJECTM_TAG`) and the emsdk pin.

### Flags measured and left off

- `-flto` on `standalone-dsp` (emsdk 6.0.11, 4-core x86-64, node, best of 9 rounds over
  three runs). All four goldens pass with identical FNV-1a hashes, but `dsp-chain.wasm`
  grows from 172558 to 175622 bytes (+1.8%) and no role gets faster:

  | Role (µs per 128-frame quantum) | without | with `-flto` |
  |---|---|---|
  | chain 48 kHz (EQ + limiter) | 15.1–15.6 | 15.6–16.5 |
  | chain 48 kHz + pitch hold 1.25x | 66.8–68.7 | 68.6–69.4 |
  | chain 96 kHz + full rack | 78.8–80.8 | 79.5–85.3 |
  | engine mixer 1.25x | 117.7–121.5 | 118.9–121.9 |
  | sinc converter 44.1 → 48 kHz | 104.6–108.4 | 104.4–108.0 |

  The module is one translation unit (`dsp_wasm_entry.cpp` includes every header), so
  there is nothing of ours to inline across. Compare builds again with
  `node scripts/bench-dsp-quantum.mjs a.wasm b.wasm` if it gains a second one. LTO
  codegen also changes between LLVM releases. Not tried on projectM.

Untested:

- `--closure 1` with the `MODULARIZE` glue.

## CI

`.github/workflows/ci.yml`:

- `lint-and-build` runs `npm run verify:wasm` (source hashes, including the pin).
- `wasm-build` (pull requests) rebuilds each graph whose inputs changed (a
  change to `scripts/emsdk-env.sh`, `scripts/wasm-flags.sh` or the pin rebuilds
  DSP; projectM rebuilds on its own inputs or a pin bump), runs
  `npm run test:dsp-golden` for DSP changes, and fails if any committed artifact
  differs.
