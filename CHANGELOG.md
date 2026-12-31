# Changelog

## Unreleased

- **The demo and the built-in examples open with their waves drawn.** The page
  used to start on "No signals in waveform display". A design you open yourself
  still starts empty, with the signal list open.

- **Full-width (`>32`-bit) traces, VCD round-trip, hierarchical synthesis, and
  testbench Gate Timing** (G3.2–G3.4, F215). Signals wider than 32 bits now
  carry all bits across `sim.changes`, VCD import/export (up to `4,096` bits),
  `WaveView`, word-level synthesis/optimization/techmap (up to `1,024` bits;
  memories remain capped at `32`-bit words for `DP16KD`), and testbench-extracted
  DUT Gate Timing. **Trace `Change` entry format note**: entries for signals
  `<= 32` bits remain `[time, value, xmask?]`; entries for signals `> 32` bits
  append JSON-safe `'0x...'` hex strings
  `[time, low32Value, low32Xmask, wideValHex, wideXHex?]` (omitting `wideXHex`
  when `0`) so `JSON.stringify(Object.fromEntries(sim.changes))` serializes
  without `BigInt` errors while existing 3-element readers continue to read the
  low 32 bits (`wideValueAt` / `writeVcd` / `fmtVal` accept `'0x...'` or
  `BigInt`).

- **Static timing and picosecond gate-delay simulation** (D26). Synthesizable
  designs show live ECP5 `LUT4`/`FF`/`DSP`/`BRAM` counts, $f_{\max}$, named
  critical-path hops, and setup/hold slack in `#timingBar` above the waveforms,
  with no extra top-level header buttons. Toggling `GATE TIMING` switches the
  viewer to a `1 ps` 4-state inertial gate simulator over the mapped netlist
  (`ps`/`ns`/`us` ruler and `Δ` readouts), surfacing combinational bounces and
  injecting red `X` metastability onto registers that violate setup or hold
  windows when overclocked.

- **Multi-file Verilog projects and `#proj=` sharing** (D25). `@owaveform/project`
  compiles multi-file designs and `` `include `` trees from an `owaveform.json`
  manifest or plain folder discovery. `IMPORT ▾` opens project folders, `.zip`
  archives, `.v`/`.sv` files, `.vcd` dumps, and built-in examples; sharing
  emits pruned `#proj=` links up to `8,192` characters and falls back to
  SHA-256-verified `.owave-project.json` bundles. A 50-module, 3,105-signal
  project elaborates in <100 ms locally, gated under a 1,000 ms budget in
  `pnpm bench` and CI.

- **Verilog-2001 language gaps closed across 12/12 `Verilog-Projects`**:
  left-hand concatenations (`{a, b} = expr` and `assign {c, s} = ...`),
  gate primitives (`and`, `nand`, `or`, `nor`, `xor`, `xnor`, `not`, `buf`),
  `**` exponentiation, `while` and `repeat` loops, static `task` declarations
  and calls, `#` delays inside level-sensitive and free-running `always`
  blocks, and constant bit-select edge sensitivity (`always @(negedge count[0])`).

- **The app works on a phone.** WAVE or CODE fills the screen and the rest is
  behind a menu. FOCUS leaves only the traces: the names float over them, and
  both the names and the controls fade while you pan. A tap reads the values
  there and they stay; the cursor drags; buttons jump to the next edge and set
  markers. A few signals grow to fill a tall screen, and a phone on its side
  gets the same layout. On any screen a fitted view stays fitted when resized,
  panning stops at the ends of the run, and markers are named on the ruler.

- **Vectors that do not start at index 0** (D23). `[8:1]`, `[63:32]` and
  `[5:-2]` select the bits their declaration names, in reads, writes, ports,
  functions, parameters and synthesis; the lowest index used to be ignored.
  The viewer and the VCD writer show the declared range. `a[i + j -: 4]`
  sums its index at the operands' width, as the standard has it.

- **Refused by name, where a select used to be dropped**: a select of a
  memory word (`m[i][3:0]`), and two selects on one vector.

- **Wide function arguments**: a select of one past bit 31 (`x[39:32]`)
  reads those bits, not the low word. Writes outside a vector inside a
  function are dropped and reads give 0, where the index wrapped at 32.

