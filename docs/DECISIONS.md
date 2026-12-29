# Architecture decision log

Append-only. Newest entries at the bottom. Do not relitigate without a new entry.

## D1 — Parser: peggy grammar is the source of truth (2026-07-08)

`packages/grammar/verilog.pegjs` is the canonical definition of the language subset. The
parser is generated at install/build time (`pnpm generate`); generated output is not
committed. Rationale: grammar readability is a feature; a runtime peggy dependency is not.

## D2 — Kernel: migrate to an event-driven kernel in Phase 1 (2026-07-08)

The prototype's fixed half-cycle loop (ported as-is in Phase 0) is replaced by a proper
event-driven kernel (time wheel + delta cycles, active region → NBA region) in Phase 1.
Rationale: `initial` blocks, `#` delays, multiple clocks, and Icarus-comparable semantics
all require it; retrofitting later is costlier than doing it second.

## D3 — Value representation: 2-state through v1, width-aware layout now (2026-07-08)

Stay 2-state through v1, but move values to a width-aware representation: `Uint32Array`
word vectors keyed by signal, supporting widths > 32. Reserve the layout for a second
"X/Z plane" array so 4-state is an additive change (v2), not a rewrite.

## D4 — Traces: change-lists, not dense samples (2026-07-08)

Per-signal `(time, value)` pair arrays in typed storage. Rationale: memory scales with
activity, maps 1:1 to VCD, and is the natural geometry input for the renderer.
(Phase 0 still uses the prototype's dense per-half-cycle arrays; switch with the kernel.)

## D5 — Execution: compile processes to JS closures (2026-07-08)

Compile elaborated processes to JS closures (`new Function`) instead of tree-walking;
expect ~10–50× sim throughput. Keep the tree-walking evaluator as an `--interpret`
fallback and as the reference implementation in tests (compiled vs. interpreted must
agree — free differential testing).

## D6 — Renderer: keep three.js (2026-07-08)

Keep three.js (r150+, modules — currently pinned at r128 pending the Phase 3 upgrade).
The prototype's approach (batched line geometry + HTML overlay labels) is sound;
productionize rather than replace.

## D7 — Phase 0 extraction shape (2026-07-08)

Workspace packages consume each other's TypeScript sources directly (`exports` →
`src/index.ts`); Vite/vitest handle transpilation and `tsc -b` handles typechecking.
Publishable `dist/` builds are deferred to Phase 4. The wave-view component builds its
own DOM using the prototype's element ids so the prototype stylesheet applies unchanged;
ids become classes when the viewer is productionized in Phase 3.

## D8 — Phase 1 kernel implementation shape (2026-07-08)

The event kernel models behavioral processes as JS generators (`#n` yields a
scheduled resume), giving suspendable initial/always blocks without a coroutine
runtime. D5 is implemented at expression and function-body granularity: both compile
to closures via `new Function`, while statement execution in processes remains the
generator interpreter. Statement-level process compilation is deferred until `pnpm
bench` (Phase 3) can justify it. The Icarus differential harness was pulled forward
from Phase 2 (Icarus 13 became available on the dev machine); the seed corpus runs
in CI and locally, and every Phase 1 language feature has at least one case in it.
$monitor triggers on argument-value changes with $time excluded, matching the LRM
and Icarus — string-compare triggering was tried first and flagged by the
differential tests.

## D9 — Phase 2 shape: VCD, change-list rendering, diffuzz (2026-07-08)

The VCD reader is a chunk-streaming tokenizer (push/end), tolerant of Icarus and
Verilator quirks discovered against real dumps: id codes may be any printable
characters **including `$`** (Icarus hands out `$` — a value-change id must be
consumed before directive matching), ids alias across scopes, `$comment` blocks
appear mid-body, var names carry `[7:0]` suffixes. x/z map to 0 with a per-signal
sawXZ flag; >32-bit vectors keep their low 32 bits and are flagged. The viewer now
consumes change lists directly (D4 realized end-to-end) with two time axes: the
legacy cycles grid for simulator output and a dynamic 1-2-5 grid over raw ticks for
VCD imports, rebuilt only when zoom crosses a spacing bucket or pan leaves the
built range.

diffuzz generates width-disciplined programs on purpose: our kernel's documented
32-bit-evaluation deviation (SEMANTICS.md) would otherwise dominate every run —
intermediates are 32-bit wires, relational operands get a 32-bit context anchor,
and `!`/ternary-condition self-determined boundaries are constrained. This keeps
the oracle pointed at scheduling/operator bugs until LRM width contexts are
implemented (v2 candidate). The frozen corpus is seeds 1–200 (tools/diffuzz/
corpus.json, append historical mismatches); nightly CI fuzzes 500 random seeds.
The first fuzz run caught a real reader bug (the `$` id) and zero kernel bugs in
320 cases. Local dev without Icarus skips the corpus rather than replaying golden
VCDs — a deliberate simplification of the plan until someone actually develops
without Icarus.

## D10 — Phase 3 viewer architecture and bench baselines (2026-07-08)

Rendering went fully windowed: pure geometry builders (`wave-view/src/geom.ts`)
walk change lists over the visible time range only, LOD-binning any signal that
transitions more than once per pixel column into solid activity bands. Geometry
rebuilds only when the view escapes a one-screen margin, crosses a zoom bucket, or
the display model changes; output batches into one LineSegments per color.

`pnpm bench` baselines on the M3 Ultra (2026-07-08): worst-case full rebuild of
500 lanes over 1M transitions at fit zoom = **14.4ms** (budget 16ms); windowed
mid/deep zoom rebuilds 0.6/0.1ms. Sim throughput: **472k cycles/s compiled,
557k interpreted** on the demo design. Note the inversion: expression-granularity
compilation (D8) loses to the interpreter because of per-node closure/cache
overhead — the D5 payoff requires statement/process-level compilation, which is
now the top perf candidate, to be justified by this same bench.

