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
  `[time, value, xmask]` with a seeded t=0 entry per signal; the VCD writer emits
  `x` bits.
- **Deliberate 2-state islands**, each folding x pessimistically (D13 stage C
  shrinks this list): function bodies (an x argument returns all-x without
  executing the body), memories (uninitialized words read 0; an x-valued write stores the value plane).
- **`$display`/`$monitor` are x-aware** (Icarus-matched): fully-unknown decimal
  prints `x`, partially-unknown `X`; hex digits are `x`/`X` per nibble; binary
  is per-bit. `$monitor` retriggers on x-plane changes (x→0 prints even though
  the value plane is unchanged).
- **z folds to x inside expressions.** True z survives only through the D11
  z-lite path (whole-signal continuous assigns and their z-transparent shapes),
  so outside that path `=== 1'bz` and `=== 1'bx` are indistinguishable, a
  procedural assignment of a z literal stores x, and traces/VCD render z as x.
  zmask-only transitions with an unchanged value plane still don't appear in
  change lists (pre-existing D11 limitation).
- **Comb loops that stabilize at x settle silently** (`a = ~b; b = a` stays x
  forever), matching 4-state simulators; the loop guard still catches
  definite-valued oscillation.
- **Context-determined widths** (repaired 2026-12-16, ROADMAP stage 2; past 32
  bits since D22; the deviation was found while building `packages/synth`
  stage 1). Expressions follow IEEE 1364-2005 §5.4/5.5: each operand group —
  an assignment RHS with its LHS width, both sides of a comparison, a case
  subject with its items — evaluates at the group's width (the max of the
  self-determined widths involved) and the group's signedness (signed only
  when _every_ operand is signed). Leaves sign-extend into a signed context
  and zero-extend otherwise; narrow contexts wrap before width-sensitive
  operators (`(a + b) >> 1` on 8-bit operands shifts the wrapped 8-bit sum).
  Division and modulus are signed in signed contexts (truncating, remainder
  keeps the dividend's sign). Directed differential tests live in
  `kernel/test/signed-width.test.ts`; the diffuzz signed-mode corpus
  (s-seeds 2001–2100) fuzzes the calculus against Icarus, and the wide corpus (w-seeds) does
  so at widths up to 130 bits, comparing every bit. An operand group wider
  than 32 bits evaluates with BigInt planes (`kernel/src/wide.ts`); narrow
  subtrees stay on the 32-bit path. `===`/`!==` evaluate both sides in the
  comparison context, like `==` — the larger of the two self-widths — so a
  fill literal replicates to the other operand's width (F119).
- **Division/modulo by zero** yield `0` instead of x, at every width.
- **Selects outside the vector** read x and write nothing, as the LRM and
  Icarus have it; a signed index keeps its sign (`a[i]` with `i = -1` is
  outside), and a write through an unknown index does nothing. Function
  bodies are 2-state: there a bit outside the vector reads 0 where Icarus
  reads x, and a write to it is dropped. Out-of-range _memory_ reads return
  0; out-of-range memory writes are ignored.
- **A vector may start at any index** (F154): `[8:1]`, `[63:32]` and
  `[5:-2]` name bits by the declared range in every select, on signals,
  ports, function arguments and results, and ranged parameters. The index is
  self-determined and the lowest index is subtracted from it at elaboration,
  so everything after that sees bit 0 as the lowest bit; netlists emit
  `[w-1:0]`. The viewer and the VCD writer show the declared range.
  Ascending ranges (`[0:7]`) are refused on signals; on a parameter they set
  the width, and selecting from it is refused. A name declared twice with
  different lowest indices is refused.
- **Unsized decimals in a sum or product**: Icarus evaluates `a - 1278332734` one
  bit (a product: more) wider than the LRM's context, so a `%`, `/` or `>>` of it
  can differ. owaveform follows the LRM. Sized literals agree.
- **A signed `case` selector against unsigned items** is zero-extended, as the LRM
  says and Icarus 13 does. Icarus 12 sign-extends it.

## Scheduling (event-driven kernel, D2)

- Time wheel + delta cycles with a simplified stratified queue: **active region →
  NBA region → next delta**. No inactive (`#0`) or monitor regions.
- Behavioral processes are single-threaded: a process suspended at a `#n` delay
  ignores its sensitivity triggers until it completes (LRM-conformant).
- Edge detection is on the LSB of the watched signal over the {0, 1, x} lattice
  (z counts as x): posedge = 0→1, 0→x, x→1; negedge mirrored (LRM Table 44).
- `always @(*)` infers its sensitivity from the statically collected read set,
  including signals read inside called functions and memory words (whole-memory
  sensitivity, not per-word).
- **Deviation (F41):** an `always @(*)` that reads nothing (`always @(*) z = 4'd3;`)
  runs once at time 0 here, so `z` is 3. Icarus never triggers such a block (and
  warns), leaving `z` at x. The constant-block reading is kept on purpose: it is
  what generated and hand-written test code means.
- Continuous assigns are level-sensitive processes; `assign` order is not
  significant. Multiple drivers are not diagnosed — last write wins per event.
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
- A free-running `always` must start with a nonzero `#n` (checked at elaboration).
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
  padding — deviation). String literals as `$display` arguments are still
  rejected by the grammar (`display-format.test.ts` holds all of this to
  Icarus byte-for-byte). `$write` currently emits a full line, like
  `$display`.
