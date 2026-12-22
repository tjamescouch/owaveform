# owaveform

A browser-native Verilog simulator and waveform viewer. Paste or load RTL,
simulate it instantly with zero install, inspect waveforms with real
logic-analyzer ergonomics.

**[Open it in your browser](https://tjamescouch.github.io/owaveform/)** — no install, no account: paste
Verilog, press run, read waveforms.

The honest pitch: **the fastest path from RTL idea to waveform on a screen** — for
education, interview prep, quick experiments, and embedding in docs and blog posts.
Not full IEEE 1800 OOP/SVA (an Icarus-13.0 `-g2012`-verified SystemVerilog RTL &
testbench subset — `package`/`import`/`::`, `logic` & 2-state integers,
`enum`/`typedef`, packed `struct`/`union` & multi-dim arrays, `'{} ` patterns,
casts, `==?`/`!=?`, `$clog2`/`$bits`, `always_ff`/`always_comb`/`always_latch`,
and `.port`/`.*` — is in), not a Verilator
replacement. And it no longer stops at
simulation: **the same engine synthesizes** (`assign` datapaths, procedural
`always_comb` control flow & loops with per-bit latch checking, inlined
functions, and `always_ff` registers & hierarchies) — the elaborated design lowers through
a word-level netlist to 4-input LUTs, flops, DSPs, and block RAM, emitted both as structural Verilog
and as the Yosys-format JSON that nextpnr places on a real FPGA, with every stage
held to the simulator bit-for-bit ([the synthesis story](#synthesis-the-netlist-you-can-check)).

![owaveform simulating an unmodified third-party single-cycle CPU — hierarchy tree, control signals, and $display console output](docs/cpu-milestone.png)

_Above: owaveform simulating an unmodified third-party single-cycle CPU
([jaywonchung/Verilog-Harvard-CPU](https://github.com/jaywonchung/Verilog-Harvard-CPU)),
pasted straight into the editor — output matches Icarus Verilog exactly._

## Highlights

- **Event-driven 4-state kernel** (~200k cycles/s on an M3; slower
  machines scale down) with X propagation and full-width (`>32`-bit) vectors —
  uninitialized regs read x, render red in the viewer, and answer "why is my
  output x?" honestly — plus parameters, hierarchy, memories, functions, tasks,
  `for`/`while`/`do..while`/`repeat`/`forever`, `initial`/`#n` testbenches,
  tristate `inout` buses, `signed` arithmetic, function-like `` `define``/`` `include``
  preprocessing, and SystemVerilog RTL & testbench constructs —
  `package`/`import`/`::`, `logic`, `always_ff`/`always_comb`/`always_latch`,
  `bit`/`byte`/`shortint`/`int`/`longint`, `enum`/`typedef`, packed
  `struct`/`union` & multi-dim packed arrays, `'{} ` assignment patterns, type/width/sign casts,
  `==?`/`!=?`, `$clog2`/`$bits`, `unique`/`priority case`, `.port`/`.*`, and `'0`/`'1`/`'x`/`'z`
  fill literals (`s == '1` at `s`'s own width) — every deviation from IEEE 1364/1800 documented in
  [SEMANTICS.md](docs/SEMANTICS.md)
- **Icarus Verilog 13.0 as the oracle**: a 758-seed differential fuzz corpus
  (plain, x, signed, wide, and SystemVerilog stages 1, 2 & `-g2012` `sv3`), parameter/mixed fuzzers,
  and per-feature diff tests run in CI; date-seeded random suites fuzz nightly
- **Multi-file projects**: open local folders, `.zip` archives, or multi-file
  bundles via `IMPORT ▾` (or drag and drop), switch top/testbench roots, and
  compile 50-module / 3,000+-signal hierarchies in under a second
- **Viewer built for scale**: windowed LOD rendering (1M transitions / 500
  signals under a 16ms frame budget), `WAVE` / `CODE` / `SPLIT` views,
  hierarchy tree with search, five radices, named markers with a Δ table,
  keyboard navigation, ZOOM/PAN drag modes, and `ps`/`ns`/`us` timing axes
- **VCD in and out**: streaming quirk-tolerant reader (drag a Verilator/Icarus
  dump onto the wave pane) and writer
- **Synthesis, STA & gate-delay glitches**: RTL → word netlist → optimize →
  ECP5 `LUT4` / `TRELLIS_FF` / `MULT18X18D` / `DP16KD`, live $f_{\max}$ and
  critical-path slack next to the waveforms, and an optional picosecond
  `GATE TIMING` simulator that surfaces combinational bounces and setup/hold
  `X`-injection
- **Shareable**: `#src=` single-file and `#proj=` multi-file URLs (with
  automatic `.owave-project.json` bundle fallback past 8,192 chars), session
  sidecar JSON, offline-capable PWA, dependency-free single-file build

## Synthesis: the netlist you can check

The reason engineers fear a new synthesis tool is that nobody can check a
netlist by reading it. owaveform's answer is the discipline that built the
simulator: **every transform ships with a referee, and the referee is the
simulator itself.**

- `packages/synth` lowers the elaborated design to a word-level netlist,
  optimizes it (constant folding, common-subexpression sharing, dead-cell
  sweep — measured 6–18% of cells gone across the seven sel2rtl
  artifacts, block4 1823 → 1499), then technology-maps to
  **4-input LUTs and per-bit flops**, re-implementing the kernel's width
  calculus at the bit level.
- **Two backends, one mapped network**: structural Verilog over simulation
  primitives (so the mapped design runs right back in the simulator and in
  Icarus), and Yosys-format JSON over ECP5 cells (`LUT4`, `TRELLIS_FF`,
  `MULT18X18D`, `DP16KD`) that `nextpnr-ecp5` places.
- **The house rule**: every in-subset fixture must simulate bit-identically
  against the original RTL — in our kernel and in Icarus — at every stage
  (raw netlist, optimized, mapped), and the differential fuzz corpora hold
  as refinement: defined bits must match exactly, x bits constrain nothing.
  A netlist that cannot pass does not ship.
- **The stack it exists for**: a network trained in
  [sel](https://github.com/tjamescouch/sel), compiled to fixed point by
  [sel2rtl](https://github.com/tjamescouch/sel2rtl), synthesized here,
  burned to an FPGA. The UART-wrapped transformer block for the first board
  (iCESugar-Pro, ECP5) is already verified bit-for-bit against its Python
  reference in both simulators — before any bitstream exists.

Multiplies map to `MULT18X18D` blocks and memories with registered reads to
`DP16KD` block RAM, contents included. Other memory shapes are refused by name
and reach hardware through the yosys flow ([ROADMAP.md](docs/ROADMAP.md)).

## Quickstart

The libraries are on npm — `npm install @owaveform/kernel @owaveform/grammar`
gives you parse → elaborate → simulate in plain node (plus
`@owaveform/synth`, `@owaveform/vcd`, `@owaveform/wave-view`;
`@owaveform/project` lives in the workspace and runs via `pnpm project`). The
workspace:

```sh
pnpm install          # also generates the parser from verilog.pegjs
pnpm dev              # app dev server
pnpm test             # all test suites
pnpm build:single     # dependency-free dist/waveform.html
pnpm project <dir>    # multi-file project compile, sim & --diff-icarus
pnpm bench            # perf budgets
pnpm diffuzz -n 100   # differential fuzz vs Icarus Verilog 13.0 (v13_0)
```

From a script, a run can be written out as a VCD or as JSON:

```js
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { writeVcd } from '@owaveform/vcd';

const sim = simulate(elaborate(parse(source)));
// sim.signals: every signal with its width; sim.changes: Map of [time, value, xmask] per signal
const vcd = writeVcd({ signals: sim.signals, changes: sim.changes, endTime: sim.endTime });
const json = JSON.stringify(sim); // trace and changes as objects keyed by signal name
```

Differential tests pin **Icarus Verilog 13.0 (`v13_0`)** and refuse older builds.
On macOS, `brew install icarus-verilog` installs 13.0; on Ubuntu/Linux (`apt` ships
12.0), build tag `v13_0` from source (`sudo apt-get install -y autoconf gperf bison flex build-essential && git clone --depth 1 --branch v13_0 https://github.com/steveicarus/iverilog.git /tmp/iverilog && cd /tmp/iverilog && sh autoconf.sh && ./configure && make -j"$(nproc)" && sudo make install`).

Inside this checkout the packages resolve to their TypeScript sources (Vitest,
Vite and tsx run those directly), so a stale build is never picked up by
accident. To run the built JavaScript in plain Node, ask for it:

```sh
pnpm build && node --conditions=owaveform-dist your-script.mjs
```

The packages on npm need no flag.

## Packages

| Package                | What it is                                                          |
| ---------------------- | ------------------------------------------------------------------- |
| `@owaveform/grammar`   | peggy grammar, preprocessor, and AST types for the subset           |
| `@owaveform/kernel`    | event-driven 4-state simulation kernel (no DOM)                     |
| `@owaveform/project`   | multi-file project compiler, manifest/auto-discovery, bundles & CLI |
| `@owaveform/synth`     | word netlist, optimize passes, ECP5 techmap, STA & timed gate sim   |
| `@owaveform/vcd`       | streaming VCD reader/writer                                         |
| `@owaveform/wave-view` | three.js waveform viewer component, framework-free                  |
| `@owaveform/app`       | the web app, a thin shell over the packages                         |

The supported language subset and every deliberate deviation from IEEE 1364 are
documented in [SEMANTICS.md](docs/SEMANTICS.md). Architecture decisions live in
[DECISIONS.md](docs/DECISIONS.md); the synthesis roadmap in [ROADMAP.md](docs/ROADMAP.md) (and the v0.1 plan, kept as history, in [plan.md](docs/plan.md)); how to
contribute in [CONTRIBUTING.md](CONTRIBUTING.md).

`docs/waveform.html` is the original single-file prototype, kept frozen as a
reference. The equivalent artifact is now produced by `pnpm build:single`.

## License

[MIT](LICENSE). The single-file build inlines [three.js](https://threejs.org) (MIT,
© three.js authors). Icarus Verilog is used only as a development-time test oracle
and is not distributed with owaveform.