The gutter is a hierarchy tree derived from dotted names (collapse = the plan's
"groups"), with substring filter, same-scope drag-reorder, five radices
(hex/dec/bin/signed/ascii), and a 7-color per-signal palette. Markers are named
A–H with a Δ table; drag is modal (PAN/ZOOM toggle, shift inverts). Sessions
persist as sidecar JSON and to localStorage (viewer changes notify the app via
onSessionChange — the boot-order clobber where run()'s autosave overwrote the
saved session before restore was caught by driving the real browser). Share URLs
compress the source with lz-string into the #src= fragment. The editor is
CodeMirror 6 (legacy-modes verilog) with live parse squiggles and a textarea
fallback for headless DOMs.

## D11 — Harvard-CPU milestone kernel shape (2026-07-08)

Tristate is a "Z-plane lite": per-driver (value, zmask) slots resolved per bit,
attached only to whole-signal continuous assigns — and after the port-connection
copy (`assign parent = child_port`) was found dropping zmasks, ALL whole-signal
assigns became z-aware (interpreted dual evaluation; the compiled path keeps
processes). `inout` ports alias both sides to a single net instead of modelling
bidirectional assigns. >32-bit signals store words with select-only access —
exactly what a 64-bit register file sliced by `[16*addr +: 16]` needs, without
multi-word arithmetic. The compiled evaluator gained a permanent per-expression
fallback to the interpreter for shapes it can't emit (wide reads, case equality).
Two bugs the milestone caught that tests hadn't: `16'bz` must left-extend its z
across the literal width (LRM), and a testbench writing `reset_n = 0` at t=0 must
fire the x→0 negedge — first-write edge semantics now match 4-state simulators.
The CPU's own quirk (`C < 0` on an unsigned reg is constant false) is preserved
faithfully; Icarus agrees. npm publish deferred at the owner's request — Phase 4
prepares packages without publishing.

## D12 — Positioning survey confirms the v0.2 arc (2026-07-09)

The §1 survey (deferred from week 1) ran against EDA Playground, HDLBits, DigitalJS,
WASM simulator ports, and 2026 arrivals. Verdicts: **(A)** nobody combines zero-install
client-side simulation with a serious waveform viewer — VeriSim (Icarus-WASM, May 2026,
pre-release) proves the approach is now obvious but its viewer is rudimentary; Surfer is
a GTKWave-class WASM viewer with no simulator. **(B)** shareable-URL exercises with
locked auto-checked testbenches exist nowhere — HDLBits/ChipDev are closed fixed
problem sets; EDA Playground links are trivially editable. **(C)** education mode is a
real gap: "HDLBits where anyone can author the problems, with a real debugger attached."
Consequence: the 7.1 → 7.2 → 7.3 arc is confirmed as v0.2's spine; speed matters
(VeriSim shows fast followers are possible). Differentiators to protect: viewer quality
and instant client-side sim.

## D13 — Four-state values: interpreted dual-plane evaluation (2026-07-09)

7.1 lands staged: **(A)** kernel core, **(B)** viewer/reader/$display x-awareness,
**(C)** diffuzz drops x-avoidance and the diff-rate drives tuning. Design:

- `Signal` gains an `xmask` plane beside `zmask`; value bits at x positions are 0
  (same convention as zmask). All non-wide signals **x-init** (xmask = full width);
  the D11 first-write-edge hack dissolves into real LRM x-edges (posedge = 0→1, 0→x,
  x→1; z counts as x for edge state).
- A dual-plane interpreted evaluator (`eval4`) becomes the single datapath for
  assignment RHS, conditions, and case subjects in **both** evaluator modes. The
  compiled expression path (already losing to the interpreter, D10) keeps serving
  index/monitor/display evaluation and function bodies; statement-level compilation
  (7.5) will absorb the two-plane layout later, after x-prop stabilizes.
- z folds into x inside expressions; tristate resolution keeps true z via the D11
  z-lite path. Ternary with unknown condition uses the LRM bitwise branch-merge.
- Deliberately 2-state for now (each documented in SEMANTICS.md): function locals,
  memories, wide (>32-bit) signals, write-side select indices, $display formatting.
- Change lists grow a third element: `[time, value, xmask]`; every signal seeds a
  t=0 entry so traces and VCD dumps are honest about initial x. The VCD writer emits
  x bits; the reader keeps folding until Stage B.

Stage A landed 2026-07-09: full suite green including the 200-seed corpus and an
x-vs-Icarus control-flow diff test. The viewer half of Stage B landed the same
day: x runs render as red double-rails (one shared red batch per rebuild), bus
labels and gutter values show per-digit `x`, and an "X propagation" example
leads the gallery (geom fit bench 15.1ms, still under the 16ms budget). Stage B
completed 2026-07-09: the VCD reader preserves x/z in the xmask (with VCD
left-extension), so imported dumps render red too, and `$display`/`$monitor`
are x-aware with Icarus-matched formatting (x/X digits) and x-plane
retriggering. Next: Stage C — diffuzz drops x-avoidance.

Stage C landed 2026-07-09: `generate(seed, {x:true})` drops the x-avoidance
discipline (reset-less regs, late-driven inputs, x literals) with all new random
draws guarded so the legacy corpus stays byte-identical; the runner compares the
xmask plane event-for-event (z≡x via the reader). First 100-seed x-run: 70/100 —
26 failures were one sign bug (`x | zmask` going negative without `>>> 0`), and
the rest all traced to one real semantics bug: our `==`/`!=` returned x whenever
any operand bit was x, but LRM 5.1.8 only allows x when the relation is
_ambiguous_ — definite differing bits prove inequality (Icarus agrees). After
both fixes: 100/100, frozen as `xseeds` 1001–1100 in the corpus (runs in `pnpm
test`), plus 300 fresh random seeds (half x-mode) clean. This is the D13 payoff:
the oracle now checks x-propagation itself. Bench cost of dual-plane evaluation: sim
425k cycles/s interpreted / 365k compiled (from 557k/472k, D10) — ~24%, accepted;
7.5 is the recovery path. Also fixed en route: the app's CYCLES input now bounds
testbench-mode runs via `maxTime` (it was silently ignored whenever a design had
an `initial` block); `$finish` still ends runs earlier.

## D14 — Synthesis direction: a netlist IR consuming the elaborated design (2026-12-16)

owaveform grows a synthesis arm (see `ROADMAP.md`; supersedes the v1 "not a
synthesis tool" scope line in `plan.md` §1). Shape decisions, made now so they
aren't relitigated:

- **`packages/synth` consumes the kernel's elaborated `Design`**, not raw AST:
  parameters resolved, generates expanded, hierarchy flattened — elaboration is
  not duplicated. Kernel never depends on synth.
- **The width/signedness calculus is single-sourced**: synth uses the kernel's
  `exprWidth`/`exprSigned` (now both exported) rather than its own copy, so the
  simulator and the synthesizer cannot drift on Verilog's one genuinely
  dangerous corner.
- **Verification is differential simulation, same as everything else**: every
  stage must reproduce bit-identical `$display` output on the unchanged
  testbench, in our kernel, with Icarus as outside oracle; later, diffuzz
  fuzzes passes. No formal equivalence engine until the simulation harness has
  earned us one (stage 2+).
- **Subset-first, fail loudly**: the synthesizable subset starts as "what
  sel2rtl emits" (assign datapaths, single-blocking-assign `@(*)`, posedge
  FSMs with NBAs/if/case, memory write ports, ROM-init `initial`). Anything
  else is a `SynthError` naming the construct. A silently wrong netlist is the
  one unforgivable output.
- **IR semantics follow the kernel**: 32-bit two's-complement evaluation,
  truncation at named-signal boundaries — because that is what the kernel does
  and what the emitted Verilog reproduces in both simulators. Nets wider than
  32 are out of scope until the kernel's wide-value story extends to synth.

## D15 — Context-determined width calculus, everywhere at once (2026-12-16)

Stage 1's differential digging (D14) proved the kernel's "evaluate wide,
reinterpret at static width" signed model wrong outside the all-32-bit shape,
and Icarus is the oracle. Rather than patch the two known repros, all three
evaluators (interpreted `evalExpr`, four-state `eval4`, compiled `exprSrc`)
now thread one context through every expression per IEEE 1364-2005 §5.4/5.5:

- A **context group** — assignment RHS with its LHS width, both comparison
  operands, a case subject with its items, a function argument with its
  formal — evaluates at the group's width `W` (max of self-determined widths,
  capped at 32) and signedness `S` (signed only when every operand is).
  Self-determined boundaries (shift counts, concat parts, reductions,
  logical operands, indices, conditions) start fresh groups.
- **Leaves extend into the group**: sign-extend when `S`, zero-extend
  otherwise; an x sign bit extends as x in `eval4`. Narrow contexts wrap
  before `>>`, `/`, `%` and friends. Division becomes signed (truncating) in
  signed contexts.
- The group calculus lives once in `eval.ts` (`selfWidth`/`selfSigned`/
  `assignCtx`/`caseCtx`, cached per node in WeakMaps) and is exported;
  `packages/synth` uses the same functions and builds each group's cells on
  nets declared at `(W, S)`, so one assign per cell makes both simulators
  read the netlist identically. The narrow-signed `SynthError` from stage 1
  is lifted; the stage-1 `cast` cell becomes a plain extension copy.
- Checks: directed Icarus differentials (`kernel/test/signed-width.test.ts`),
  the new frozen diffuzz signed-mode corpus (s-seeds 2001–2100; the default
  and x-mode random streams are draw-for-draw unchanged, verified
  byte-identical), and new narrow-signed round-trip fixtures in synth.

## D16 — Pass discipline: same-net rewrites, trace-equality verification (2026-12-16)

Stage 3's passes keep three invariants, chosen so verification stays
differential and cheap:

- **Passes never touch named signals** — ports, wires, regs, memories keep
  their names and declarations; only generated cells and nets change. So
  behaviour equivalence is checkable as per-signal change-trace equality
  on any testbench, with no name mapping.
- **constFold replaces a cell on its own out net** (a folded cell becomes a
  `const` on the same net), so no rewiring, and downstream cells are
  untouched; `cse` aliases nets forward and leaves orphans; `dce` is the
  only pass that renumbers. `optimize = dce(cse(constFold(nl)))`.
- **Verification is the stage-1 harness extended to fuzz**: fixtures must
  $display identically before/after each pass, and diffuzz duts (plain +
  signed corpora) must agree trace-for-trace among original RTL, raw
  netlist and optimized netlist — which also extends the round-trip
  guarantee itself from fixtures to fuzzed designs. Async-reset flops
  (canonical two-edge shape only) and reduction operators joined the
  subset to make the corpus synthesizable, and x/z literals now fail
  loudly instead of folding silently.

## D17 — Synthesis equivalence is stated for resolved control (2026-12-16)

Review finding F1: `if` with an x condition takes the else branch in
Verilog simulation, while the mux a netlist lowers it to merges the two
branches bitwise, and a memory-write enable derived from `!cond` is x
rather than true. This is the classic simulation/synthesis mismatch, not
a bug the netlist can fix: hardware has no x, and every synthesis flow
exhibits it. So the round-trip guarantee is scoped, not repaired: the
emitted netlist is trace-equivalent to the original once control
conditions evaluate to 0 or 1 (for example, after reset settles —
diffuzz's x-mode duts are excluded from pass fuzzing for this reason).
Designs whose visible behaviour depends on x control are outside the
synthesizable subset's contract, loudly so where we can detect it (x/z
literals are a SynthError) and documented here where we cannot.

## D18: mapped primitives and power-up state (stage 4)

The techmap backends share one mapped network but spell primitives
differently: the simulation backend emits `OWF_LUT4`/`OWF_FF` models
(numeric parameters, which both our kernel and Icarus elaborate), the
JSON backend emits `LUT4`/`TRELLIS_FF` with nextpnr-ecp5's parameter
spellings; INIT tables and connectivity are generated from the same
structure, so what simulates is what gets placed. Mapped flops power up
at their REGSET value, as ECP5's GSR leaves them after configuration --
a deliberate 2-state deviation from RTL's pre-reset x, so the fuzz
check is refinement: wherever the RTL trace is defined the mapped trace
must be defined and equal bit-for-bit; RTL x bits constrain nothing.
Without this, x from an uninitialized flop cycles through LUT
truth-table lookups forever, which no configured FPGA exhibits.

Stated precisely (review finding F31): of the 80-design corpus prefix,
designs using division or modulo are refused by techmap and skipped
(22 at last count), the rest must map and compare; the comparison
fails on any mapped x where the original is defined, which the corpus
can demand because its testbenches drive every input. An undriven data
input remains a known gap: `y = a & b` with `a = 0` and `b` undriven
is 0 in RTL and x after mapping, because a LUT reads its table by
index and an x index yields x. The JSON mirror test compares each
cell's expanded INIT and exact connections against the network, not
just counts.

## D19 — Memory words are at most 32 bits; wider is refused (2026-12-17)

Found by the first design that wanted one: sel2rtl's sequential
transformer engine fetched 48-bit micro-ops from a schedule ROM, and
the kernel's `Memory` stores one `Uint32` per element, so every word
silently kept its low 32 bits while Icarus kept all 48. The engine read
zeros for opcodes and the differential gate caught it in minutes.

The kernel's value model is 32-bit numbers with wide SIGNALS as the
one word-array exception, selects only (see the wide-signals entry in
SEMANTICS.md). Extending wide values into memory elements would touch
every element read used as an operand; until a design needs that for a
reason a split memory cannot serve, declaring a memory with >32-bit
words is an elaboration error that names the memory and says to split
it. The engine now fetches from two ROMs, 16 + 32 bits, which is also
the shape the BRAM mapper wants. Refusal pinned in
`kernel/test/signed-width.test.ts`; silent truncation was the one
unforgivable output.

## D20 — Multiplies map to MULT18X18D; what counts as worth a block (2026-12-19)

A multiply becomes MULT18X18D blocks when a shift-and-add array would
need at least 64 partial-product bits (8x8, or a 16-bit signal times a
constant with four set bits). Smaller products and sparse constants stay
in LUTs: the 25F has 28 blocks. `techmap(nl, { dsp: false })` keeps every
product in LUTs.

Operands are first trimmed to the bits that carry information, so a
16-bit signal in a 32-bit context uses one block, not three. Wider ones
split into 18-bit limbs, the lower limbs unsigned and the top one signed
if the operand is. That is what the block's per-input SIGNEDA/SIGNEDB are
for. Limb pairs at or above the result width are never built: 32x32 to 32
bits takes three blocks.

Every register in the block is bypassed. Retiming a design's own flops
into the block would be faster, and is a separate decision.

The simulation model `OWF_MULT18` returns the product as two 18-bit
halves because the kernel evaluates arithmetic at 32 bits. Icarus holds
the model to all 36 bits; kernel and Icarus hold the mapping on directed
products of every signedness and on the full plain and signed fuzz
corpora (181 designs mapped, 119 refused by name, 15 blocks). sel2rtl's
`ewma16`, `gd_learner16`, `fir8` and `lms416` map to 1, 6, 5 and 12
blocks, agree with their own testbenches in Icarus, and place and route
on the LFE5U-25F with nextpnr-ecp5.

A large mapped network used to glitch past the kernel's fixed budget of
100,000 evaluations per time step and report "combinational loop did not
settle" (`lms416` did). D21 scales that budget with the design.

## D21 — Memories map to DP16KD, and the read must already be registered (2026-12-19)

Each register loaded from a memory becomes one block RAM read port:
`q <= mem[a]`, with any enable (the block's CE) and any choice of address.
Memories up to 1024 words use the 18-bit-wide mode, up to 2048 the 9-bit
one. Wider words take blocks side by side. Constant `initial` contents go
into INITVAL.

Refused by name, with the reason:

- an asynchronous read (one that feeds logic or a port). The block has no
  such read, and adding a register would change the design by a cycle;
- a read register that also loads something else, a reset included;
- more than one write statement per memory, since the block has one write
  port left once the other port reads;
- read and write on different clocks, and more than 2048 words.

**Read meets write.** The RTL returns the old word. The block's two ports
leave that case undefined (yosys emulates it for the same reason), so the
write is held one cycle and forwarded to a read that wants it. The
simulation model returns the complement of the right word on a collision,
so a mapping that relied on the block there would fail. A test removes the
forwarding and watches that happen.

**Addresses outside the array** read 0 and write nothing, as in the
kernel. Verilog leaves such reads x, so this is a refinement. It costs
nothing when the address cannot leave the array.

**The settle budget scales.** The kernel's combinational-loop guard is now
the larger of 100,000 and 1,000 evaluations per continuous assign. Deep
gate networks glitch hundreds of times per gate without being loops, and
the old limit stopped them with wrong values and a warning.

Evidence beyond the directed tests: sel2rtl's sequential transformer
engine (five memories) maps to 9,011 LUTs, 11 DP16KD and 3 MULT18X18D.
Icarus gives the RTL's output on all six samples of its testbench, the
kernel on the first, and nextpnr-ecp5 places and routes it on the
LFE5U-25F (out of context, since it has more pins than the package).

Not covered: synthesis refuses a design that instantiates submodules with
driven input ports, so the engine inside sel2rtl's UART board top still
goes through yosys.

## D22 — Arithmetic past 32 bits runs on BigInt planes (2026-12-19)

The evaluators keep values in JS numbers, which stops at 32 bits. A wide
signal could be stored and sliced but not used as an operand, so sel2rtl,
whose 24-bit datapaths form 48-bit products, carried a second 16-bit build of
each design just to be simulated here. That checked the wrong hardware.

**One question per expression.** `hasWide(e)` asks, once per node and
cached, whether any operand group in it is wider than 32 bits. If so the
expression evaluates in `wide.ts`, with the same width calculus and the same
x rules on BigInt planes; a narrow subtree goes back to `eval4`. Narrow
designs pay one property read, and `pnpm bench` does not move.

**Wide signals became 4-state.** They used to start at 0 with no x plane.
Keeping that would have made an unreset 48-bit product read 0 where
Icarus reads x: a wrong answer in place of a refusal.

**Fixed on the way**, all found by comparing with Icarus:

- `reg x = y;` was lowered to a continuous assign, so `x` followed `y`,
  and `reg c = 1` produced a posedge. It is now a one-time initializer.
- Selects outside a narrow vector wrapped modulo 32; they read x now. A
  negative signed index, and a write through an unknown index, are handled.
- `optimize()` folded constants on nets wider than 32 bits in 32-bit
  arithmetic and dropped carries: wrong netlists for any design with a wide
  intermediate. Such nets no longer fold.

**Evidence**: `gen-wide.ts` writes random programs at 1 to 130 bits, with x
bits, memories, cases, functions and dynamic selects, and compares every bit
of every signal rather than the low word a VCD trace carries. 1,202 programs
agreed in both evaluator modes before the corpus was frozen.

Not covered: synthesis still refuses signals and memory words wider than 32
bits. Traces and the viewer still show the low 32 bits of a wide signal.

## D23 — The lowest index of a vector is subtracted at elaboration (2026-12-19)

A range used to be reduced to its width, so `reg [8:1] x` read and wrote
`x[8]` at bit 8 of an 8-bit value: silently wrong in every path (F154).

Two places could hold the fix. Teaching the evaluators, the compiler, the
wide path, every write path and synthesis about a base would put the same
subtraction in about a dozen places, each a chance to forget one.
Elaboration already rewrites every select (`-:` to `+:`), so the index is
rebased there and nothing after it changes. `Signal.lsb` is kept for
display only.

An index is self-determined, so the subtraction must not widen it:
`a[i + j]` with 4-bit operands wraps at 4 bits before 1 is taken off. A
compound index therefore goes through a concatenation first. The `-:` form
had the same fault (`a[i + j -: 4]` was summed at 32 bits) and shares the
fix, and so do the two indices of a 2-D array.

Selects the elaborator used to drop without a word, `m[i][3:0]` reading the
whole word and `v[7:4][1] = 1` writing the whole vector, are refused by name.

**Evidence**: the wide fuzzer now declares ranges from -2 to 32 at random and
selects inside function bodies, which no program did before; the kernel
before this change disagrees with Icarus on 54 of 60 such programs. After it,
6,700 new ones agree in both evaluator modes.

## D24 — Unsized constants follow Icarus default widths, not -gstrict-expr-width (2026-12-19)

Icarus Verilog has two constant-sizing modes:

- **Option A (Icarus default, `iverilog -g2005-sv`)**: arithmetic on unranged
  parameters and unsized literals expands so constant carries and products do
  not silently overflow 32 bits (`localparam A = 100000; localparam P = A*A;`
  is `10000000000` at 64 bits; `localparam P = 3000000000;` is `3000000000`
  at 33 signed bits).
- **Option B (`iverilog -g2005-sv -gstrict-expr-width`)**: clips unsized
  constant expressions at 32 bits (`1410065408` and `-1294967296`).

We choose **Option A**. Working agreement 2 makes Icarus's default mode the
oracle, every existing differential suite and frozen corpus runs without
`-gstrict-expr-width`, and Option B would reverse the semantics behind F66,
F75, F113, F125, F127, and F132.

## D25 — Multi-file projects, pure-TS ZIP import, and pruned #proj= bundles (2026-12-20)

Real coursework and FPGA designs live across folders of `.v`/`.sv` sources and
`.vh`/`.svh` headers rather than one editor buffer. `@owaveform/project`
compiles multi-file projects from either an explicit `owaveform.json` manifest
(`top`, `files`, `includeDirs`, `defines`) or plain-folder auto-discovery,
resolving scoped `` `include `` directives and macro state across files without
touching `@owaveform/kernel`'s single-AST elaborator contract.

