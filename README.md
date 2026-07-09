# owaveform

A browser-native Verilog simulator and waveform viewer.

![owaveform simulating a third-party single-cycle CPU](docs/cpu-milestone.png) Paste or load RTL, simulate it
instantly with zero install, inspect waveforms with real logic-analyzer ergonomics.

The honest pitch: **the fastest path from RTL idea to waveform on a screen** — for
education, interview prep, quick experiments, and embedding in docs and blog posts.
Not a synthesis tool, not SystemVerilog-complete, not a Verilator replacement.

## Quickstart

```sh
pnpm install
pnpm dev          # app dev server
pnpm test         # all test suites
pnpm build:single # dependency-free dist/waveform.html
pnpm bench        # perf budgets
pnpm diffuzz -n 100 # differential fuzz vs Icarus
```

## Packages

| Package                | What it is                                       |
| ---------------------- | ------------------------------------------------ |
| `@owaveform/grammar`   | peggy grammar for the Verilog subset + AST types |
| `@owaveform/kernel`    | simulation kernel (no DOM)                       |
| `@owaveform/wave-view` | three.js waveform viewer, framework-free         |
| `@owaveform/app`       | the web app, a thin shell over the packages      |

The supported language subset and every deliberate deviation from IEEE 1364 are
documented in [SEMANTICS.md](SEMANTICS.md). Architecture decisions live in
[DECISIONS.md](DECISIONS.md); the roadmap in [plan.md](plan.md).

`waveform.html` at the repo root is the original single-file prototype, kept frozen as
a reference. The equivalent artifact is now produced by `pnpm build:single`.

## License

[MIT](LICENSE). The single-file build inlines [three.js](https://threejs.org) (MIT,
© three.js authors). Icarus Verilog is used only as a development-time test oracle
and is not distributed with owaveform.
