# SEMANTICS.md — deviations from IEEE 1364

Every deliberate deviation from the LRM, recorded the moment it is made.
When our simulator and Icarus Verilog disagree on a legal program in the supported
subset, Icarus is right until proven otherwise (working agreement 2); exceptions are
documented here. The seed differential corpus lives in
`packages/kernel/test/icarus-diff.test.ts`.

## Value system

- **4-state simulation (D13, 2026-07-09).** Signals carry an x plane (`xmask`,
  value bits are 0 there) beside the value plane, at any width; all signals
  except SystemVerilog's 2-state types initialize to x and become definite on their first driven write. Operator rules follow
  IEEE 1364: bitwise dominance (`0&x=0`, `1|x=1`), x-poisoned
  arithmetic/relational equality, definite case equality (`===`), unknown
  `if`/`case`/loop conditions are not true (else/default runs), ternary under an
  unknown condition does the LRM bitwise branch merge. `==`/`!=` return x only
  when genuinely ambiguous (LRM 5.1.8): a bit pair definite on both sides that
  differs proves inequality — found by diffuzz x-mode seed 1038. Relationals
  (`<` etc.) stay pessimistic (any x → x); no x-mode mismatch has demanded
  interval refinement yet. Traces record
  `[time, value, xmask]` for signals up to 32 bits and
  `[time, low32Value, low32Xmask, wideValHex, wideXHex?]` (`'0x...'` hex strings)
  for signals wider than 32 bits, with a seeded t=0 entry per signal; the VCD
  writer emits `x` bits across the full width.
- **Single operator table (`ops.ts`, D24 Phase 4).** Every unary (`10`) and
  binary (`24`) operator is defined once on 4-state BigInt planes (`(v, x)`)
  with 2-state projections in `packages/kernel/src/ops.ts`, shared across
  elaboration-time constant evaluation (`constant.ts`), wide runtime evaluation
  (`wide.ts`), and synthesis constant folding (`synth/src/passes.ts`), and held
  in exhaustive 1–4 bit and boundary/random 31–33 bit parity with `eval.ts` and
  `compile.ts` (`packages/kernel/test/ops.test.ts`).
- **Deliberate 2-state islands** (D13 stage C / `F273`): memories remain
  2-state (uninitialized words read 0; whole-word and bit/part-slice writes
  fold x/z to 0 before storing or merging into the word). Pure self-contained function calls with all-definite arguments take
  a 2-state fast path; `void` functions, functions that read or write
  module/package variables or memories, functions declaring 4-state locals or
  x/z literals, and any function call passed an unknown (`x`/`z`) argument
  execute in 4-state (`make4StateFn`), so unknown arguments run the body
  normally (folding `x` to `0` only on 2-state inputs/locals) and writes to
  4-state module/package variables preserve their `x` plane.
- **`$display`/`$monitor` are x-aware** (Icarus-matched): fully-unknown decimal
  prints `x`, partially-unknown `X`; hex digits are `x`/`X` per nibble; binary
  is per-bit. `$monitor` retriggers on x-plane changes (x→0 prints even though
  the value plane is unchanged).
- **z folds to x inside expressions.** True z survives only through the D11
  z-lite path (continuous `assign` drivers and whole-signal procedural writes
  carrying `z` literals), so outside that path `=== 1'bz` and `=== 1'bx` are
  indistinguishable, a partial write turns existing `z` bits into `x`, and
  traces/VCD render z as x.
  zmask-only transitions with an unchanged value plane still don't appear in
  change lists (pre-existing D11 limitation).
- **Comb loops that stabilize at x settle silently** (`a = ~b; b = a` stays x
  forever), matching 4-state simulators; the loop guard still catches
  definite-valued oscillation.