- **Sharing**: `createProjectBundle` prunes unreachable files from the active
  top/testbench closure and hashes every kept file with SHA-256. Projects whose
  compressed `#proj=` URL fits within `8,192` characters copy straight to the
  clipboard; larger projects download a self-verifying `.owave-project.json`
  bundle (`verifyProjectBundle` flags edits or truncation on load).
- **Browser & Node 20 portability**: `@owaveform/app` reads folders via the
  File System Access API (`webkitdirectory` and drag-and-drop fallbacks) and
  extracts `.zip` archives in memory with a pure-TypeScript RFC 1951
  `deflate-raw` fallback where `DecompressionStream('deflate-raw')` is absent.
- **Speed budget**: a 50-module, 3,105-signal multi-file fixture elaborates and
  initializes `t=0` in ~81 ms cold / ~62 ms warm locally, enforced under a
  `1,000 ms` local budget (`2,500 ms` on CI) in `pnpm bench` and Vitest.

## D26 — Static timing analysis and 4-state picosecond inertial gate-timing simulation (2026-12-20)

Zero-delay RTL simulation matches Icarus cycle-for-cycle, which intentionally
hides two hardware realities: combinational hazard/carry-ripple bouncing
between clock edges, and `[t_setup, t_hold]` violations when a path exceeds the
clock period. Stage 5 (`ROADMAP.md`) adds both on top of `MappedNetlist`
without altering default RTL simulation:

