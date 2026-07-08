# SEMANTICS.md — deviations from IEEE 1364

Every deliberate deviation from the LRM, recorded the moment it is made.
When our simulator and Icarus Verilog disagree on a legal program in the supported
subset, Icarus is right until proven otherwise; exceptions are documented here.

## Value system

- **2-state simulation.** No X/Z propagation. `x`/`z`/`?` digits in literals are read
  as `0`. (D3 reserves an X/Z plane for v2.)
- **32-bit evaluation.** All expressions evaluate in 32-bit unsigned arithmetic and are
  masked to the LHS width on assignment and at sized literals / selects. Widths > 32
  are not yet supported.
- **Unsigned only.** No `signed` arithmetic; relational and division operators are
  unsigned.
- **Division/modulo by zero** yield `0` instead of X.
- **Shifts ≥ 32** yield `0`.

## Scheduling (Phase 0 cycle-based kernel — replaced in Phase 1, see D2)

- Sequential `always` blocks fire on `posedge`/`negedge` of listed signals only; there
  is no `always @(*)` yet.
- Non-blocking assigns are shadow-committed after all triggered blocks run (single NBA
  region per edge); blocking assigns take effect immediately, in order.
- Continuous assigns settle to a fixpoint each half-cycle with a 64-iteration guard.
  A non-converging combinational loop produces a warning, not an error, and values may
  be wrong.
- **Testbench is implicit:** `clk`/`clock` toggles automatically each half-cycle;
  `rst`/`reset` (active-high) or `rst_n`/`resetn` (active-low) is asserted for
  `resetCycles` (default 2) then released; every other input port counts cycles
  (`value = cycle & mask`). There are no `initial` blocks or `#` delays yet.
- Time is measured in half-cycle steps; traces sample once at t=0 and twice per cycle.

## Language subset boundary (deferred, not misparsed — the grammar rejects these)

- `parameter`/`localparam`, `case`/`casez`/`casex`, module instantiation/hierarchy,
  memories (`reg [7:0] m [0:255]`), `function`/`task`, `$display`/`$time` system tasks
  (all scheduled for Phase 1).
- Replication `{N{...}}`, `generate`, `signed`, `real`, gates/UDPs, `specify`, delays
  (`#n`), `initial` blocks, event control inside statements.
- Sensitivity lists accept only edge-qualified signals (`posedge`/`negedge`); plain
  signal or `@(*)` combinational sensitivity is Phase 1.
- Numeric literals: widths come from the literal prefix; unsized literals are 32 bits.
  Based literals accept `_` separators; decimal digit strings only for `'d`.

## Elaboration quirks (prototype-inherited; revisit in Phase 1)

- Undeclared identifiers referenced in expressions are implicitly declared as 1-bit
  wires (the LRM's implicit-net rule, applied loosely — no `default_nettype` control).
- Port/declaration merging: a later declaration can widen a port; conflicting widths
  are not diagnosed (last wide declaration wins).
- Multiple drivers are not diagnosed; continuous assigns are applied in source order
  within each settle iteration.