- **Constants of 2^31 and up**: what is derived from one keeps its sign
  (`1000000000 - FREQ`); `generate if (P)` tests every bit of P; a sized
  parameter past 32 bits (`[39:0]`) passes its whole value on; and
  `%h` of `-4294967296` prints 33 bits, as Icarus does.

- `bit` and `logic` also name ports in old-style declarations
  (`input bit;`).

- **Synthesis: signed products in LUTs** are built from the partial products
  D20 counts. `a * (-3)` with a 16-bit signed `a` takes 50 LUTs, not 930.

The package changes below are in 0.2.0, which is on npm.

- **Arithmetic past 32 bits** (D22). Signals, memory words, function
  arguments and every operator work at any width, with x-propagation, checked
  bit for bit against Icarus by a new fuzzer mode. Wide signals are now
  4-state like the others, so one that was never written reads x, not 0.

- **Initializers**: `integer i = 0;` and `output reg q = 0` parse, and
  `reg x = y;` runs once instead of following `y`. `` `timescale `` no longer
  needs the preprocessor, and binary `~^` parses. So do `parameter signed`
  and `localparam signed`.

- **Selects outside a vector** read x and write nothing instead of wrapping
  modulo 32; a signed index keeps its sign; a write through an unknown index
  does nothing.

- **Synthesis**: `optimize()` no longer folds constants on nets wider than
  32 bits, where it dropped carries.

- **Working from a checkout**: Node 18 is supported and tested; a test run
  without Icarus Verilog ends by saying what it left out, and in CI it
  fails; `node --conditions=owaveform-dist` runs the built JavaScript;
  install followed by build generates the parser once; the app's bundle
  is split into three.js, the editor and the app.

- **Synthesis: block RAM** (D21). `techmap` maps memories whose reads are
  registered to ECP5 DP16KD blocks, contents included, with the RTL's
  read-old-word behaviour when a read meets a write. Asynchronous reads
  and other shapes the block lacks are refused by name. `<<<` maps too.

- **Kernel: the combinational-loop guard scales with the design** (D21),
  so deep loop-free gate networks settle instead of stopping early with
  wrong values and a warning.

- **Synthesis: multiplier blocks** (D20). `techmap` maps multiplies to
  ECP5 MULT18X18D blocks in both backends: every signedness, mixed
  widths, and products that need several blocks. Small products and
  sparse constants stay in LUTs, and `{ dsp: false }` keeps them all
  there.

- **Phone layout**: below 760px the panes stack — editor above the
  waveform with a touch-draggable grip divider (pointer events, so it
  works with a finger), the header wraps with larger touch targets, and
  the viewport tracks the URL bar (100dvh). The waveform canvas now
  binds pointer events: one finger pans (or zoom-selects, same as the
  mouse), two fingers pinch-zoom about their midpoint, and a finger
  drag scrolls the signal list. Desktop behavior is unchanged.

- **Review fixes F124–F129, F112, F126**: a function the compiler
  refuses (2^31+ decimal) falls back to the interpreter instead of
  stopping `simulate()` in the constructor (F124); values DERIVED from
  a 2^31+ parameter stay wide — derived localparams (`DIV =