- **Static Timing Analysis (`analyzeTiming`)**: checks combinational cycles and
  runs two topological delay passes over `ECP5_TIMING_MODEL` (representative
  ECP5-6 cell delays plus base + per-fanout routing delays): all startpoints
  for overall `in2reg`/`in2out` paths, and register/BRAM startpoints only for
  exact synchronous `reg2reg` $f_{\max}$, named RTL `TimingHop[]` critical
  paths, and min-delay hold slack.
- **4-state picosecond gate simulator (`simulateTimedMapped`)**: min-heap event
  queue at `1 ps` resolution. `evalLut4State` evaluates every `LUT4` truth
  table under exact Kleene dominance (`0 & X = 0`, `1 | X = 1`, `1 ^ X = X`) so
  `X` neither vanishes nor over-pessimizes masked inputs. Combinational `LUT4`
  and `MULT18X18D` outputs use **inertial** scheduling (pulses narrower than
  cell + wire delay cancel; wider staggered arrivals propagate as visible bus
  bounces), while `TRELLIS_FF` and `DP16KD` monitor `[t_clk - t_su, t_clk + t_h)`
  and inject `X` onto the violating output when a data/address/enable bit
  transitions inside the forbidden window. Analog transmission-line ringing
  (SPICE/IBIS) is out of scope by design.

