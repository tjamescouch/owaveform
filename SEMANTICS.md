# SEMANTICS.md — deviations from IEEE 1364

Every deliberate deviation from the LRM, recorded the moment it is made.
When our simulator and Icarus Verilog disagree on a legal program in the supported
subset, Icarus is right until proven otherwise (working agreement 2); exceptions are
documented here. The seed differential corpus lives in
`packages/kernel/test/icarus-diff.test.ts`.

## Value system

- **2-state simulation.** No X/Z propagation. `x`/`z`/`?` digits in literals read as
  `0` for value purposes; their bit positions are retained as don't-care masks used
  only by `casez`/`casex` item constants. (D3 reserves an X/Z plane for v2.)
- **All signals initialize to 0**, not X. An `always @(posedge rst)` still resets at
  t=0 when the testbench (or the auto-driver) raises rst there, because 0→1 is a
  posedge; under Icarus the equivalent X→1 transition is also a posedge, so the two
  agree in practice. Designs that _read_ an uninitialized reg before writing it will
  differ from 4-state simulators — initialize regs in an `initial` block.
- **32-bit evaluation.** All expressions evaluate in 32-bit unsigned arithmetic and
  are masked to the LHS width on assignment and at sized literals / selects. Signal
  widths > 32 are rejected at elaboration.
- **Unsigned only.** No `signed` arithmetic; relationals and division are unsigned.
- **Division/modulo by zero** yield `0` instead of X. **Shifts ≥ 32** yield `0`.
- **Out-of-range bit selects** use JavaScript shift semantics (count mod 32) instead
  of returning X. Out-of-range _memory_ reads return 0; out-of-range memory writes
  are ignored.

## Scheduling (event-driven kernel, D2)

- Time wheel + delta cycles with a simplified stratified queue: **active region →
  NBA region → next delta**. No inactive (`#0`) or monitor regions.
- Behavioral processes are single-threaded: a process suspended at a `#n` delay
  ignores its sensitivity triggers until it completes (LRM-conformant).
- Edge detection is on the LSB of the watched signal (LRM edge semantics, 2-state).
- `always @(*)` infers its sensitivity from the statically collected read set,
  including signals read inside called functions and memory words (whole-memory
  sensitivity, not per-word).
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

- `$display`/`$write` support `%d %0d %h %x %b %t` and `\n`/`\t`. **`%d` is not
  width-padded** (Icarus pads to the operand's decimal width) — use `%0d` in
  differential tests. `$write` currently emits a full line, like `$display`.
- `$monitor` prints at the end of any time step in which a monitored argument value
  changed; `$time` in the argument list formats but does not trigger (LRM §17.1.4).
  One active monitor set per `$monitor` call; `$monitoron/off` are not implemented.
- `$dumpfile`/`$dumpvars`/`$timeformat` are accepted and ignored. Unknown `$tasks`
  warn once and are ignored. `$display` inside functions is ignored.

## Language subset boundary (grammar rejects these; deferred)

- Replication `{N{…}}`, `generate`, `signed`, `real`, gates/UDPs, `specify`,
  `task`, `for`/`while`/`repeat`/`forever` loops, `wait`, event control inside
  statements (`@(posedge clk)` mid-block), intra-assignment delays (`a = #5 b`),
  `defparam`, `integer`/`time` variable declarations, variable part-selects
  (`a[i +: 8]`).
- `inout` ports parse but are rejected at elaboration.
- Part-selects on memories are rejected (read a word, then select).
- Part-select bounds must be constant after parameter folding.
- Mixed edge and level sensitivity (`@(posedge clk or a)`) is rejected.
- Functions: locals are the inputs and the return name only (no local regs), no
  recursion, single return value; bodies are combinational (no delays, no NBA).

## Elaboration

- Hierarchy is flattened; instance signals get dotted names (`u0.q`) in traces.
- Parameters fold to 32-bit constants at elaboration; `localparam` is not
  overridable; positional overrides fill `parameter`s in declaration order.
- Port connections become continuous assigns (inputs: parent→child; outputs:
  child→parent, and the parent side must be a signal or bit/part-select).
  Unconnected inputs stay 0; unconnected outputs float locally.
- Undeclared identifiers become implicit 1-bit wires (loose implicit-net rule; no
  `default_nettype` control). A later declaration may widen a port; conflicting
  widths are not diagnosed (widest-so-far wins).
- `casez`/`casex` don't-care masks come only from literal constants in case items;
  a non-literal case item compares exactly.

## Execution modes (D5)

- Default: expressions and function bodies compile to JS closures (`new Function`).
- `interpret: true` runs the tree-walking reference evaluator. The two must agree —
  enforced by agreement tests and by running the differential corpus in both modes.
- Statement-level process compilation is future work (D8).

## VCD import (Phase 2)

- x/z value bits read as 0; affected signals are flagged (`sawXZ`) and surfaced in
  the app status line. Vectors wider than 32 bits keep their low 32 bits and are
  flagged as truncated.
- Real-valued (`$var real`) signals are skipped.
- Time is displayed in raw VCD ticks; `$timescale` is parsed and shown but not yet
  used to scale the axis (Phase 3).
- Non-monotonic timestamps clamp to the current time with a warning; changes at
  one timestamp coalesce to the final value.

## CPU-milestone additions (2026-07-08)

- **Preprocessor**: object-like `` `define `` only (no function-like macros);
  `` `include `` resolves via callback (the app skips it with a warning — paste all
  files into one buffer, defines apply globally); `` `ifdef/ifndef/else/endif ``;
  `` `timescale `` stripped (time stays raw units).
- **Signedness**: `signed` declarations and `integer` (32-bit signed reg).
  Comparisons are signed only when _both_ operands are signed (LRM); plain decimal
  literals are signed, based literals unsigned. `>>>` is arithmetic when its left
  operand is signed. Everything else stays unsigned 32-bit arithmetic.
- **Wide signals (>32 bits, up to 1024)**: word-array storage, bit/part/indexed
  selects and whole-signal constant assigns only — using a wide signal as a plain
  operand is an elaboration/runtime error. Traces and the viewer carry the low 32
  bits.
- **Indexed part-selects** `[base +: w]` / `[base -: w]`: width constant, base may
  be dynamic (reads, blocking/non-blocking writes, functions).
- **Tristate (Z-plane lite)**: whole-signal continuous assigns evaluate a (value,
  zmask) pair; z originates from x/z literals (left-extended per LRM) and
  propagates through ids, selects, ternary branches, and concats — any other
  operator folds z bits to 0. Nets with multiple whole-signal drivers resolve
  per-bit (driven beats z; driven-vs-driven conflicts: last driver wins, no x).
  Procedural assigns fold z to 0 (e.g. a `default: C = 16'bz` case arm writes 0).
  `===`/`!==` compare value plus z/x pattern. `inout` ports alias both sides to
  one net and must connect to plain identifiers.
- **First-write edges**: the first driven write to a signal fires edge listeners
  under the 4-state x→value rule (x→0 negedge, x→1 posedge) even when the 2-state
  value doesn't change — so `initial reset_n = 0` async-resets exactly like Icarus.
- **for/integer**: loops execute with a 1M-iteration guard; only
  `for (i = a; cond; i = expr)` form.
