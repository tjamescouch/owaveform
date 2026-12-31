# constraints

architectural, semantic, verification, performance, and studio rules governing every package and specification in owaveform.

## stack

- monorepo packages: typescript (es2022 modules, strict mode), pnpm workspaces, and vitest
- parser generator: peggy compiling `packages/grammar/verilog.pegjs` at prepare/build time with zero runtime peggy dependency
- simulation, synthesis, project, and vcd libraries (`@owaveform/grammar`, `@owaveform/kernel`, `@owaveform/project`, `@owaveform/synth`, `@owaveform/vcd`): pure javascript/typescript with zero dom dependencies
- waveform viewer and web shell (`@owaveform/wave-view`, `@owaveform/app`): framework-free dom, three.js webgl line batching, codemirror 6 editor, and vite single-file bundler
- development and ci differential oracles: pinned `iverilog` 13.0 (`v13_0` with `vvp`) and `yosys`

## dual-oracle verification

> hold every supported language construct, synthesis pass, technology-mapped primitive, and vcd analysis routine against `iverilog` 13.0 (`vvp`) and `yosys` in automated differential suites; any undocumented disagreement on a legal program in the supported subset is a blocking defect.

- reject older `iverilog` installations (such as 12.0) explicitly by version check so unsized signed literal and systemverilog-2012 semantics never drift
- verify both compiled-expression and interpreted kernel modes against `iverilog` 13.0 across the frozen differential fuzz corpora (`plain`, `x`, `signed`, `wide`, `sv`, `sv2`, `sv3`, `params`, and `mixed`)
- cross-verify `@owaveform/vcd` parsing, cycle-aligned equivalence, temporal assertions, and protocol decoders against live `iverilog` (`vvp`) and `yosys` (`synth` gate netlists and `sim -vcd`) waveforms
- record every deliberate deviation from ieee 1364-2005 or ieee 1800-2017 in `docs/SEMANTICS.md` at the moment it is introduced, and record architectural decisions append-only in `docs/DECISIONS.md`

## synthesis & netlist discipline

- consume the kernel's elaborated `Design` and single-sourced context-determined width and signedness calculus inside `@owaveform/synth`; `@owaveform/kernel` never depends on `@owaveform/synth`
- refuse unsupported or non-synthesizable constructs (`always_latch`, inferred per-bit latches, combinational loops, >32-bit memory words, asynchronous bram reads, division/modulo in techmap) loudly with a `SynthError` naming the signal or construct — never emit a silently wrong netlist
- preserve named port, wire, reg, and memory identifiers across `constFold`, `cse`, and `dce` optimization passes so behavioral equivalence is directly checkable trace-for-trace

## performance & build budgets

- keep worst-case full-window waveform geometry rebuild over `500` signal lanes and `1,000,000` transitions under `16 ms` locally (`40 ms` on shared ci runners)
- compile, elaborate, and initialize a `50`-module, `3,000+`-signal multi-file project in under `1,000 ms` locally (`2,500 ms` on shared ci runners)
- keep `pnpm build:single` emitting a self-contained, zero-network `dist/waveform.html` with pre-generated parser and inlined three.js

## safety & boundaries

- normalize all multi-file project and bundle paths as relative posix paths; reject null bytes, backslashes, windows drive prefixes, absolute paths, symlinks, include cycles, and `..` segments that escape the project root
- verify `.owave-project.json` and `#proj=` share payloads against deterministic `sha256` content digests and surface version or hash mismatches on load
- evaluate vcd temporal assertions through a pure recursive-descent ast evaluator without `eval` or `new Function` on assertion strings

## studio & licensing

- build and maintain `owaveform` under the **Thoughtscape** umbrella (`https://github.com/tjamescouch/thoughtscape`) alongside `sel` and `sel2rtl` for pre-silicon and hardware verification across `iCESugar-Pro` (ecp5) and `Cynthion` (usb-hs) targets
- license all original source code and documentation under mit (`LICENSE`)