## D27 — Elaboration bit-slice flattening for packed structs, unions, multi-dim packed arrays, and assignment patterns (2026-12-21)

SystemVerilog `struct packed`, `union packed`, and multi-dimensional packed
arrays (`logic [3:0][7:0]`, `word_t [1:0]`) are bit-exact packed vectors under
IEEE 1800-2017 §7.2–§7.4. Rather than introducing separate aggregate runtime
value representations across `eval.ts`, `wide.ts`, `compile.ts`, VCD I/O, and
`@owaveform/synth`, `constant.ts` resolves recursive `ResolvedTypeInfo` layouts
(MSB-first `lsbOffset` fields for `struct packed`, overlaid `lsbOffset = 0`
equal-width fields for `union packed`, and ascending/descending outer-to-inner
packed dimensions) and `elaborate.ts` projects chained `.member` and `[sel]`
operations directly to bit/part/`+:` selects on the underlying flat vector
(wrapping signed sub-field/element reads in `$signed(...)` and lowering
positional/replicated `'{...}` patterns to per-member width casts plus
concatenation, or per-word initializers/writes on 1D/2D unpacked memories).
Both evaluators, waveform/VCD traces, and `@owaveform/synth` (`slice` cells for
constant offsets, logical right-shift + width `cast` for dynamic packed-array
indexing, and `roms` initialization for constant unpacked array initializers)
work uniformly without duplicating datapath evaluation.