FREQ/BAUD`), generate conditions, signal ranges, instance overrides
  reaching child-derived params, and memory reads beside a big decimal
  (F125); the wide path now also covers `if`/`for` conditions,
  `&&`/`||`, reductions, `===`/`!==`, case items, part selects and
  function results, and `%h` of a negated big decimal wraps at the
  operand's own width (`-3000000000` prints `14d2fa200`) (F127); a port
  may be NAMED `bit` or `logic` — the word reads as a type only when a
  range, `signed` or a name follows (F128); a clocked process's own
  blocking writes no longer re-wake it, so `always @(posedge a)` that
  clears and re-raises `a` runs once, as in Icarus (F129, the F117 rule
  applied to every process); `$display` zero-pads widths with a leading
  zero (`%05d` of -7 is `-0007`), treats `%%` as one token, and prints
  arguments the format string does not use, each as a bare `%d` (F112);
  synthesis REFUSES a 2^31+ unsized decimal instead of cutting it to 32
  bits, which would make wrong logic for signed compares (F126). All
  pinned against Icarus 12; 400 fresh diffuzz cases agree.

- **Review fixes F117–F121, F113**: a combinational block that reads
  back its own blocking writes now settles at the updated value and
  stays wakeable after a loop-guard trip (F117, with a new diffuzz
  pattern); `bit`/`int` fold x and z to 0 on every write (F118);
  `===`/`!==` evaluate in the comparison context and a bare `'z` item
  matches any casez subject (F119); enum members keep the base type's
  width and signedness, an unranged `logic` base makes 1-bit members,
  and a `localparam` can use a member declared above it (F120); the
  SystemVerilog words (`logic`, `bit`, `int`, `typedef`, `enum`,
  `unique`, `unique0`, `priority`) are contextual, so Verilog-2001
  designs using them as names parse again (F121); and any expression
  holding an unsized decimal of 2^31+ takes the wide path at run time,
  in $display, and in parameters, so comparisons, division, modulo and
  shifts match Icarus (F113 — a directed 928-expression sweep agrees
  case for case).

- **npm**: PUBLISHED — the five library packages are live at 0.1.0. They (`@owaveform/grammar`, `kernel`,
  `synth`, `vcd`, `wave-view`) build real ESM JS + declarations into
  `dist/` and carry publish metadata (v0.1.0, `publishConfig` pointing
  at dist, files whitelists); a packed kernel+grammar pair runs a
  simulation from plain node.
- **SystemVerilog stage 2**: `typedef` (packed bases and enums),
  `enum` constants and enum-typed variables (members are module
  constants, auto-incrementing, usable in range expressions), and
  `unique`/`unique0`/`priority` case qualifiers (simulated as plain
  case; the checks are a stated boundary). Unit tests run live against
  Icarus `-g2005-sv`; the diffuzz sv generator now draws enum FSMs and
  qualified cases, with a second frozen corpus (sv2-seeds 4001-4100).
- **SystemVerilog stage 1** (Icarus `-g2005-sv` as the oracle): `logic`
  declarations and ANSI ports, 2-state `bit`/`int` (read 0 before any
  write), `always_ff` (refused without an edge), `always_comb`/
  `always_latch`, and the fill literals `'0 '1 'x 'z` with LRM 5.7.1
  context sizing (`s == '1` compares at `s`'s width; `'1` paints wide
  targets end to end). New sv diffuzz mode with a frozen 100-seed
  corpus; semantics in docs/SEMANTICS.md.

## v0.1.0 — 2026-07-08

First tagged release: a browser-native Verilog simulator and waveform viewer.

- **Language**: modules/hierarchy with parameters, `always`/`initial` with `#n`
  delays, case/casez/casex, functions, memories, `@(*)`, replication, indexed
  part-selects, `signed`/`>>>`, `integer`/`for`, tristate `inout` buses with
  `===`/`!==`, >32-bit registers (select-only), `` `define``/`` `include``
  preprocessing. Deviations documented in SEMANTICS.md (now docs/SEMANTICS.md).
- **Kernel**: event-driven (time wheel + delta cycles, active→NBA regions),
  compiled expression evaluators with an interpreted reference, ~500k cycles/s.
- **Oracle**: 200-seed differential fuzz corpus + feature seed tests vs Icarus
  Verilog in CI; nightly 500-case random fuzz.
- **VCD**: streaming quirk-tolerant reader, writer; Open VCD / drag-drop.
- **Viewer**: windowed LOD rendering (1M transitions / 500 signals ≤16ms),
  hierarchy tree with search/collapse/reorder, five radices, per-signal colors,
  named markers with Δ table, keyboard navigation, PAN/ZOOM drag modes.
- **App**: CodeMirror 6 editor with live parse squiggles, sessions (sidecar
  JSON + autosave), shareable `#src=` URLs, examples gallery, offline PWA
  shell, dependency-free single-file build.
- **Milestone**: simulates an unmodified third-party single-cycle CPU
  (jaywonchung/Verilog-Harvard-CPU) with output identical to Icarus.
