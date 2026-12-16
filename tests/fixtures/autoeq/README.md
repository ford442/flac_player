# AutoEQ fixture

Sennheiser HD 650 (oratory1990 measurement) from [AutoEq](https://github.com/jaakkopasanen/AutoEq)
at commit `7ae0f56d53074872b028649617a22bbb4232feb7`, MIT License, Copyright (c) 2018-2022 Jaakko Pasanen.

- `hd650-ParametricEQ.txt`: `results/oratory1990/over-ear/Sennheiser HD 650/Sennheiser HD 650 ParametricEQ.txt`, unchanged.
- `hd650-minimum-phase-48000Hz.wav`: `… minimum phase 48000Hz.wav`, unchanged (16-bit stereo IR).
- `hd650.csv`: the `frequency`, `equalization` and `parametric_eq` columns of `… Sennheiser HD 650.csv`.
  `parametric_eq` is AutoEq's published response of the parametric EQ (computed at 44.1 kHz, without the
  pre-amp); `equalization` is the curve the minimum-phase IR implements.

`tests/rackAutoEq.test.ts` imports the text file and checks the rack's filters against `parametric_eq`;
`tests/rackIr.test.ts` decodes the IR and checks it against `equalization`.
