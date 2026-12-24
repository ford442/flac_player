#!/usr/bin/env bash
# The one place WASM compile/link profiles live. Source it AFTER emsdk-env.sh:
#
#   PROJECT_ROOT="$PROJECT_ROOT" source "$SCRIPT_DIR/emsdk-env.sh"
#   source "$SCRIPT_DIR/wasm-flags.sh"
#   wasm_profile standalone-dsp
#   em++ src.cpp "${WASM_FLAGS[@]}" -s EXPORTED_FUNCTIONS=... -o out.js
#
# wasm_profile NAME sets, and prints one line naming the emsdk release and profile:
#   WASM_CODEGEN_FLAGS  what changes the emitted code (-O, -std, -msimd128, exceptions/RTTI).
#                       Standalone tools (the DSP golden) take only these.
#   WASM_LINK_FLAGS     heap, stack, ENVIRONMENT, glue shape.
#   WASM_FLAGS          both, for a one-step em++/emcc build.
# Export lists, sources and output names stay in each build script, next to the C ABI
# they mirror (dsp_wasm_entry.cpp, projectm_host.cpp).
#
# Profiles
#   standalone-dsp  public/dsp-chain.*: -O3 -DNDEBUG -msimd128, C++17 without
#                   exceptions/RTTI, -fno-threadsafe-statics, STANDALONE_WASM (empty import
#                   object so the worklets and the engine worker instantiate the raw .wasm),
#                   10 MiB memory, growth off, 64 KiB stack. It is the only build of
#                   src/engine/*.h: the speaker DSP chain, the engine's two-deck mixer and its
#                   sinc converters, each role in its own instance of the one module.
#   projectm        public/projectm/projectm-host.*: -O2 (not on the audio callback; do not
#                   copy -O3 without measuring), WebGL2 only, 256 MiB heap cap, exceptions
#                   on because libprojectM throws on a bad preset. No SDL, no -pthread.
#
# Warnings: standalone-dsp (first-party C++ only) compiles with -Wall -Wextra -Werror, as
# tests/native does on the host; the pinned emcc's log is clean. Third-party headers come in
# through -isystem (dsp-third-party.sh) so their warnings stay theirs. projectm (libprojectM)
# is third-party code and takes none. Warning flags do not change emitted code.
#
# -flto is off: measured on standalone-dsp with emsdk 6.0.11, it made dsp-chain.wasm 1.8%
# larger (175622 vs 172558 bytes) with identical golden hashes and no faster role
# (scripts/bench-dsp-quantum.mjs; EQ + limiter was 3-5% slower, the rest within noise). The
# module is one translation unit, so there is nothing of ours left to inline across. Measure
# again if it gains a second one. Never tried on projectm.
#
# --debug (projectm only): -O0 -g ASSERTIONS SAFE_HEAP.

_wasm_mib() { echo $(( $1 * 1024 * 1024 )); }

wasm_profile() {
  local name="${1:-}" debug=0
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --debug) debug=1 ;;
      *) echo "wasm_profile: unknown option $1" >&2; return 1 ;;
    esac
    shift
  done

  local opt=(-O3 -DNDEBUG -msimd128)
  local debug_opt=(-O0 -g -s ASSERTIONS=1 -s SAFE_HEAP=1)
  local audio_cc=(-std=c++17 -fno-exceptions -fno-rtti)
  local warn=(-Wall -Wextra -Werror)

  case "$name" in
    standalone-dsp)
      [[ "$debug" -eq 0 ]] || { echo "wasm_profile: standalone-dsp has no --debug" >&2; return 1; }
      # Fixed memory and stack, also handed to the compiler: dsp_wasm_entry.cpp checks the
      # budget below against them at compile time.
      local memory stack=65536
      memory="$(_wasm_mib 10)"
      WASM_CODEGEN_FLAGS=("${opt[@]}" "${audio_cc[@]}" "${warn[@]}" -fno-threadsafe-statics
        -DDSP_WASM_MEMORY_BYTES="$memory" -DDSP_WASM_STACK_BYTES="$stack")
      # Memory budget (growth stays off, so this is all the module ever has; the budgets are
      # static_asserted in dsp_wasm_entry.cpp, dsp_stretch.h and dsp_convolver.h):
      #   ~1.31 MiB static data (scratch, FFT tables, the stretch stage's input copy,
      #        ~0.35 MiB for the engine: engine_mixer.h deck windows + history, the two
      #        dsp_sinc.h converters and the sinc table, and ~0.03 MiB for the rack's
      #        parametric EQ, crossfeed and dry buffer; the shipped module's stack top,
      #        i.e. its heap base, is at 1.37 MiB)
      #   0.06 MiB stack
      #   4.50 MiB heap for the pitch-hold stretcher (dsp_stretch.h DSP_STRETCH_HEAP_BUDGET;
      #        the stretch golden measures 3.74 MiB at its largest format, stereo 192 kHz,
      #        and 0.9 MiB at stereo 48 kHz).
      #   3.53 MiB heap for the rack's convolver (dsp_convolver.h DSP_CONV_HEAP_BUDGET:
      #        28 bytes per channel-tap x DSP_CONV_MAX_CHANNEL_TAPS = 131072 at any rate,
      #        plus the FFT tables and block buffers; stereo holds a 65536-tap IR; the rack
      #        golden measures 3.52 MiB at 8 channels). Nothing else allocates.
      #   = 9.4 MiB, rounded up to 10 MiB (tests/dspChainWasm.test.ts sizes both at their
      #   largest formats in one instance of public/dsp-chain.wasm). Only the dsp-chain worklet sizes the stretcher
      #   and the rack (configure_stretch / configure_rack from its constructor; the rack
      #   worker sizes a rack for loudness matching). Analysis and engine instances get the
      #   same memory and never touch those pages. Raise this with the budgets; do not turn
      #   growth on (the worklet's views over memory must never detach).
      WASM_LINK_FLAGS=(
        -s STANDALONE_WASM=1 --no-entry
        -s INITIAL_MEMORY="$memory"
        -s ALLOW_MEMORY_GROWTH=0
        -s STACK_SIZE="$stack"
        -s MODULARIZE=1
        -s ENVIRONMENT="web,worker"
      )
      ;;
    projectm)
      WASM_CODEGEN_FLAGS=(-O2)
      WASM_LINK_FLAGS=(
        -s NO_DISABLE_EXCEPTION_CATCHING
        -s MIN_WEBGL_VERSION=2
        -s MAX_WEBGL_VERSION=2
        -s FULL_ES3=1
        -s ALLOW_MEMORY_GROWTH=1
        -s MAXIMUM_MEMORY="$(_wasm_mib 256)"
        -s MODULARIZE=1
        -s ENVIRONMENT=web
      )
      [[ "$debug" -eq 0 ]] || WASM_CODEGEN_FLAGS=("${debug_opt[@]}")
      ;;
    *)
      echo "wasm_profile: unknown profile '$name' (standalone-dsp|projectm)" >&2
      return 1
      ;;
  esac

  WASM_PROFILE="$name"
  WASM_FLAGS=("${WASM_CODEGEN_FLAGS[@]}" "${WASM_LINK_FLAGS[@]}")
  # Every build script prints this line, so a log shows which emsdk built what.
  echo "emsdk $(emcc -dumpversion) profile $name$([ "$debug" -eq 1 ] && echo ' (debug)'): ${WASM_CODEGEN_FLAGS[*]}"
}