## D28 — Lexical package scopes, $unit import snapshots, and multi-file package auto-ordering (2026-12-21)

SystemVerilog `package` declarations, `import pkg::sym` / `import pkg::*`, and
`pkg::sym` scope resolution (`IEEE 1800-2017 §26`) extend `LexScope` directly
rather than textually inlining packages:

- **Kernel elaboration (`elaborate.ts`)**: Pass 1 walks `ast.topItems` in
  compilation-unit order, elaborating each `PackageDecl` into its own `'package'`
  `LexScope` (inheriting a snapshot of `$unit` imports seen prior to that
  package, with package typedefs evaluated in the package's own `paramEnv` so
  internal `localparam` widths cannot be shadowed by consumer modules) and
  capturing per-module `$unit` import snapshots. Module header `import`s run
  before parameter and port elaboration; module-body and procedural-block
  `import`s attach to their respective lexical scopes. Local declarations take
  precedence over imports, explicit imports disambiguate wildcard imports, and
  colliding wildcard imports fault only when the ambiguous symbol is referenced.
- **Multi-file projects (`@owaveform/project` & `@owaveform/app`)**: explicit
  `owaveform.json` manifests preserve `manifest.files` macro order, reject
  cross-file duplicate package definitions (`DUPLICATE_PACKAGE`) with both
  `<file>:<line>`s, and include transitively referenced package files in
  `reachableFiles` (pruning unused packages from `#proj=` bundles). Plain-folder
  and ZIP auto-discovery (`hasManifest === false`) topologically orders
  package-declaring `.sv` files ahead of consumers (`orderFilesByPackages`) so
  out-of-alphabetical-order folders (`alu.sv`, `z_pkg.sv`) compile out of the
  box.

## D29 — Procedural SystemVerilog synthesis: path-branch symbolic execution, bitmask latch detection, and function inlining (2026-12-21)