- **Context-determined widths** (repaired 2026-12-16, ROADMAP stage 2; past 32
  bits since D22; unified with unsized-constant expansion in D24, 2026-12-19).
  Expressions follow IEEE 1364-2005 §5.4/5.5 extended with the five-level
  unsized-constant mode rule of Icarus default mode (`iverilog -g2005-sv`):
  each operand group — an assignment RHS with its LHS width, both sides of a
  comparison, a case subject with its items — evaluates at the group's width
  and signedness (signed only when _every_ operand is signed). Leaves
  sign-extend into a signed context and zero-extend otherwise; narrow contexts
  wrap before width-sensitive operators (`(a + b) >> 1` on 8-bit operands shifts
  the wrapped 8-bit sum). Division and modulus are signed in signed contexts
  (truncating, remainder keeps the dividend's sign). Directed differential tests
  live in `kernel/test/signed-width.test.ts`, `kernel/test/constant.test.ts`,
  `diffuzz/test/params-fuzz.test.ts`, and `diffuzz/test/mixed-fuzz.test.ts`;
  the diffuzz signed-mode corpus (s-seeds 2001–2100) and wide corpus (w-seeds,
  up to 130 bits) fuzz the calculus against Icarus. An operand group wider than
  32 bits evaluates with BigInt planes (`kernel/src/wide.ts`); narrow subtrees
  stay on the 32-bit path. `===`/`!==` evaluate both sides in the comparison
  context, like `==`, so a fill literal replicates to the other operand's width
  (F119).
- **Five-level unsized-constant width mode rule (D24, 2026-12-19)**: matching
  Icarus default mode (`iverilog -g2005-sv`, Option A), both constant folding
  (`kernel/src/constant.ts`) and runtime sizing (`kernel/src/eval.ts`,
  `wide.ts`, `compile.ts`) propagate a monotonic five-level mode
  `SIZED (0) < UNSIZED (1) < EXPAND (2) < LOSSLESS (3) < UPSIZE (4)`. Unsized
  decimals whose magnitude plus a zero sign bit needs at least 32 bits
  (`>= 2^30`), unsized based literals of 32+ bits, and unranged parameters
  derived from them raise their operand group to `LOSSLESS` (mixing signed and
  unsigned operands at `LOSSLESS` raises to `UPSIZE`, enforcing a 32-bit floor
  on non-boolean results). At `EXPAND` and above, `+`/`-` add 1 carry bit, `*`
  sums operand widths, and constant left shifts (`<<`, `<<<`) on unsized
  operands add the shift count; a constant shift on a `LOSSLESS` left operand
  in a `SIZED` context promotes the outer context to `EXPAND`.
- **Division/modulo by zero** yield `0` instead of x, at every width.
- **Selects outside the vector** read x and write nothing, as the LRM and
  Icarus have it; a signed index keeps its sign (`a[i]` with `i = -1` is
  outside), and a write through an unknown index does nothing. On the 2-state
  fast path for pure self-contained functions with definite inputs, an
  out-of-range bit-select on a local vector reads 0 where Icarus reads x on
  4-state locals (and writes to it are dropped); functions running on the
  4-state path (`F273`) read x on 4-state vectors and 0 on 2-state vectors.
  Out-of-range _memory_ reads return 0; out-of-range memory writes are ignored.
- **A vector may start at any index** (F154): `[8:1]`, `[63:32]` and
  `[5:-2]` name bits by the declared range in every select, on signals,
  ports, function arguments and results, and ranged parameters. The index is
  self-determined and the lowest index is subtracted from it at elaboration,
  so everything after that sees bit 0 as the lowest bit; netlists emit
  `[w-1:0]`. The viewer and the VCD writer show the declared range.
  Ascending ranges (`[0:7]`) are refused on signals; on a parameter they set
  the width, and selecting from it is refused. A name declared twice with
  different lowest indices is refused.
- **A signed `case` selector against unsigned items** is zero-extended, as the LRM
  says and Icarus 13 does. Icarus 12 sign-extends it.
- **Pinned oracle version (G0.1, 2026-12-20):** the differential suite is
  developed and pinned against **Icarus Verilog 13.0 (`v13_0`)**. Unsized signed
  based literals narrower than 32 bits with their MSB set (e.g. `'shff`) evaluate
  to `255` in `owaveform`, the LRM, and Icarus 13.0 (matching `'sh0ff`); Icarus
  12.0 and earlier sign-extend from digit width and evaluate `'shff` to `-1`.
  `tools/diffuzz/src/run.ts` rejects any other installed `iverilog` version by
  name.

## Scheduling (event-driven kernel, D2)

- Time wheel + delta cycles with a simplified stratified queue: **active region →
  NBA region → next delta**. No inactive (`#0`) or monitor regions.
- Behavioral processes are single-threaded: a process suspended at a `#n`, `#(expr)`,
  or `#param` delay control ignores its sensitivity triggers until it completes
  (LRM-conformant). A delay is its expression's value at the expression's own
  width, up to 64 bits, read unsigned (`x` or `z` yields `0`): `#(a + b)` of
  two 8-bit regs wraps at 256, and a 64-bit value is kept whole. As Icarus
  13.0 does, a negative constant waits 2^width - |n| ticks (a 32-bit `-2`
  waits 4294967294), and a negative signed run-time value is sign-extended
  to 64 bits first, so it never comes. Simulated time is a double: exact to
  2^53 ticks.
- Edge detection watches bit 0 of a whole-signal sensitivity item (`@(posedge clk)`)
  or the constant bit-select named in `@(posedge count[3])` / `@(negedge s[0])`,
  over the {0, 1, x} lattice (z counts as x): posedge = 0→1, 0→x, x→1; negedge
  mirrored (LRM Table 44).
- `always @(*)` infers its sensitivity from the statically collected read set,
  including signals read inside called functions and memory words (whole-memory
  sensitivity, not per-word; function-local static arrays are excluded from
  callers' read sets).
- **Deviation (`always @(*)` definite-assignment exclusion):** variables
  unconditionally assigned as a whole before being read in an `always @(*)`
  block (such as `for (i = 0; ...)` loop indices shared across multiple
  `always @(*)` blocks in the same module, or local scratch `reg`s assigned
  before use) are excluded from the inferred sensitivity list, following
  `always_comb` (IEEE 1800-2017 §9.2.2.2) and Icarus's loop-index handling
  rather than the literal IEEE 1364-2005 §9.7.5 rule. Note that when multiple
  independent `always @(*)` blocks in the same module share and write a
  module-level loop index in the same delta cycle, the final value of that
  index depends on active-region scheduling order (FIFO here vs. LIFO in
  Icarus, both legal under IEEE 1364 §11.4.1).
- **Deviation (F41):** an `always @(*)` that reads nothing (`always @(*) z = 4'd3;`)
  runs once at time 0 here, so `z` is 3. Icarus never triggers such a block (and
  warns), leaving `z` at x. The constant-block reading is kept on purpose: it is
  what generated and hand-written test code means.
- Continuous assigns are level-sensitive processes; `assign` order is not
  significant. Multiple drivers are not diagnosed — last write wins per event.
- **Wiring has its value from the start.** A declaration initialiser is not an
  event, and neither is its arrival on a net that only renames, selects from or
  inverts one signal: a port connection, `assign w = clk`, `.clk_n(~clk)`, a
  bit or part select, `!`, a reduction, a `buf` or `not` gate. These are
  settled before any process starts, so with `logic clk = 1;` in the testbench
  an `always @(posedge clk)` in the module under test does not run at time 0,
  as it does not in the testbench itself. Every other continuous assignment is
  first evaluated at time 0 and its change from x is an event. The standard
  leaves the order at time 0 open; this is Icarus's for every form above and
  for binary operators, `?:`, unary minus and concatenations. Two known
  differences, both the other way in Icarus 13.0: a copy that zero-extends
  (`wire [3:0] q = r;` with a 1-bit `r`) is an event there and not here, and
  a net driven by a sized constant (`assign w = 1'b1;`) is an event here and
  not there.
- **Combinational loop guard:** an active-region budget (100k wakeups) and delta
  budget (10k) per time step; on breach the sim warns (`combinational loop did not
settle…`) and moves on instead of hanging.
- **`#0` is treated as `#1`** (there is no inactive region to re-enter).
- `$finish`/`$stop` end the simulation at the current time step.

## Testbenches

- Any `initial` block or free-running `always #n …` puts the design in testbench
  mode: you drive clocks/resets yourself. `clk`/`clock` and `rst`/`reset`/`rst_n`/
  `resetn` are still auto-driven **if the testbench never writes them** (plan
  Phase 1: auto-clk/rst convenience).
- With no testbench at all, the Phase 0 implicit bench applies: clk toggles every
  time unit (posedge at odd times, one time unit per half-cycle), reset asserts for
  `resetCycles` (default 2) cycles, and every other top-level input counts cycles.
- A free-running `always` (no `@(...)`) must contain a nonzero `#n` delay (checked
  at elaboration, including through called tasks) and must advance simulated time
  on every iteration (checked at runtime).
- Testbenches without `$finish` stop at `maxTime` (default 10,000 time units) with a
  warning.
- `$time` is the raw time-unit counter; there is no `timescale` handling.

## System tasks

- `$display`/`$write` support `%d %h %x %b %o %c %s %t`, optional field
  widths (`%3d`), `%0` for minimal width, `%%` for a literal percent,
  and `\n`/`\t`. Padding is
  Icarus-matched: bare `%d` space-pads to the operand's maximal decimal
  width, `%h`/`%b`/`%o` zero-pad to the operand width, `%0…` strips to
  minimal, and a width with a leading zero (`%04d`, `%02h`) pads with
  zeros, after the sign of a negative decimal (`%05d` of -7 is
  `-0007`). Arguments the format string does not use print after it,
  each as a bare `%d` (F112). `%d`/`%0d` of a signed operand prints signed decimal
  (Icarus-matched). **`%t` stays minimal** (raw ticks, no `$timeformat`
  padding — deviation). String literals and `$sformatf(...)` are supported as
  `$display`/`$write`/`$monitor` arguments (`display-format.test.ts` holds all
  of this to Icarus byte-for-byte). `$write` currently emits a full line, like
  `$display`.
- `$monitor` prints at the end of any time step in which a monitored argument value
  changed; `$time` in the argument list formats but does not trigger (LRM §17.1.4).
  One active monitor set per `$monitor` call; `$monitoron/off` are not implemented.
- **Immediate assertions** (IEEE 1800-2017 16.3): `assert (e) pass; else fail;`,
  `assume` the same, and `cover (e) pass;`, as statements. Each is the `if` that
  says the same, so an x or z condition fails. A failed `assert` or `assume`
  with no `else` reports `$error: Assertion failed (line N)`, which is listed
  with the warnings like every `$error`, not on the console. **Deviation:** the
  deferred forms `assert #0 (e)` and `assert final (e)` are read as immediate
  ones, so a glitch in an `always_comb` reports where a deferred assertion
  would wait for the values to settle. Concurrent assertions (`assert
property`, sequences, properties) are refused by name.
- **Keyed assignment patterns** (IEEE 1800-2017 10.9): `'{default: e}`,
  `'{name: e}` on a packed struct and `'{index: e}` on a packed or unpacked
  array (or the bits of a vector), with `default` for whatever is not named. A
  default reaches the leaves: a member or element that is itself a struct or an
  array takes it as its own default. An index key is a constant. Refused by
  name: a member that does not exist, a member or index given twice, one left
  without a value when there is no default, an index outside the range, two
  defaults, and a keyed pattern on a packed union. A type as a key
  (`'{int: 0}`) is not supported: it is refused as a member or constant that
  does not exist. A pattern is keyed throughout or not at all. Icarus 13.0 does
  not read keyed patterns; they are tested against their positional spelling.
- **Attribute instances** (`(* keep *)`, `(* ram_style = "block" *)`) are read
  as white space wherever they stand and have no effect, in simulation and in
  synthesis.
- `$dumpfile`/`$dumpvars`/`$timeformat` are accepted and ignored. Unknown `$tasks`
  warn once and are ignored. `$display` inside functions is ignored.
- **`$countones`, `$onehot`, `$onehot0`, `$isunknown`** (IEEE 1800-2017 20.9)
  work at run time and in constants (`localparam`, a range). An x or z bit is
  never counted as a one. At run time each is written out in operators at
  elaboration (`$countones(v)` is a sum over `v`'s bits of `(((v >> i) & 1) ===
1)`), and synthesis, which does not take `===`, refuses them: write the adder tree by hand for a design that is to be
  synthesized.
- An unknown system **function** (one whose value is used: `fd = $fopen("out.txt")`,
  `$fgetc(fd)`) is refused by name, `unsupported system function: $fopen`, in
  both evaluators and whatever the width of its arguments. There is no file
  system here, so `$fopen` is refused and not faked.

## SystemVerilog (stage 1, 2026-12-18)

A first slice of SystemVerilog, held to Icarus (`-g2005-sv`) by unit
tests and a frozen diffuzz corpus (sv-seeds 3001-3100):

- **`logic` declarations** (including `input logic` / `output logic`
  ANSI ports): procedurally and continuously assignable alike; they
  lower to the kernel's `reg`, which already permits both. A
  consequence: the synthesis extern report flags an assign-driven
  `logic` as a reg.
- **`bit` and `int`**: 2-state — they read 0, never x, before any
  write, and every later write folds x and z to 0, as Icarus does
  (F118). `int` is 32-bit signed like `integer`, minus the x plane.
- **`always_ff @(edge ...)`**: an edge process; refused by name when
  the sensitivity list has no `posedge`/`negedge`. **`always_comb`**
  and **`always_latch`**: combinational processes with inferred
  sensitivity, evaluated once at t = 0 — the kernel's `@(*)` already
  did both, which matches the SystemVerilog rule (and differs from a
  strict Verilog `@(*)`, which would wait for a first change).
- **Fill literals `'0 '1 'x 'z`**: self-width 1, replicated across
  their context (LRM 5.7.1) — so `s == '1` compares against `s`'s own
  width, not 32 ones, and `w = '1` paints a 40-bit target end to end.
  `'x`/`'z` follow the value system above: full-width x/z in 4-state
  contexts, 0 in 2-state targets (`bit`/`byte`/`shortint`/`int`/`longint` and
  memories; synthesis refuses x/z literals except as don't-care patterns on
  the RHS of `==?`/`!=?`).
- Later stages below add typedefs, enums, packages, packed structs/unions,
  multi-dimensional packed arrays, casts, loops, and `++`/`--`; see
  "Language subset boundary" below for what still rejects at HEAD.

## SystemVerilog (stage 2, 2026-12-18)

Types join the surface, held to Icarus the same way (unit tests plus a
second frozen corpus, sv2-seeds 4001-4100, whose generator draws enum
FSMs and case qualifiers):

- **`typedef`** of a packed base (`typedef logic [7:0] byte_t;`) or an
  enum; a later `byte_t a, b;` resolves lexically against enclosing
  scopes' typedefs at elaboration — an unknown type name is an
  elaboration error that names it.
- **`enum`**, typedef'd or inline: every member becomes a lexical
  constant in the declaring scope (localparam-like, never overridable),
  counting up from 0
  unless a member states a value. A member takes the base type's width
  AND signedness (F120): `enum logic signed [2:0] {N = -2}` makes N a
  3-bit signed constant that compares and prints as −2, an unranged
  `logic`/`bit` base makes 1-bit members, and an enum with no base is
  SV's default, `int` — 32-bit signed 2-state. Members and parameters
  share one declaration-ordered list, so a `localparam` may use a
  member declared above it. Members work anywhere a constant does,
  including range expressions (`logic [W16-1:0]`). SV's strong enum
  typing is NOT checked: we accept any assignment Icarus would demand
  a cast for, so the fuzzer only generates member-typed assignments.
- **`unique` / `unique0` / `priority`** case qualifiers: parsed and
  carried on the AST, simulated as a plain `case` — the runtime
  violation checks are a stated boundary, not an emulated one.
  The same qualifiers on an `if` (`unique if`, `unique0 if`, `priority if`)
  are accepted and simulated as a plain `if`; they are not carried on the AST,
  so synthesis sees a plain `if` too.
- **Contextual keywords** (F121): the SystemVerilog words `logic`,
  `bit`, `int`, `typedef`, `enum`, `unique`, `unique0` and `priority`
  stay legal as identifiers, because they are ordinary names in
  Verilog-2001/2005 (`reg [1:0] priority;` parses and runs). The
  keyword reading wins wherever both could apply, so this accepts a
  superset of both standards — Icarus in SV mode would reject
  `reg unique;`, we do not. A PORT may be named `bit` or `logic`
  (`module m(input bit, output y)`): the word reads as a type only
  when a range, `signed`, or a name follows, in a port list and in an
  old-style declaration (`input bit;`) alike (F128).
- **Process self-triggering** (F117, F129): a process's own
  blocking writes do not re-wake it while it runs — clocked blocks
  included (`always @(posedge a)` that clears and re-raises `a` runs
  once, as in Icarus), and continuations after a `#` delay — the block is not
  waiting at its `@(*)` during execution, so in Verilog it never sees
  its own changes. The default-then-update idiom
  (`z = 0; z = z | a;`) settles at the updated value; the loop budget
  still catches genuine comb loops between blocks, and when it trips,
  the drained blocks stay wakeable (both halves of F117's freeze).

## SystemVerilog RTL & testbench expansion (Tiers 1–5, 2026-12-21)

Held to Icarus Verilog 13.0 (`-g2012`) in both compiled and interpreted modes — including a 50-seed synthesizable SystemVerilog-2012 corpus (`sv3-seeds` 5001–5050) verified across RTL, word-level netlist, optimization passes, and ECP5 `LUT4`/`TRELLIS_FF` technology mapping:

- **2-state integer types & signing**: `byte` (8b), `shortint` (16b), `int` (32b), and `longint` (64b) default to `signed` and accept `unsigned`; `bit`/`logic`/`reg`/`wire`/`integer` accept `signed` or `unsigned`.
- **Typed parameters, `parameter type`, and casts**: `parameter int W = 8`, `localparam state_t S = IDLE`, and `parameter type T = shortint` (overridable via `#(.T(pkt_t))`); static casts (`T'(e)`, `int'(e)`), width casts (`W'(e)`, `(W+1)'(e)` preserving operand signedness), and sign casts (`signed'(e)`, `unsigned'(e)`).
- **Preprocessor & system functions**: function-like macros with default arguments, comments in formal/actual arguments, multi-line calls, nested calls, `` `" `` stringification, and ` ` `token pasting, plus` `elsif ``, `$clog2` (constant and runtime/synthesizable), `$bits(type_or_expr)`, array query functions (`$left`, `$right`, `$low`, `$high`, `$increment`, `$size`, `$dimensions`, `$unpacked_dimensions`), `$sformatf`, string literal packing, and `$info`/`$warning`/`$error`/`$fatal`.
- **Operators, procedural control flow & connections**: wildcard equality (`==?`, `!=?` with asymmetric RHS `x`/`z`/`?` don't-cares; synthesizable for constant or 2-state RHS), compound assignments (`+=`..`>>>=`, evaluating dynamic LHS indices once), `++`/`--` statements and `for` steps, inline typed `for (int i = 0; ...)` loops, `do..while`, `forever`, `break`, `continue`, early `return`, `function void` + `void'(fn())`, `automatic` vs. static function locals, default/omitted subroutine arguments, named procedural blocks (`begin : lbl ... end : lbl`) with block-local declarations isolated per module instance and generate scope, end-labels, inline `@(event)` and `wait(cond)` controls, and `.port` / `.*` port connection shorthands.
- **Packed aggregates, multi-dimensional packed arrays & assignment patterns (`D27`)**: `struct packed (signed|unsigned)?` (MSB-first member packing; `twoState` iff every member is `twoState`), `union packed (signed|unsigned)?` (equal-width overlaid members; width mismatches refused by name), multi-dimensional packed arrays (`logic [3:0][7:0]`, ascending `[0:2][7:0]`, and `word_t [1:0]`), chained `.member` and `[idx]`/`[msb:lsb]`/`[base +: w]` projections on RHS and LHS, and positional/replicated assignment patterns (`'{e0, e1, ...}`, `'{N{...}}`) across packed structs/arrays/vectors and 1D/2D unpacked arrays (`int rom [4] = '{10, 20, 30, 40};`). Unpacked `struct`/`union` declarations are refused by name.
- **Packages, imports & `::` scope resolution (`D28`)**: `package name; ... endpackage (: name)?` containing `parameter`/`localparam`, `typedef`, `enum`, packed `struct`/`union`/arrays, `function`, `task`, package variables, and package-to-package `import`s; explicit `pkg::sym` resolution across constants, types, static casts (`pkg::type_t'(e)`), `$bits(pkg::type_t)`, functions, tasks, and package variables; and `import pkg::sym;` / `import pkg::*;` in `$unit`, package, module header (`module m import pkg::*; #(...) (...);`), module body, and procedural block scopes (with lexical shadowing, explicit-over-wildcard disambiguation, and IEEE 1800-2012 §26.3 lazy ambiguity diagnosis on colliding wildcard imports). Contextual SV keywords (`byte`, `shortint`, `longint`, `unsigned`, `type`, `void`, `do`, `return`, `break`, `continue`, `struct`, `union`, `packed`, `package`, `endpackage`, `import`) remain legal identifiers in Verilog-2001 code (`F121`/`F128`).
- **SystemVerilog synthesis lowering (`D29`)**: `@owaveform/synth` lowers procedural `always_comb` / `always @(*)` blocks (`if`/`else`, `case` with `unique`/`unique0`/`priority` or exhaustive constant arms, static `for` unrolling up to `1,024` iterations with runtime-conditional `break`/`continue`, block-local temporaries, default-then-override dynamic bit/slice/member writes, compound ops, LHS concatenations, and split multi-block struct/vector combinational drivers), refuses inferred latches per bit by signal name and refuses `always_latch`, inlines pure combinational module and package functions (including nested calls, early `return`, and statement-level `void` helper calls while refusing recursion and stateful static locals), and lowers static `for` loops, LHS concatenations, and constant/dynamic slice/struct-field NBAs inside `always_ff` / `@(edge clk)` (plus LHS concatenations on continuous `assign`).

## Language subset boundary (rejected today; deferred)

Replication, `generate`, `signed`, `$signed`/`$unsigned`, `<<<`, `**`,
`for`/`while`/`do..while`/`repeat`/`forever` loops, `integer` and SV 2-state
integer declarations, indexed part-selects, multi-dimensional packed arrays,
packed `struct`/`union`, positional/replicated assignment patterns, 1D/2D
unpacked memories, left-hand concatenations (`{a, b} = expr` and
`assign {c, s} = ...`), gate primitives (`and`, `nand`, `or`, `nor`, `xor`,
`xnor`, `not`, `buf`), static `task` declarations and calls (with
`input`/`output`/`inout` ports, default input values, local declarations, and
`#n`/`@`/`wait` timing controls; `automatic` tasks are refused by name),
`automatic` and static functions (including `function void` and block-local
variables), named procedural blocks (`begin : blk`), constant bit-select
sensitivity (`@(posedge count[3])`), `.port`/`.*` connections, and hierarchical
references (including indexed generate scopes) are supported.

- **`foreach (a[i, j]) stmt`** is read as the nest of `for` loops that says the
  same, one for each index named, each from its dimension's left bound to its
  right bound (`$left`, `$low`, `$high`, `$increment`), over unpacked and
  packed dimensions. An index left out (`foreach (a[, j])`) is not looped
  over. The array is named by a plain identifier: a hierarchical name or a
  struct member is not read.
- **`inside`** (`e inside {a, [lo:hi]}`) is read as the expression that says the
  same, `(e ==? a) || (e >= lo && e <= hi)`: a value's x and z bits are
  don't-cares, and the result is 1 if any member matches, otherwise x if a
  comparison was x, otherwise 0. `e` is evaluated once for each comparison.
  **`case (e) inside`** is the chain of `if (e inside {...})` that says the
  same, arms in the order written, `default` last wherever it is written; a
  `unique`/`priority` in front is accepted and not checked. Not read: `$` as a
  bound, an array as a member of the set, and `casez`/`casex ... inside`. Icarus
  13.0 reads neither form; they are tested against their written-out spelling.
- **Function `output` and `inout` arguments** (IEEE 1800-2017 13.4): a
  function with one is kept as a static task, and a value it returns leaves
  through one more output, written after the others. So it is called as a
  statement (`sq(3, r);`) or as the whole right-hand side of a blocking
  assignment (`d = divmod(17, 5, rem);`). Refused, with the function named: a
  call inside a larger expression (`1 + f(a, r)`, a condition, a
  non-blocking or continuous assignment), a call that drops the returned
  value, and a `function automatic` that calls itself or declares an unpacked
  array (an `automatic` one that does neither runs as the same static task,
  with its outputs and locals set fresh at the start of each call, which is
  all `automatic` means for a function that is never live twice). The old
  port style (`output o;` in the
  body) does not parse. Icarus 13.0 refuses these functions outright, so the
  tests hold them to the same program written as tasks.
- **Whole unpacked arrays** (IEEE 1800-2017 7.6): `b = a`, `b <= a`,
  `b = a[1:2]` (a constant slice, in the declared direction), `a == b`,
  `a != b`, `a === b`, `a !== b` and `sel ? a : b` between one-dimensional
  arrays of the same size are expanded into their elements at elaboration.
  `==` is the AND of the element comparisons and `!=` the OR. Refused, by
  name: sizes that differ, a slice outside the array or against its
  direction. Not yet: a slice as the target (`b[0:1] = a`), a declaration
  initialised from an array (`int b [3] = a;`), a continuous assignment,
  arrays as arguments, and two-dimensional arrays. Icarus 13.0 refuses all of
  these forms, so the tests hold them to the same program written out
  element by element.
- **Interfaces** (IEEE 1800-2017 25, first slice): `interface ... endinterface`
  is a module marked as an interface, so its signals, parameters, ports,
  processes, functions and tasks are a module's. A module takes one as a
  port, `module m (bus_if b);`, and inside it the port is another name for
  the instance connected to it: `b.data`, `b.send(x)` and `@(posedge b.clk)`
  are hierarchical references into that instance. A port can be passed on to
  an instance below, and connected by position, by name or with `.*`.
  Refused, by name: a connection that is not a bare name of an instance of
  that interface, an interface instance declared after the instance it is
  connected to, an interface as the top, and a module with an interface port
  as the top. A `modport` names a view of the interface: a port written
  `bus_if.m b`, or connected as `.b(bus.m)`, reaches only the members
  modport `m` lists (the interface's parameters always), tasks and functions
  only when listed with `import`, and may not drive a member listed as
  `input`, by any assignment, task output or port connection; reading an
  `output` is allowed, as it is for a port. A port passed on keeps its
  modport, and naming a different one below is refused. The directions add
  nothing to a legal design. Not read: modport expressions (`.name(expr)`),
  `export`, task prototypes and clocking blocks in a modport. Not yet:
  `virtual interface`, the generic `interface` port, arrays of interface instances, and synthesis of a module
  with an interface port. `interface` is read as the keyword only where a
  description starts, so a Verilog source that uses it as a name still
  parses. Icarus 13.0 runs interfaces but not interface ports; the tests
  hold those to the same design with the ports written as absolute
  hierarchical names.
- **System tasks inside a function**: the ones that print (`$display`,
  `$write`, `$info`, `$warning`, `$error`) run, and format the function's
  arguments and locals. A function that prints is interpreted, not compiled.
  The others are ignored inside a function: `$finish`, `$stop` and `$fatal`
  (they would end the run from the middle of an expression), and `$monitor`
  and `$strobe`. All of them are ignored when the function is run in a
  constant, at elaboration. Two things to know: a `z` bit in an argument prints
  as `x` (function arguments carry no `z`); and a function in a continuous
  assignment is first evaluated at time 0 before the `initial` blocks run, so it
  prints once with the values of that moment (Icarus runs the `initial` blocks
  first; the standard leaves the order open).
- **Constant functions**: a function called in a constant expression (a
  parameter's value, a range, a generate bound) is run at elaboration, on
  constants. It may be declared after the line that calls it, in the module, an
  enclosing generate block or a package. Read: blocking assignments to the
  function's own variables (whole, a bit or a part), `if`, `case`, `for`,
  `while`, `do`-`while`, `repeat`, `break`, `continue`, `return`, calls to other
  constant functions and to itself, default arguments. A 4-state variable starts
  as x. System tasks in it are ignored (13.4.3). Refused, with the function
  named: reading or writing anything but its own variables and the parameters
  in scope where it is declared; `casez`/`casex`; arrays, structs and enums as
  its variables; more than 1,000,000 statements; calls more than 64 deep. A
  `case` compares its subject with each label by `===`, pair by pair.
- **Generate constructs** may be written with or without `generate ...
endgenerate`: a `for`, `if` or `case` among module items is a generate
  construct, and the tree is the same either way. A generate `case` is read as
  the chain of `if`s that says the same: arms in the order written, each value
  compared with `===`, `default` last wherever it is written. Two `default`
  arms are refused.

What still rejects at HEAD:

- `real`, UDPs (`primitive`), `specify`, `automatic` tasks, unpacked
  `struct`/`union`, `modport`, `inside`, `'{default: ...}` keyed
  patterns, OOP (`class`), SVA (`property`/`assert property`), intra-assignment
  delays (`a = #5 b`), `defparam`.
- `inout` ports must connect to plain signal identifiers (aliased to one net);
  slices and expressions on `inout` connections are rejected.
- **Tristate resolution**: continuous `assign` drivers on nets up to 1024 bits
  (including `inout` ports and wide `>32`-bit buses) and procedural whole-signal
  assignments carrying `z` literals (`reg <= 64'bz`) preserve a `z` plane and
  resolve per bit (`z` floats, opposing `0`/`1` resolves to `x`).
- **`$random` / `$random(seed)`**: deterministic 32-bit signed Marsaglia LCG
  (`s = 69069 * (s == 0 ? 259341593 : s) + 1`, updating a signal/local `seed`
  argument in place), identical across compiled and interpreted modes. Its
  exact sequence differs from Icarus Verilog's floating-point `rtl_dist_uniform`
  scaling.
- **Bit/part-selects on memory words**: constant and dynamic bit-selects,
  part-selects (`[msb:lsb]`), and indexed part-selects (`[base +: w]` /
  `[base -: w]`) are supported on 1D and 2D memory words for both reads and
  standalone writes (with X dynamic offsets acting as a no-op on writes);
  partial memory-word slices inside LHS concatenations (`{a, m[i][0]}`) remain
  refused. Two selects on a 1D vector (`v[7:4][1]`) and part-selects with
  reversed bounds are refused.
- Part-select widths (`+:` / `-:`) and `part` `[msb:lsb]` bounds must be constant
  after parameter folding.
- Mixed edge and level sensitivity (`@(posedge clk or a)`) is rejected.
- Functions remain combinational (no `#` delays, `@` event controls, `wait`,
  task calls, or non-blocking assignments).

## Elaboration

- **Two-pass lexical & hierarchical elaboration (`F160`, `F162`)**:
  - **Pass 1** constructs the full module-instance and `generate`-block scope
    tree (`LexScope`), evaluates parameters, `localparam`s, `enum` members,
    and `generate` constructs, and declares all ports, signals, 1D/2D memories,
    and function headers across the entire hierarchy.
  - **Pass 2** elaborates function bodies, declaration initializers,
    continuous assignments, behavioral processes, port connections, and
    hierarchical names against the completed scope tree. Forward and
    cross-sibling hierarchical paths (`u_fwd.y`, `u_fwd.K`, `loop[2].tap`,
    `loop[1].uc.y`, `blk.fn(x)`, `top.blk.s`) resolve regardless of source
    order.
- **Lexical `generate` scopes (`F160`)**: every `generate if` branch and
  `generate for` iteration owns a distinct lexical child scope. Labeled blocks
  use their `: label` (`blk.sig`, `loop[k].sig`); unlabeled constructs use
  IEEE 1364-2005 §12.4.3 per-scope construct numbering (`genblk1.sig`,
  `genblk2[k].sig`, where bare `else if` shares the construct index and
  explicit `else begin if (...) end` nests). `localparam`, `typedef`, `enum`,
  `genvar`, signals, memories, and functions declared inside a generate block
  shadow outer declarations lexically up to the enclosing module boundary, while
  flattened runtime names carry the dotted scope prefix (`loop[0].tap`).
- **Single BigInt `Constant` & parameter storage (`D24`)**: every parameter,
  `localparam`, `enum` member, and `genvar` is stored as one
  `{ bits: bigint, width, signed, sized }` entry (`kernel/src/constant.ts`),
  backed by `kernel/src/ops.ts`.
  - `localparam` (and `parameter` inside `generate`) is not overridable;
    positional overrides fill module-level `parameter`s in declaration order.
  - **Ranged parameters** (`parameter [msb:lsb] P = e`) evaluate `e` starting
    at `SIZED` in `max(rangeWidth, exprWidth)` using `e`'s signedness, mask to
    `rangeWidth`, take `signed` from the declaration (`false` unless declared
    `signed`), and record `sized = true` (F35, F37, F42).
  - **Unranged parameters** (`parameter P = e`) evaluate `e` starting at
    `EXPAND`. If the resulting mode is `< LOSSLESS`, `P` keeps the computed
    width and `sized = true` (preserving `+`/`-`/`*` carries across narrow
    operands while cutting carries under `~` and shifts, F38). If the mode is
    `LOSSLESS` or `UPSIZE`, `P` trims to the minimal signed/zero-sign bit
    width needed to represent the value, pads to at least 32 bits, and records
    `sized = false` so downstream constant and runtime expressions continue to
    widen without 32-bit truncation (`F157`, `F159`).
  - Reduction `~&`, `~|` and `~^`/`^~` are single prefix operators that
    return one bit, in any context.
- Port connections become continuous assigns (inputs: parent→child; outputs:
  child→parent, and the parent side must be a signal or bit/part-select;
  `inout`: aliased to a plain parent signal).
  Unconnected inputs stay x (or 0 for 2-state types); unconnected outputs float
  locally.
- Undeclared simple identifiers not found in any enclosing lexical scope up to
  the module boundary become implicit 1-bit wires in the current scope. A later
  declaration may widen a port; conflicting widths are not diagnosed
  (widest-so-far wins).
- `casez`/`casex` follow IEEE 1364 §9.5.1, matching Icarus 13.0: `z`/`?` bits
  (and `x` bits under `casex`) in a literal case item are don't-cares, and those
  bits sign-extend when the case context is signed. `casez` also treats `z` bits
  of a z-transparent subject (signal, select, concat, or `z` literal) as
  don't-cares; `casex` treats subject `x` and `z` bits as don't-cares. A
  non-literal case item compares exactly. `x` in a `casez` subject is not a
  don't-care. Because `z` folds to `x` inside expressions (D11), a `casez`
  subject that is not z-transparent — including a function argument that arrived
  as `z` — sees `x` and does not treat those bits as don't-cares.

## Execution modes (D5)

- Since D13 the datapath (assignment RHS, conditions, case subjects/items) always
  evaluates through the interpreted dual-plane evaluator (`eval4` / `evalBig`) in
  both modes.
- Default mode still compiles pure ≤32-bit function bodies and index/monitor/display
  expressions to JS closures (`new Function`); `interpret: true` interprets those
  too, >32-bit functions run via the BigInt interpreter, and `void` /
  side-effecting / 4-state functions or calls with unknown (`x`/`z`) arguments
  dispatch through the 4-state function interpreter (`make4StateFn`, `F273`)
  in both modes. The evaluators must agree — enforced by exhaustive/random
  parity tests (`ops.test.ts`) and by running the differential corpora in both
  modes.
- Statement-level process compilation is future work (D8, plan §7.5).

## VCD import (Phase 2)

- x and z value bits land in the change entry's xmask and render red in the
  viewer (z is not distinguished from x on import); signals that ever carried
  x/z are additionally flagged (`sawXZ`) in the app status line. Short vector
  values left-extend per the VCD spec (`bZ` on an 8-bit var is all-z; leading
  0/1 extends with 0). Vectors up to 4,096 bits (`MAX_VCD_WIDTH`) keep their low
  32 bits at `entry[1..2]` and their full `'0x...'` hex value and xmask planes at
  `entry[3..4]`; only vectors wider than 4,096 bits keep their low 4,096 bits and
  are flagged in `truncated`.
- Real-valued (`$var real`) signals are skipped.
- Time is displayed in raw VCD ticks; `$timescale` is parsed and shown but not yet
  used to scale the axis (Phase 3).
- Non-monotonic timestamps clamp to the current time with a warning; changes at
  one timestamp coalesce to the final value.

## CPU-milestone additions (2026-07-08)

- **Preprocessor**: object-like and function-like `` `define `` macros (with default arguments, `\` line continuations, comments in formal and actual argument lists, multi-line macro invocations preserving source line numbers, nested invocations, `` `" `` stringification, and ` ` `token pasting);` `include `` resolves via callback (`@owaveform/project` resolves project headers; the single-buffer editor skips unresolved includes with a warning); `` `ifdef/ifndef/elsif/else/endif `, on a line of their own or in the middle of one (IEEE 1800-2017 22.6: the directive and the branches not taken become spaces, so what is kept stays at its line and column; a directive inside a string or a comment is text; a `define`directive ends the scan, since its text runs to the end of the line);` `timescale `` stripped (time stays raw units). `parse()` itself also skips
`` `timescale `, ` `default_nettype ``, `` `celldefine `and` `resetall `` lines, so a
  source that bypasses the preprocessor still parses.
- **Initializers**: `reg x = 0;`, `integer i = 0;` and `output reg q = 0` run once,
  in order, before any process exists, so they are not edges. On a net
  (`wire w = a;`) the same syntax is a continuous assign.
- **Signedness**: `signed` declarations and `integer` (32-bit signed reg).
  Comparisons are signed only when _both_ operands are signed (LRM); plain decimal
  literals are signed, based literals unsigned unless `'s` is given. `>>>` is
  arithmetic when its left operand is signed and the context is signed. A
  `signed` memory's element reads are signed operands that extend by their
  context, like every other signed leaf.
- **Wide memories**: words may be any width up to the signal limit (refused
  until D22).
- **Wide signals (>32 bits)** are ordinary operands in every construct (D22):
  arithmetic, conditions, cases, selects, ports, memories, function arguments
  and results. Multiple or tristate drivers on one are refused. Constants and
  runtime expressions share the five-level mode rule (`D24`): a whole-signal
  assignment evaluates at the larger of the target's width and the expression's
  mode-sized width, then cuts to the target (`F47`, `F49`, `F52`); `>>` is
  logical on the masked bits; `>>>` is arithmetic only when the context is
  signed; a sized literal keeps its declared width (`40'h0` is 40 bits) and
  sign-extends only in a signed context; `?:` conditions and shift counts are
  self-determined; and an unsized decimal of `2^30` or more enters `LOSSLESS`
  mode with enough bits to hold its non-negative magnitude plus a zero sign bit
  (33 bits for `3000000000`, 65 for `2^63`, `F66`, `F75`, `F113`). A `$display`
  argument is self-determined and prints the full magnitude (`3000000000 * 5`
  prints `15000000000`), and an unranged `LOSSLESS` parameter keeps its trimmed
  width (`>= 32`) and sign in derived parameters and runtime expressions
  (`F125`, `F127`, `F132`, `F157`, `F159`). A `generate` condition tests every
  bit of its value (`40'h100000000` and `4294967296` are true, `F127`).
  Synthesis supports signals and datapaths up to `1,024` bits (`MAX_SYNTH_WIDTH`),
  refuses memories wider than `32` bits per word (`DP16KD` data-width limit), and
  refuses a `2^31+` unsized decimal (`SynthError`, `F126`): size the literal
  instead. Traces (`sim.changes`, VCD import/export, and Gate Timing) and the
  viewer carry all bits (up to `1,024` bits in synthesis/simulation and `4,096`
  bits in VCD), recording `[time, low32Value, low32Xmask, wideValHex, wideXHex?]`
  with JSON-safe `'0x...'` hex strings for signals wider than 32 bits.
- **Known differences from upstream Icarus bugs**:
  1. Shift-count expressions wider than 32 bits: `owaveform` uses the unsigned
     shift count directly; Icarus pads `<<`/`<<<` width by `+65536`.
  2. Bare `generate if (P)` where `P` is wider than 63 bits: `owaveform` tests
     all bits (`bits !== 0n`); Icarus truncates `P` to 63 bits (`as_long()`).
  3. Shifting a `LOSSLESS` unsized constant left by a runtime variable:
     `owaveform` evaluates at the operand width cleanly; Icarus aborts in
     `expr_synth.cc:106` on continuous assigns and truncates to 32 bits in
     procedural blocks.
  4. `enum` declarations inside `generate` blocks: `owaveform` scopes them per
     generate block/iteration; Icarus `ivl` segfaults.
  5. `%h` on an all-`x` vector whose width is not a multiple of 4: `owaveform`
     prints lowercase `x` consistently; Icarus prints lowercase `x` on a bare
     signal (`u27`) and uppercase `X` on the top nibble of an expression
     (`u27 * 1'b1`).
  6. `repeat (c)` when `c` contains unknown (`x`/`z`) bits: `owaveform` executes
     `0` iterations per IEEE 1364-2005 §9.7.3; Icarus 13 hangs instead of
     treating an unknown count as zero.
  7. Signed exponentiation `b ** e` wider than 32 bits with base `-1` and a
     negative odd exponent (`reg signed [39:0] b = -1; reg signed [7:0] e = -3; b ** e`):
     `owaveform` yields `-1` per IEEE 1364-2005 Table 5-6 (matching 32-bit mode),
     whereas Icarus 13 yields `0` above 32 bits.
- **Indexed part-selects** `[base +: w]` / `[base -: w]`: width constant, base may
  be dynamic (reads, blocking/non-blocking writes, functions).
- **Tristate (Z-plane lite)**: whole-signal continuous assigns evaluate a (value,
  zmask) pair; z originates from x/z literals (left-extended per LRM) and
  propagates through ids, selects, ternary branches, and concats — any other
  operator folds z bits to 0. Nets with multiple whole-signal drivers resolve
  per-bit (driven beats z; driven-vs-driven conflicts: last driver wins, no x).
  Since D13 the x plane rides beside the z-lite plane through resolution.
  Procedural assigns store z literals as x (see Value system). `===`/`!==`
  compare value plus the merged x/z pattern. `inout` ports alias both sides to
  one net and must connect to plain identifiers.
- **First-write edges** (D11) are subsumed by D13 x-init: `initial reset_n = 0`
  async-resets because the real x→0 transition is a negedge, exactly like Icarus.
- **for/integer**: runtime loops execute with a 1M-iteration guard (supporting inline typed headers `for (int i = 0; ...)` and `++`/`--`/compound steps; synthesis statically unrolls constant-bounded `for` loops up to `1,024` iterations).
