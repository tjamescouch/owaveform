# constraints

global stack, architecture, oracle, performance, and packaging rules for `owaveform`.

## stack

- manage the TypeScript (`^5.6`) monorepo with `pnpm` (`9.x`) on Node.js `>= 18`, formatted with Prettier and tested with Vitest
- generate the parser in `@owaveform/grammar` from `packages/grammar/verilog.pegjs` using Peggy (`^4.2`) during `prepare` / `build`; never commit `packages/grammar/src/generated/parser.js`
- resolve internal workspace imports directly to TypeScript `src/index.ts` by default so Vitest, Vite, and `tsx` never consume stale builds; select compiled `dist/index.js` in plain Node via `--conditions=owaveform-dist`
- keep `@owaveform/grammar`, `@owaveform/kernel`, `@owaveform/synth`, `@owaveform/vcd`, `@owaveform/project` (`src/index.ts`), and `@owaveform/fpga` completely free of DOM globals (`@owaveform/project` CLI/disk helpers live separately in `node.ts`, `fs.ts`, `cli.ts`, and `icarus.ts`)
- render waveforms in `@owaveform/wave-view` with Three.js (`0.128.0`) batched line geometry and HTML overlay labels, with zero UI framework dependencies
- build `@owaveform/app` with Vite (`^5.4`), CodeMirror 6, `lz-string`, and `vite-plugin-singlefile`

## oracle and semantics discipline

> The semantics test suite is the constitution, and Icarus Verilog 13.0 (`v13_0`) is the oracle: when `@owaveform/kernel` and `iverilog` disagree on a legal program in the supported subset, Icarus 13.0 is right unless an explicit exception or upstream Icarus bug is documented in `docs/SEMANTICS.md`.

- land every new language feature with grammar tests, simulator unit tests (compiled and interpreted), and at least one differential test against Icarus Verilog 13.0
- record every deliberate deviation from IEEE 1364 / IEEE 1800 in `docs/SEMANTICS.md` and every architectural decision in append-only `docs/DECISIONS.md` in the same change
- refuse unsupported language and synthesis constructs loudly by name (`SyntaxError`, elaboration error, `ProjectError`, or `SynthError`); never silently truncate widths, drop selects, or emit an approximate netlist

## synthesis and dependency direction

> Every synthesis transform and technology-mapping pass must simulate bit-identically against the source RTL (for definite bits under resolved control conditions) in both `@owaveform/kernel` and Icarus Verilog 13.0, and `emitMappedVerilog` and `emitMappedJson` must be generated from the exact same `MappedNetlist`.

- enforce one-way package layering: `@owaveform/synth` consumes `@owaveform/kernel`'s elaborated `Design`, width calculus, and `ops.ts` operator table; `@owaveform/kernel` must never depend on `@owaveform/synth`
- preserve named user ports, wires, regs, and memories across word-level optimization passes (`constFold`, `cse`, `dce`) and preserve named signal bits in `techmap` by default (`keepNames: true`) so `Gate timing` can inspect named internal signals

## single-file build and frozen artifacts

> `pnpm build:single` must always emit a self-contained, zero-dependency `dist/waveform.html` with the generated parser and Three.js inlined.

- do not edit `docs/waveform.html`; it is the frozen original prototype kept solely as a historical reference

## performance budgets

- keep worst-case full-window waveform geometry rebuild across `500` lanes and `1,000,000` transitions under `16 ms` per frame locally (`40 ms` on shared CI runners) in `pnpm bench`
- keep 50-module, `>= 3,000`-signal multi-file project load, preprocess, parse, elaborate, and `t = 0` initialization under `1,000 ms` locally (`2,500 ms` on shared CI runners) in `pnpm bench`
- isolate grammar changes from renderer changes in pull requests, and run `pnpm bench` whenever touching simulation or geometry hot paths
