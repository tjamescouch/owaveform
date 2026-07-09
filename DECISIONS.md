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
