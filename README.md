# owaveform

A browser-native Verilog/SystemVerilog simulator, ECP5 synthesizer, logic-analyzer waveform viewer, and 4-state VCD temporal-assertion oracle in the [**Thoughtscape**](https://github.com/tjamescouch/thoughtscape) hardware and scientific instrument suite. Paste or load RTL, simulate it instantly with zero install, inspect waveforms with real logic-analyzer ergonomics, and hold every trace against external silicon and simulation oracles.

**[Open it in your browser](https://tjamescouch.github.io/owaveform/)** — no install, no account: paste Verilog, press run, read waveforms.

The honest pitch: **the fastest path from RTL idea to verified waveform on a screen** — for FPGA bring-up, education, interview prep, quick experiments, and embedding in docs and blog posts. Not full IEEE 1800 OOP/SVA in source (an Icarus-13.0 `-g2012`-verified SystemVerilog RTL & testbench subset — `package`/`import`/`::`, `logic` & 2-state integers, `enum`/`typedef`, packed `struct`/`union` & multi-dim arrays, `'{} ` patterns, casts, `==?`/`!=?`, `$clog2`/`$bits`, `always_ff`/`always_comb`/`always_latch`, `interface`/`modport`, and `.port`/`.*` — is in), not a Verilator replacement. And it no longer stops at passive viewing or simulation:

- **The same engine synthesizes** (`assign` datapaths, procedural `always_comb` control flow & loops with per-bit latch checking, inlined functions, and `always_ff` registers & hierarchies) — lowering through a word-level netlist to 4-input LUTs, flops, DSPs, and block RAM, emitted both as structural Verilog and as the Yosys-format JSON that `nextpnr-ecp5` places on a real FPGA, with every stage held to the simulator bit-for-bit ([the synthesis story](#synthesis-the-netlist-you-can-check)).
- **The VCD engine actively audits hardware traces** — comparing two `.vcd` dumps signal-by-signal at active clock edges across mismatched clock periods (`owaveform` vs `iverilog`/`vvp` vs `yosys` vs hardware captures) with exact `0`/`1`/`x`/`z` bitvector diagnostics, evaluating SVA-style clocked temporal assertions, counting bit toggles and setup/hold glitches, and decoding **UART** (`sel2rtl` + `iCESugar-Pro`), **Valid/Ready AXI-Stream**, and **USB-HS ULPI** (`Cynthion`) bus protocols ([the VCD oracle](#differential-vcd-oracle--temporal-protocol-analyzer)).

![owaveform simulating an unmodified third-party single-cycle CPU — hierarchy tree, control signals, and $display console output](docs/cpu-milestone.png)

_Above: owaveform simulating an unmodified third-party single-cycle CPU ([jaywonchung/Verilog-Harvard-CPU](https://github.com/jaywonchung/Verilog-Harvard-CPU)), pasted straight into the editor — output matches Icarus Verilog exactly._

## Highlights

- **Event-driven 4-state kernel** (~200k–425k cycles/s on an M3; slower machines scale down) with X propagation and full-width (`>32`-bit) vectors — uninitialized regs read `x`, render red in the viewer, and answer "why is my output x?" honestly — plus parameters, hierarchy, memories, functions, tasks, `for`/`while`/`do..while`/`repeat`/`forever`, `initial`/`#n` testbenches, tristate `inout` buses, `signed` arithmetic, function-like `` `define ``/`` `include `` preprocessing, and SystemVerilog RTL & testbench constructs — `package`/`import`/`::`, `logic`, `always_ff`/`always_comb`/`always_latch`, `bit`/`byte`/`shortint`/`int`/`longint`, `enum`/`typedef`, packed `struct`/`union` & multi-dim packed arrays, `'{} ` assignment patterns, type/width/sign casts, `==?`/`!=?`, `$clog2`/`$bits`, `unique`/`priority case`, `interface`/`modport`, `.port`/`.*`, and `'0`/`'1`/`'x`/`'z` fill literals (`s == '1` at `s`'s own width) — every deviation from IEEE 1364/1800 documented in [SEMANTICS.md](docs/SEMANTICS.md)
- **Dual-oracle verification (`iverilog` 13.0 + `yosys`)**: a 758-seed differential fuzz corpus (plain, x, signed, wide, and SystemVerilog stages 1, 2 & `-g2012` `sv3`), parameter/mixed fuzzers, per-feature diff tests, and live `iverilog` (`vvp`) + `yosys` VCD equivalence suites run in CI; date-seeded random suites fuzz nightly
- **Multi-file projects**: open local folders, `.zip` archives, or multi-file bundles via `Open ▾` (or drag and drop), switch top/testbench roots, and compile 50-module / 3,000+-signal hierarchies in under a second
- **Viewer built for scale**: windowed LOD rendering (1M transitions / 500 signals under a 16ms frame budget), `Wave` / `Code` / `Split` views, virtualized hierarchy signal selector, five radices, named markers with a Δ table, keyboard navigation, Zoom/Pan drag modes, and `ps`/`ns`/`us` timing axes
- **4-state VCD oracle, temporal assertions & protocol decoders**: streaming quirk-tolerant `0`/`1`/`x`/`z` reader/writer up to 4,096 bits, clock-edge differential VCD equivalence (`diffVcd`), SVA-style temporal assertions (`checkVcdAssertions`), setup/hold/glitch/toggle timing audit (`analyzeVcdTiming`), and `UART` / `Valid-Ready` / `USB-HS ULPI` decoders (`pnpm vcd`)
- **Synthesis, STA & gate-delay glitches**: RTL → word netlist → optimize → ECP5 `LUT4` / `TRELLIS_FF` / `MULT18X18D` / `DP16KD`, live $f_{\max}$ and critical-path slack next to the waveforms, and an optional picosecond `Gate timing` simulator that surfaces combinational bounces and setup/hold `X`-injection
- **Shareable**: `#src=` single-file and `#proj=` multi-file URLs (with automatic `.owave-project.json` SHA-256 bundle fallback past 8,192 chars), session sidecar JSON, offline-capable PWA, dependency-free single-file build

## Synthesis: the netlist you can check

The reason engineers fear a new synthesis tool is that nobody can check a netlist by reading it. owaveform's answer is the discipline that built the simulator: **every transform ships with a referee, and the referee is the simulator itself.**

- `packages/synth` lowers the elaborated design to a word-level netlist, optimizes it (constant folding, common-subexpression sharing, dead-cell sweep — measured 6–18% of cells gone across the seven sel2rtl artifacts, block4 1823 → 1499), then technology-maps to **4-input LUTs and per-bit flops**, re-implementing the kernel's width calculus at the bit level.
- **Two backends, one mapped network**: structural Verilog over simulation primitives (so the mapped design runs right back in the simulator and in Icarus), and Yosys-format JSON over ECP5 cells (`LUT4`, `TRELLIS_FF`, `MULT18X18D`, `DP16KD`) that `nextpnr-ecp5` places.
- **The house rule**: every in-subset fixture must simulate bit-identically against the original RTL — in our kernel and in Icarus — at every stage (raw netlist, optimized, mapped), and the differential fuzz corpora hold as refinement: defined bits must match exactly, `x` bits constrain nothing. A netlist that cannot pass does not ship.
- **The stack it exists for**: a network trained in [sel](https://github.com/tjamescouch/sel), compiled to fixed point by [sel2rtl](https://github.com/tjamescouch/sel2rtl), synthesized here, burned to an FPGA inside the [Thoughtscape](https://github.com/tjamescouch/thoughtscape) hardware pipeline. The UART-wrapped transformer block for the first board (`iCESugar-Pro`, ECP5) is verified bit-for-bit against its Python reference in both simulators before any bitstream exists.

Multiplies map to `MULT18X18D` blocks and memories with registered reads to `DP16KD` block RAM, contents included. Other memory shapes are refused by name and reach hardware through the yosys flow ([ROADMAP.md](docs/ROADMAP.md)).

## Differential VCD Oracle & Temporal Protocol Analyzer

`@owaveform/vcd` turns VCD dumps from `owaveform`, Icarus Verilog (`vvp`), Yosys (`synth` netlists and `sim -vcd`), Verilator, or FPGA logic analyzers (`iCESugar-Pro` JTAGG, `Cynthion` USB-HS) into machine-checked verification artifacts:

- **Cycle-aligned 4-state VCD equivalence (`diffVcd` / `pnpm vcd diff`)**: compares two `.vcd` traces across active `posedge`/`negedge` clock boundaries (`post-edge`, `pre-edge`, or `before-next-edge` for RTL-vs-gate-timed netlists) or timescale-normalized timestamps under `exact-4state` (`0`/`1`/`x`/`z` distinct), `xz-equivalent`, or `refinement` semantics, emitting per-bit ASCII `^` caret masks on divergence.
- **SVA-inspired temporal assertions (`checkVcdAssertions` / `pnpm vcd assert`)**: pure-AST clocked property evaluator (`always`, `never`, `|->`, `|=>`, `##N`, `##[M:N]`, `##[M:$]`, `[*N]`, `until`, `until_with`, `$rose`, `$fell`, `$stable`, `$changed`, `$past`, `$isunknown`, `$onehot`, `$onehot0`, `===`, `==?`, and `cover`) with reset disable gating and 4-state failure signal witnesses.
- **Timing, glitches & switching activity (`analyzeVcdTiming` / `pnpm vcd timing`)**: counts transitions, Hamming bit toggles, narrow combinational hazard pulses, intra-cycle bounces, setup/hold window violations, and unknown `x`/`z` captures on clock edges.
- **Hardware protocol decoders (`decodeUart`, `decodeHandshake`, `decodeUlpi`)**: decodes 8N1/configurable UART frames + little-endian signed `int32` Q7.13 inference packets (`sel2rtl` / `iCESugar-Pro`), AXI-Stream / FIFO valid-ready transfers with backpressure stability checks, and 60 MHz USB 2.0 High-Speed ULPI packets + high-Z `DIR` turnaround cycles (`Cynthion`).

```sh
pnpm vcd diff owaveform.vcd icarus.vcd --clock clk
pnpm vcd assert board.vcd --clock top.clk25 --reset "top.rst == 1" \
  --rule "start_pulse: $rose(top.start) |-> ##1 !top.start" \
  --rule "done_latency: $rose(top.start) |-> ##[1:1000] $rose(top.done)" \
  --rule "inputs_held: $rose(top.start) |-> $stable(top.x0_0) until $rose(top.done)"
pnpm vcd uart board.vcd --line top.uart_tx_o --clock top.clk25 --div 217
pnpm vcd handshake axis.vcd --clock clk --valid tvalid --ready tready --data tdata --last tlast
pnpm vcd ulpi cynthion.vcd --clock ulpi_clk --data ulpi_data --dir dir --nxt nxt --stp stp
```

## Quickstart

The libraries are on npm — `npm install @owaveform/kernel @owaveform/grammar` gives you parse → elaborate → simulate in plain node (plus `@owaveform/synth`, `@owaveform/vcd`, `@owaveform/wave-view`; `@owaveform/project` lives in the workspace and runs via `pnpm project`). The workspace:

```sh
pnpm install          # also generates the parser from verilog.pegjs
pnpm dev              # app dev server
pnpm test             # all test suites (including iverilog 13.0 + yosys dual-oracle checks)
pnpm build:single     # dependency-free dist/waveform.html
pnpm project <dir>    # multi-file project compile, sim, --dump-vcd, --diff-vcd & --diff-icarus
pnpm vcd --help       # VCD diff, temporal assertions, timing/glitches & UART/AXI/ULPI decoders
pnpm bench            # perf budgets
pnpm diffuzz -n 100   # differential fuzz vs Icarus Verilog 13.0 (v13_0)
```

From a script, a run can be written out as a VCD, audited with temporal assertions and protocol decoders, or compared against an external simulator VCD:

```js
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { checkVcdAssertions, decodeUart, diffVcd, writeVcd } from '@owaveform/vcd';

const sim = simulate(elaborate(parse(source)));
const vcd = writeVcd({ signals: sim.signals, changes: sim.changes, endTime: sim.endTime });
const check = checkVcdAssertions(vcd, ['$rose(start) |-> ##[1:64] $rose(done)'], {
  clock: 'clk',
  reset: 'rst == 1',
});
const diff = diffVcd(vcd, goldenIcarusVcd, { clock: 'clk' });
const uart = decodeUart(vcd, { line: 'tx', clock: 'clk', clocksPerBit: 4 });
```

Differential tests pin **Icarus Verilog 13.0 (`v13_0`)** and refuse older builds (and run live triple-oracle VCD checks when `yosys` is installed). On macOS, `brew install icarus-verilog yosys` installs both; on Ubuntu/Linux (`apt` ships Icarus 12.0), build tag `v13_0` from source (`sudo apt-get install -y autoconf gperf bison flex build-essential && git clone --depth 1 --branch v13_0 https://github.com/steveicarus/iverilog.git /tmp/iverilog && cd /tmp/iverilog && sh autoconf.sh && ./configure && make -j"$(nproc)" && sudo make install`).

Inside this checkout the packages resolve to their TypeScript sources (Vitest, Vite and tsx run those directly), so a stale build is never picked up by accident. To run the built JavaScript in plain Node, ask for it:

```sh
pnpm build && node --conditions=owaveform-dist your-script.mjs
```

The packages on npm need no flag.

## Packages

| Package                | What it is                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `@owaveform/grammar`   | peggy grammar, preprocessor, and AST types for the subset                                             |
| `@owaveform/kernel`    | event-driven 4-state simulation kernel (no DOM)                                                       |
| `@owaveform/project`   | multi-file project compiler, manifest/auto-discovery, bundles & CLI                                   |
| `@owaveform/synth`     | word netlist, optimize passes, ECP5 techmap, STA & timed gate sim                                     |
| `@owaveform/vcd`       | streaming 4-state VCD reader/writer, differential VCD oracle, temporal assertions & protocol decoders |
| `@owaveform/wave-view` | three.js waveform viewer component, framework-free                                                    |
| `@owaveform/app`       | the web app, a thin shell over the packages                                                           |

Product architecture and component contracts live in [`owl/product.md`](owl/product.md), part of the [**Thoughtscape**](https://github.com/tjamescouch/thoughtscape) studio and engine ecosystem. The supported language subset and every deliberate deviation from IEEE 1364/1800 are documented in [SEMANTICS.md](docs/SEMANTICS.md). Architecture decisions live in [DECISIONS.md](docs/DECISIONS.md); the synthesis roadmap in [ROADMAP.md](docs/ROADMAP.md) (and the v0.1 plan, kept as history, in [plan.md](docs/plan.md)); how to contribute in [CONTRIBUTING.md](CONTRIBUTING.md).

`docs/waveform.html` is the original single-file prototype, kept frozen as a reference. The equivalent artifact is now produced by `pnpm build:single`.

## License

[MIT](LICENSE) — [Thoughtscape](https://github.com/tjamescouch/thoughtscape). The single-file build inlines [three.js](https://threejs.org) (MIT, © three.js authors). Icarus Verilog and Yosys are used only as development-time test oracles and are not distributed with owaveform.