Synthesis previously stopped at `assign` datapaths, single-blocking-assignment
`always @(*)`, and simple `always @(posedge clk)` blocks without loops, slices,
or function calls. Tier 5 extends `packages/synth/src/build.ts` to cover the
synthesizable SystemVerilog-2012 subset without changing downstream `Netlist`
passes or ECP5 techmap contracts:

- **Path-branch symbolic execution (`execSymStmt`)**: shared across
  `always_comb` / `always @(*)` (`execComb`) and inlined functions
  (`inlineFunctionCall`). Each variable tracks `{ net, defined, touched }`
  bitmasks (`bigint` up to `1,024` bits) across `live`, `ret`, `brk`, and `cnt`
  `PathBranch`es. `if`/`else` and `case` (including `unique`/`unique0`/`priority`
  and exhaustive constant-arm cases without `default:`) merge branch environments
  through `mux` cells (`defined = a & c`, `touched = a | c`), while static `for`
  loops unroll up to `1,024` iterations with compile-time iterator substitution
  and runtime-conditional `break`/`continue`/`return` guards.
- **Per-bit latch refusal & split combinational drivers**: reading or completing
  a combinational block with `defined !== touched` on any bit throws a
  `SynthError` naming the latched signal (`always_latch` is refused outright).
  Contiguous bit ranges driven on every path (`st.defined` sub-masks) emit into
  `partialWires`, so split struct-field or slice `always_comb` blocks and
  continuous `assign {co, sum} = ...` LHS concatenations assemble cleanly while
  diagnosing overlapping or undriven bits.
- **Pure combinational function inlining & `always_ff` loops/slices**: module
  and package functions inline with caller-evaluated arguments, local `LW`/`LS`
  width frames (guarded in `eval.ts` so `WeakMap`/node width caches are bypassed
  when `ctx.LW` is active), and optional `outerCombEnv` forwarding for
  statement-level `void` helper calls in `always_comb`; recursive calls and
  initialized static local mutations are refused by name. `execEdge` unrolls
  static `for` loops in both async-reset and clocked branches without creating
  iterator flip-flops, lowers LHS concatenations and constant/dynamic bit, part,
  `+:`, and struct-field NBAs, and refuses partial async resets.
- **Evidence**: `tools/diffuzz` adds `gen-sv3.ts` (`50` frozen `sv3seeds`
  `5001..5050` exercising packages, packed structs/unions/2D arrays, assignment
  patterns, casts, `==?`/`!=?`, `$bits`/`$clog2`, functions, `always_comb`, and
  `always_ff`), verified against Icarus 13.0 (`-g2012`) in both simulator modes
  and end-to-end through `synthesize` -> `optimize` -> `techmap` (`LUT4` +
  `TRELLIS_FF`).

## D30 — Zero-dependency browser WebHID ECP5 programmer and JTAGG logic analyzer (`@owaveform/fpga`) (2026-12-26)

To support direct plug-and-play FPGA bring-up from the standalone single-file
`dist/waveform.html` without external native daemons or runtime dependencies:

- **`@owaveform/fpga` (`packages/fpga`)**: implements ARM CMSIS-DAP v1 JTAG
  (`DAP_INFO 0x00`, `DAP_CONNECT 0x02`, `DAP_SWJ_CLK 0x11`, `DAP_SWJ_SEQUENCE 0x12`,
  `DAP_JTAG_SEQUENCE 0x14`) and Muse Lab `iCELink` Vendor13 (`0x8D`) 64-byte HID
  framing behind an injectable `HidTransport` (`WebHidTransport` in the browser,
  IEEE 1149.1 TAP silicon mock in `vitest`).
- **Safe volatile SRAM burst vs confirmed 4 KB SPI sector writes**:
  `parseLatticeBitstream` validates `0xFF00` headers, `0xB3BDFFFF` preambles, and
  `VERIFY_ID` (`0xE2`) before touching the target. `programEcp5Sram` checks target
  `IDCODE` (`0xE0`), bit-reverses configuration payload bytes per JTAG LSB-first
  `LSC_BITSTREAM_BURST` (`0x7A`), checks `CNF_CHK_MASK == 0` (`0x3C`), and verifies
  `REG_STATUS_DONE`. `programIcelinkSpiFlash` writes only the required 4 KB sectors
  via `CMD_RAM_WRITE` + `CMD_FLASH_WRITE_SECTOR` (gated by explicit UI confirmation)
  rather than issuing slow 32 MB full-chip erases.
- **Dual-mode `JTAGG` (`ER1 0x32`) hardware waveform capture**:
  1. `generateJtagLaVerilog` emits a self-contained `owave_jtag_la` ECP5 `JTAGG`
     capture module with a 64-bit `'OWLA'` (`0x4F574C41`) header (`depth`,
     `sampleWidth`, `captured_done`); `captureOwlaTraceToVcd` shifts out the buffer
     (auto-aligning 0/1-bit `JCE1` capture edges via `OWLA_MAGIC`) into
     `@owaveform/vcd` `writeVcd`.
  2. `pollEr1RegisterToVcd` samples existing 128-bit `ER1` debug shift registers
     (including `sel2rtl` bring-up `dtop2.v`) across live snapshots with zero RTL
     rebuild required, rendering immediately into `WaveView`.

## D31 — A flop that can only hold its configured value is a constant (2026-12-28)

A fixed-point design keeps a one-bit value in a full word: sel2rtl's
spin-glass annealer has sixteen spins in 20-bit registers. The mapper kept
every flop, and every LUT that added, multiplied and compared bits that are
always 0.

`techmap` now maps once, finds the constant flops, and maps again with them
as constants. Every flop powers up at its reset value (D18), so the search
starts from "every flop holds", evaluates the mapped network in three values,
and gives a flop up the first time its D could be anything else. What is left
holds by induction. A synchronous reset to 1 is part of D, not of the
power-up value, so such a flop is never dropped on the strength of it. A
network with a combinational loop is left as it was.