- `$monitor` prints at the end of any time step in which a monitored argument value
  changed; `$time` in the argument list formats but does not trigger (LRM §17.1.4).
  One active monitor set per `$monitor` call; `$monitoron/off` are not implemented.
- `$dumpfile`/`$dumpvars`/`$timeformat` are accepted and ignored. Unknown `$tasks`
  warn once and are ignored. `$display` inside functions is ignored.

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
  contexts, 0 in the 2-state paths (wide targets, synthesis refuses).
- Everything else SystemVerilog (struct, interfaces, packages,
  `case inside`, `++`, ...) still rejects; see the boundary below.

## SystemVerilog (stage 2, 2026-12-18)

Types join the surface, held to Icarus the same way (unit tests plus a
second frozen corpus, sv2-seeds 4001-4100, whose generator draws enum
FSMs and case qualifiers):

- **`typedef`** of a packed base (`typedef logic [7:0] byte_t;`) or an
  enum; a later `byte_t a, b;` resolves against the module's typedefs
  at elaboration — an unknown type name is an elaboration error that
  names it.
- **`enum`**, typedef'd or inline: every member becomes a module
  constant (localparam-like, never overridable), counting up from 0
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

## Language subset boundary (rejected today; deferred)

An outside behavioural review (2026-12-18) re-measured this boundary;
the list below is what actually rejects at HEAD. Replication,
`generate`, `signed`, `for` loops, `integer` declarations, indexed
part-selects and 2-D arrays, once listed here, are supported now.

- `real`, gates/UDPs, `specify`, `task`, named blocks,
  `while`/`repeat`/`forever` loops, `wait`, event control inside
  statements (`repeat (n) @(posedge clk)` and friends), intra-assignment
  delays (`a = #5 b`), `defparam`.
- `$signed`/`$unsigned`, the power operator `**`, `<<<` as an operator,
  concatenation on the left-hand side, string literals as expression
  arguments.

- Rejections surface as raw parser errors today; friendlier
  "`task` is not supported yet" messages are on the roadmap.
- `inout` ports parse but are rejected at elaboration.
- Selecting from a memory word (`m[i][3:0]`, read or written) is refused by
  name: read the word into a signal, then select. So are two selects on a
  vector (`v[7:4][1]`) and part-selects with reversed bounds.
- Part-select bounds must be constant after parameter folding.
- Mixed edge and level sensitivity (`@(posedge clk or a)`) is rejected.
- Functions: locals are the inputs and the return name only (no local regs), no
  recursion, single return value; bodies are combinational (no delays, no NBA).

## Elaboration

