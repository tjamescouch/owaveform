# Contributing to owaveform

## Non-negotiable working agreements

1. **The semantics test suite is the constitution.** Never merge with it red. Every
   language feature lands as: grammar tests + simulator unit tests + at least one
   differential test against Icarus Verilog.
2. **Icarus is the oracle.** When our simulator and `iverilog` disagree on a legal
   program in our supported subset, Icarus is right until proven otherwise
   (document exceptions in `docs/SEMANTICS.md`).
3. **Small PRs, one concern each.** Grammar changes never mixed with renderer
   changes.
4. **Keep the single-file build alive.** `pnpm build:single` must always emit a
   dependency-free `dist/waveform.html`.
5. **Performance changes require benchmarks** (`pnpm bench`), recorded in the PR
   description.
6. **Document deviations from the LRM** in `docs/SEMANTICS.md` the moment they are
   made, not later.

## Getting started

```sh
pnpm install          # also generates the parser from verilog.pegjs
pnpm test             # grammar, kernel, vcd, wave-view, app, diffuzz corpus
pnpm dev              # app dev server
brew install icarus-verilog   # (or apt) enables the differential suites
```

`docs/DECISIONS.md` is the append-only architecture log — read D1–D11 before
relitigating anything. The language subset boundary lives in `docs/SEMANTICS.md`;
features outside it wait for v2 no matter how small they look.

The workspace packages are `grammar`, `kernel`, `project`, `synth`, `vcd`,
`wave-view`, `fpga`, and `app`.