The 4x4 annealer goes from 28,133 LUTs and 640 flops to 15,821 and 320, and
yosys proves the result equal to the source (`sat -tempinduct` on a miter).
yosys itself reaches about 5,000 LUTs and 1,084 carry cells: it also packs
small LUTs together and uses `CCU2C`, which this mapper does not.

## D32 — A LUT moves into its only reader; named signals stay unless given up (2026-12-29)

The mapper emits one LUT per operator per bit, most of them with two or
three inputs. `mergeLuts` runs after mapping: a LUT read by exactly one other
LUT is composed into it when the two read at most four distinct bits, inputs
the merged table does not depend on are dropped, and LUTs nothing reads are
removed. A bit that a flop, block or port reads is never merged away.

Merging removes the wire in between, and the gate-timing view shows wires by
name. So by default every bit of every named signal keeps its LUT.
`techmap(nl, { keepNames: false })`, or `--merge-names` on the project CLI,
merges across names too; a signal that loses a bit then leaves `sigBits`, so
no view can show a wire that is not there. The app keeps names. In either
mode the netlist simulated is the netlist placed (D18).

| 4x4 annealer        | LUTs                               |
| ------------------- | ---------------------------------- |
| D31                 | 15,821                             |
| merged, names kept  | 7,492                              |
| merged across names | 5,455                              |
| Yosys               | about 5,000, and 1,084 carry cells |

Yosys proves both netlists equal to the source and refutes a copy of each
with one LUT inverted. The mapped fuzz corpora match in both modes.

## D33 — Adders and comparators go on CCU2C carry chains (2026-12-29)

`addVec` puts a run of five or more bits (the threshold Yosys uses) on a
carry chain; shorter runs stay in LUTs, and `techmap(nl, { carry: false })`
keeps all of them there. A run ends where both operand bits are the same
constant, because the carry out is then known. Sign extension repeats a sum
bit and is not built twice.

- **What fits inside a bit.** A `CCU2C` bit is a LUT4 for propagate, an XOR
  with the carry, and a LUT2 for the carry out where the bit does not
  propagate. With pin D high, one bit adds `a` and any function of two more
  inputs: where they are equal the carry out is `a`. The merge of D32 moves
  a subtraction's inverters and a partial product's ANDs in there.
- **A carry out** is read as the sum one bit past the top, not from `COUT`,
  which only reaches the next block.
- **Comparisons with a constant stay in LUTs.** Only the carry is wanted, a
  LUT takes about three bits of it, and a `CCU2C` fills both LUT sites of a
  slice. On the annealer this rule is smaller and faster than chains.
- **Constant flops (D31)** are searched for on a LUT-only map.
- **Timing.** Each chain bit is two tables, sum and carry, with a fast delay
  from the carry in and a slow one from the pins, taken from Yosys's
  `cells_sim.v`. A chain is one logic level and its carries have no routing
  delay. Static and simulated timing use the same numbers.

| 4x4 annealer      | LUTs  | CCU2C | LUT sites | fmax (our model) |
| ----------------- | ----- | ----- | --------- | ---------------- |
| D32, names kept   | 7,492 | 0     | 7,492     | 29.7 MHz         |
| D33, names kept   | 5,350 | 577   | 6,504     | 36.3 MHz         |
| D32, across names | 5,455 | 0     | 5,455     | 35.8 MHz         |
| D33, across names | 3,789 | 562   | 4,913     | 43.3 MHz         |
| Yosys 0.72        | 4,948 | 1,084 | 7,116     |                  |

LUT sites are LUTs plus two for each `CCU2C`. Yosys keeps 576 flops here and
this mapper 320 (D31), so part of the difference is logic D31 removed.

Yosys proves both netlists equal to the source, using its own `CCU2C`, and
refutes a copy of each with one LUT inverted. `OWF_CCU2` is proved equal to
that cell for five pairs of tables. Not placed and routed.

## D34 — Data that misses the edge altogether is a setup violation (2026-12-28)

The timed simulator (D26) reported a setup violation only when D moved in the
190 ps before the edge. On a path slower than that D moves after the edge, so
nothing was reported and the flop kept the old value. A clock sweep of the
demo counter went quiet at 85% of its minimum period.

At a capturing edge the simulator now also asks what D would be if everything
launched before that edge had arrived. `settled.ts` keeps that value for every
net by evaluating the network without delays, from the values the registers
and inputs were last given. If D differs, the edge is a setup violation and
the register, or what the block RAM reads or writes, goes to X. The reported
skew is negative: how long after the edge the data came.

- **"Before the edge"** compares causes, not arrival times. A change goes back
  to the input transition that set it off, so data and a divided clock
  launched by one edge are not late for each other, and an input that moves
  with or after the edge is due at the next one. Opposite edges of a clock get
  the half period they have.
- **No timing relation, one edge of grace.** An asynchronous reset, a register
  on another clock input, and any input of a design with several clock inputs
  may move just before an edge. What they reach is not checked at that edge,
  only at the one after. A real miss there goes unreported for one edge.
- **A late pulse is not reported.** If D is already right at the edge and only
  glitches later, the captured value is right.
- **Inputs count from when they move.** Static timing assumes they move with
  the edge, and `fmax` leaves them out when there is a register-to-register
  path. A slow input path can therefore be reported below `fmax`.
- **Combinational loops** have no settled value and are not checked.

The tests judge this from outside. Widening the setup window on a slow clock
finds the same slow arrivals with the old check alone; the two agree at every
clock of the sweeps. No definite register bit differs from the zero-delay
simulation. On a 128-flop design the simulator went from 78 to 91 ms.