- Hierarchy is flattened; instance signals get dotted names (`u0.q`) in traces.
- Parameters fold to 32-bit constants at elaboration; `localparam` is not
  overridable; positional overrides fill `parameter`s in declaration order.
  A parameter's declared range sets its width and makes it unsigned unless
  it is declared `signed`, and
  that width is seen by constant expressions. A value or override
  evaluates in a 32-bit context when it has no declared range and a
  `+`, `-` or `*` carries to its top through `?:` branches, the bitwise
  operators, `/` or `%` (so sums over narrow parameters keep their
  carry, also inside `A ? A+B : B` and `(A+B) | A`; shifts and `~` cut
  the carry off, F38). A ranged parameter never takes the 32-bit
  context: `[7:0] P = (A+B) / 8'd2` drops the carry before dividing,
  as in Icarus (F42). Every other
  expression runs at the larger of its own width and the declared range
  width, then extends by its own sign — so on an unranged parameter
  `~8'h0F` is 240 and `-8'd1` is 255, while `[15:0] INV = ~A` with
  8-bit A is 65335 and `[11:0] K = -8'd1` is 4095, as in Icarus (F35,
  F37).
  Reduction `~&`, `~|` and `~^`/`^~` are single prefix operators that
  return one bit, in any context.
- Port connections become continuous assigns (inputs: parent→child; outputs:
  child→parent, and the parent side must be a signal or bit/part-select).
  Unconnected inputs stay 0; unconnected outputs float locally.
- Undeclared identifiers become implicit 1-bit wires (loose implicit-net rule; no
  `default_nettype` control). A later declaration may widen a port; conflicting
  widths are not diagnosed (widest-so-far wins).
- `casez`/`casex` don't-care masks come only from literal constants in case items;
  a non-literal case item compares exactly.

## Execution modes (D5)

- Since D13 the datapath (assignment RHS, conditions, case subjects/items) always
  evaluates through the interpreted dual-plane evaluator (`eval4`) in both modes.
- Default mode still compiles function bodies and index/monitor/display
  expressions to JS closures (`new Function`); `interpret: true` interprets those
  too. The two must agree — enforced by agreement tests and by running the
  differential corpus in both modes.
- Statement-level process compilation is future work (D8, plan §7.5).

## VCD import (Phase 2)

- x and z value bits land in the change entry's xmask and render red in the
  viewer (z is not distinguished from x on import); signals that ever carried
  x/z are additionally flagged (`sawXZ`) in the app status line. Short vector
  values left-extend per the VCD spec (`bZ` on an 8-bit var is all-z; leading
  0/1 extends with 0). Vectors wider than 32 bits keep their low 32 bits and
  are flagged as truncated.
- Real-valued (`$var real`) signals are skipped.
- Time is displayed in raw VCD ticks; `$timescale` is parsed and shown but not yet
  used to scale the axis (Phase 3).
- Non-monotonic timestamps clamp to the current time with a warning; changes at
  one timestamp coalesce to the final value.

## CPU-milestone additions (2026-07-08)

- **Preprocessor**: object-like `` `define `` only (no function-like macros);
  `` `include `` resolves via callback (the app skips it with a warning — paste all
  files into one buffer, defines apply globally); `` `ifdef/ifndef/else/endif ``;
  `` `timescale `` stripped (time stays raw units). `parse()` itself also skips
  `` `timescale ``, `` `default_nettype ``, `` `celldefine `` and `` `resetall `` lines, so a
  source that bypasses the preprocessor still parses.
- **Initializers**: `reg x = 0;`, `integer i = 0;` and `output reg q = 0` run once,
  in order, before any process exists, so they are not edges. On a net
  (`wire w = a;`) the same syntax is a continuous assign.
- **Signedness**: `signed` declarations and `integer` (32-bit signed reg).
  Comparisons are signed only when _both_ operands are signed (LRM); plain decimal
  literals are signed, based literals unsigned. `>>>` is arithmetic when its left
  operand is signed and the context is signed. A `signed` memory's element reads
  are signed operands that extend by their context, like every other signed leaf
  (see the context-determined width entry above, updated 2026-12-16).
- **Wide memories**: words may be any width up to the signal limit (refused
  until D22).
- **Wide signals (>32 bits)** are ordinary operands in every construct (D22):
  arithmetic, conditions, cases, selects, ports, memories, function arguments
  and results. Multiple or tristate drivers on one are refused. Constants follow
  the same rules; a whole-signal constant assign
  evaluates at the LARGER of the target's width and the expression's own
  width, then cuts to the target, fixed-width as Icarus does (F47, F49,
  F52): every intermediate is cut to that context width (a carry does
  not survive into a shift, but a 64-bit operand keeps its high bits in
  a 40-bit assignment until the final cut), `>>` is logical on the
  masked bits, `>>>` is arithmetic only when the whole expression is
  signed, a literal of any width keeps its DECLARED width (`40'h0` is 40
  bits, not two words) and sign-extends from it only when the whole
  expression is signed (`b = 8'shff` fills every word; `32'shffffffff +
64'h0` does not), `?:` conditions and shift counts are evaluated at
  their own width (`(4'd15 + 4'd1)` tests and shifts as 0), and an
  unsized decimal of 2147483648 or more is a SIGNED literal just wide
  enough to hold its value with a zero sign bit (33 bits for
  3000000000, 65 for 2^63): the value stays positive -- 2^63
  zero-extends, `3000000000 >>> 32` is 0 -- while negative values
  beside it keep their sign, so `s > -2147483648` is `s > -2^31` and
  `-5 % 3000000000` is `-5` (F66, F75). Any RUN-TIME expression holding
  such a literal also takes the wide path (F113): the 33-bit literal
  widens the whole expression, as Icarus does, so `3000000000 > 5` is
  true, `3000000000 / 2` is 1500000000 and `s < 3000000000` holds for any signed 32-bit `s` — a 32-bit ASSIGNMENT still truncates the final
  value, like Icarus. A $display argument is self-determined and prints
  the full magnitude (`3000000000 * 5` prints 15000000000), and an
  unsized parameter keeps its value's own width and sign (`localparam
P = 3000000000 + 5` is the positive 3000000005). Covers sized and wide unsized literals,
  `~`, unary `-`, `+ - * / % & | ^ ^~`, comparisons, constant shifts,
  `?:`, nested concatenation and replication, and ranged parameters
  wider than 32 bits. Known deviation: a constant multiply whose
  unsized-decimal operand makes the product overflow the context width
  folds context-dependently in Icarus (one subexpression, three
  contexts, three answers when probed); owaveform cuts it at the
  context width like every other operator. Sized multiplies agree
  everywhere tested. The wide path also covers (F125, F127): values
  DERIVED from a 2^31+ parameter (`localparam DIV = FREQ / BAUD`,
  generate conditions, signal ranges, instance overrides reaching
  child-derived params); `if`/`for` conditions, `&&`/`||`, reductions,
  `===`/`!==` and case items (a 32-bit subject never aliases a 33-bit
  item); part selects, memory reads and function results beside a 2^31+
  decimal (resolved in place at their self width); and `%h` of a
  negated 2^31+ decimal, which wraps at the operand's own width
  (`-3000000000` prints `14d2fa200`). A constant built only from unsized
  decimals is held in as few bits as its value needs, with a sign bit, as
  Icarus folds it: `%h` of `-4294967296` is the 33-bit `100000000`; a
  parameter of that kind is never narrower than 32 bits and keeps its sign
  in what is derived from it (`1000000000 - FREQ` is negative, F132). A
  `generate` condition tests every bit of its value, so 4294967296 is
  true (F127). Division by zero evaluates at 32
  bits and zero-extends; a function whose body holds a 2^31+ decimal
  runs interpreted instead of compiled (F124). Synthesis REFUSES a
  2^31+ unsized decimal (`SynthError`, F126): cut to 32 bits it would
  make wrong logic for signed compares; size the literal instead.
  Traces and the viewer carry the low 32 bits.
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
- **for/integer**: loops execute with a 1M-iteration guard; only
  `for (i = a; cond; i = expr)` form.
