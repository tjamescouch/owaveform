# WAVE/FORM — Product Plan

**Audience:** Claude Code, executing over ~4 weeks of sessions.
**Input artifact:** `waveform.html` — a working single-file prototype containing a peggy grammar for a Verilog subset, a two-phase cycle-based simulator, and a three.js waveform viewer. All three layers have passing headless tests (see Appendix B for the harness pattern; reproduce it in the repo before changing anything). And the peggy grammar vile verilog.pegjs

---

## 1. Product definition

**What this is:** a browser-native Verilog simulator and waveform viewer. Paste or load RTL, simulate it instantly with zero install, inspect waveforms with real logic-analyzer ergonomics. Secondarily: a standalone waveform viewer for VCD files produced by any simulator, and a set of npm packages (parser, sim kernel, wave-view component) usable independently.

**What this is not (v1):** not a synthesis tool, not a linter, not SystemVerilog-complete, not a replacement for Verilator on million-gate designs. The honest pitch is "the fastest path from RTL idea to waveform on a screen," aimed at education, interview prep, quick experiments, and embedding in docs/blogs.

**Positioning check (do this in week 1, ~1 hour):** survey EDA Playground, hdlbits, iverilog+GTKWave, DigitalJS, and any WASM Verilator ports. The differentiation thesis is: no server round-trip, no install, viewer quality above GTKWave, embeddable. If the survey contradicts this, flag it in `DECISIONS.md` rather than silently proceeding.

**Working name** `owaveform` (repo: `tjamescouch/owaveform` or similar). Naming is the owner's call; use the placeholder consistently so a rename is one `sed`.

---

## 2. Non-negotiable working agreements

1. **The semantics test suite is the constitution.** Never merge with it red. Every language feature lands as: grammar tests + simulator unit tests + at least one differential test against Icarus Verilog (once Phase 2 lands).
2. **Icarus is the oracle.** When our simulator and `iverilog` disagree on a legal program in our supported subset, Icarus is right until proven otherwise (document exceptions in `SEMANTICS.md`).
3. **Small PRs, one concern each.** Grammar changes never mixed with renderer changes.
4. **Keep the single-file build alive.** `pnpm build:single` must always emit a dependency-free `waveform.html` (parser pre-generated, three.js inlined or vendored). This is the shareable demo and a regression anchor.
5. **Performance changes require benchmarks** (`pnpm bench`), recorded in the PR description.
6. **Document deviations from the LRM** in `SEMANTICS.md` the moment they are made, not later.

---

## 3. Architecture target

pnpm workspace monorepo, TypeScript throughout, Vite + vitest.

```
owaveform/
  packages/
    grammar/        # verilog.pegjs (source of truth) + peggy build step + AST types
    kernel/         # event-driven simulation kernel (no DOM)
    compile/        # AST -> elaborated design -> compiled JS evaluators
    vcd/            # VCD reader/writer (streaming)
    wave-view/      # three.js viewer as a framework-free embeddable component
    app/            # the web app (thin shell over the packages)
  tools/
    diffuzz/        # random RTL generator + iverilog differential runner
    bench/          # perf benchmarks (sim throughput, render frame time)
  docs/
  SEMANTICS.md      # every deviation from IEEE 1364, with rationale
  DECISIONS.md      # architecture decision log (append-only)
  CLAUDE.md         # working agreements (section 2) + commands
```

**Decision log seed (write these into `DECISIONS.md` day 1 so they aren't relitigated):**

- **D1 — Parser:** peggy grammar remains the source of truth; parser generated at build time, committed output not required. Rationale: grammar readability is a feature; runtime peggy dependency is not.
- **D2 — Kernel:** migrate from the prototype's fixed half-cycle loop to a proper **event-driven kernel** (time wheel + delta cycles) in Phase 1. Rationale: `initial` blocks, `#` delays, multiple clocks, and Icarus-comparable semantics all require it; retrofitting later is costlier than doing it second.
- **D3 — Value representation:** stay **2-state** through v1, but move values to a width-aware representation now: `Uint32Array` word vectors keyed by signal, supporting widths > 32. Reserve the layout for a second "X/Z plane" array so 4-state is an additive change (v2), not a rewrite.
- **D4 — Traces:** change-lists, not dense samples: per-signal `(time, value)` pair arrays in typed storage. Rationale: memory scales with activity, maps 1:1 to VCD, and is the natural geometry input for the renderer.
- **D5 — Execution:** compile elaborated processes to JS closures (`new Function`) instead of tree-walking. Expect ~10–50× sim throughput. Keep the tree-walking evaluator as a `--interpret` fallback and as the reference implementation in tests (compiled vs. interpreted must agree — free differential testing).
- **D6 — Renderer:** keep three.js (r150+, modules). The prototype's approach (batched line geometry + HTML overlay labels) is sound; productionize rather than replace.

---

## 4. Phase plan

### Phase 0 — Extraction (days 1–2)

Turn the single file into the monorepo without changing behavior.

- Scaffold workspace, TS config, vitest, ESLint/Prettier, GitHub Actions CI (lint, typecheck, test, build, build:single).
- Split prototype into `grammar/`, `kernel/` (initially the existing cycle-based sim, unchanged), `wave-view/`, `app/`.
- Port the three existing test layers to vitest: grammar cases, simulator semantics (counter/gray/tick/NBA-ordering, rst_n, BCD part-select, comb-loop guard), and the headless DOM/THREE-stubbed e2e boot test.
- CI must pass; `build:single` must reproduce a working standalone HTML.

**Done when:** demo behaves identically to the prototype; CI green; a stranger can `pnpm i && pnpm dev`.

### Phase 1 — Real simulator (week 1)

The event-driven kernel and the language features that make real RTL parse.

Kernel (D2):

- Time wheel + delta cycles; NBA region distinct from active region (IEEE 1364 stratified event queue, simplified: active → NBA → next delta).
- Sensitivity: edge lists and `always @(*)` / `@(a or b)` combinational sensitivity (infer `@(*)` from read set).
- `initial` blocks with `#n` delays and blocking assigns — this replaces the prototype's hardcoded clk/rst driver. Ship a default testbench template; keep auto-clk/rst as a convenience when no `initial` block drives them.
- Compiled evaluators (D5) with interpreted reference kept in tests.

Language (grammar + elaboration), in priority order:

1. `parameter` / `localparam` + parameter override on instantiation
2. `case` / `casez` / `casex` (casex with 2-state semantics documented)
3. **Module instantiation + hierarchy** (named and positional ports; flatten at elaboration; hierarchical names `top.u0.q` in the trace)
4. `always @(*)`, `wire`/`reg` arrays as memories (`reg [7:0] mem [0:255]`), indexed reads/writes
5. `function` (combinational, single return) — defer `task`
6. `$display`/`$monitor`/`$finish` (console pane in the app), `$time`
7. Defer: `generate`, `signed` arithmetic, `real`, gates/UDPs, `specify`. Log each deferral in `SEMANTICS.md`.

**Done when:** a parameterized, hierarchical design (e.g., N-stage pipelined multiplier built from a `stage` module, plus a small FSM with `case`) simulates with an `initial` testbench, and all Phase 0 tests still pass on the new kernel.

### Phase 2 — Oracle and interchange (week 2)

This is the quality flywheel; do not skip it to build features.

- **VCD writer** (streaming) and **VCD reader** (streaming, handles GTKWave/Icarus/Verilator output; tolerate real-world quirks). Viewer must open a 100 MB VCD without loading it fully into memory — chunked parse into change-lists, lazily materialized per visible signal.
- **Differential fuzzing (`tools/diffuzz`):** random program generator constrained to the supported subset → run under Icarus (in CI via apt) and under our kernel → compare VCDs event-for-event on sampled signals. Start with ~200 seeded cases committed as regression corpus; run N random cases per CI night. Every mismatch becomes a minimized committed test.
- Wire Icarus into CI. Local dev without Icarus should still run the committed corpus against recorded golden VCDs.
- App: "Open VCD" flow — the viewer is now useful to people who never use our simulator.

**Done when:** 1,000 consecutive random programs produce matching traces or documented-and-justified diffs; a Verilator-produced VCD from a real project opens and scrolls at 60 fps.

### Phase 3 — Viewer as a product (week 3)

The prototype viewer's ergonomics, made industrial.

- **Scale:** virtualized lanes (render only visible), LOD for zoomed-out traces (min/max binning per pixel column so dense activity reads as solid bands, like a real LA), geometry rebuilt incrementally from change-lists. Budget: 1M transitions, 500 signals, 60 fps pan/zoom on an M-series laptop.
- **Navigation:** signal search/filter, hierarchical tree from dotted names, drag-reorder, groups with collapse, per-signal radix (hex/dec/bin/signed/ASCII) and color; multiple named markers with a Δ table; keyboard: arrows pan, +/- zoom, `n`/`p` jump to next/previous transition of the selected signal (the single most-used GTKWave feature).
- **Sessions:** save/restore signal order, radices, markers, zoom as a sidecar JSON; **shareable URLs** with source compressed into the fragment (`lz-string`) for designs under ~30 KB.
- **Editor:** CodeMirror 6 with Verilog highlighting, inline parse-error squiggles from peggy locations, and error → line navigation. Replace the `<textarea>`.
- Accessibility pass: keyboard-complete operation, visible focus, reduced-motion respected, gutter readable at 200% zoom.

**Done when:** the perf budget holds under `pnpm bench`; a GTKWave user can transfer their habits in five minutes.

### Phase 4 — Release (week 4)

- Publish `@owaveform/grammar`, `@owaveform/kernel`, `@owaveform/vcd`, `@owaveform/wave-view` to npm with API docs and an embedding example (wave-view fed by a VCD URL — the "waveforms in a blog post" use case).
- Static deploy (GitHub Pages or Cloudflare Pages) + PWA manifest for offline use.
- Docs site: quickstart, supported-subset reference generated from `SEMANTICS.md`, examples gallery (counter, UART TX, FIFO with almost-full, simple pipelined CPU fetch stage — each one loadable in one click).
- README with demo GIF; LICENSE (owner's call — default MIT); CONTRIBUTING with the section-2 agreements; issue templates.
- Cut `v0.1.0`, tag, changelog.

**Done when:** a cold visitor goes from landing page to edited-and-simulated example in under 60 seconds, and `npm i @owaveform/kernel` runs a sim in Node with ten lines of code.

---

## 5. Stretch backlog (post-v0.1, do not start early)

- 4-state values (the X/Z plane reserved by D3), X-propagation, red X rendering in the viewer.
- **JS testbench API** (cocotb-style): `await clk.rise(); dut.duty.set(7); expect(dut.pwm)...` — this is the genuinely differentiating feature for the education market and deserves its own design doc first.
- SystemVerilog conveniences: `logic`, `always_ff`/`always_comb`, `typedef enum` (enum names in the owaveform gutter are a beloved feature).
- FST format support; WASM build of the kernel for embedding outside JS runtimes.
- Cursor-linked source↔wave cross-probing (click a signal, highlight its driver in the editor).

## 6. Risks

- **Scope creep in language coverage** is the project-killer. The subset boundary is enforced by `SEMANTICS.md` plus the diffuzz corpus; features outside it wait for v2 no matter how small they look. (`generate` looks small. It is not.)
- **Event-kernel semantics bugs** are subtle and silent; that's precisely why Phase 2 precedes Phase 3. If timeline pressure forces a cut, cut viewer features, never the oracle.
- **Renderer text/labels** at scale: HTML overlay labels are fine to ~1–2k visible; the LOD work must gate label generation by pixel width (the prototype already does this — keep the pattern).
- **Memory on long traces:** change-lists (D4) mostly solve this; the failure mode is dense clocks. Consider storing clocks implicitly (period + phase) rather than as change-lists if benchmarks demand it.

---

## Appendix A — Suggested `CLAUDE.md` contents

Section 2 verbatim, plus: `pnpm test` (all), `pnpm test:sem` (semantics only), `pnpm diffuzz -n 100`, `pnpm bench`, `pnpm build:single`. Note that the interpreted evaluator is the reference and the compiled one must match it in tests.

## Appendix B — Prototype test harness (port, don't discard)

The prototype validated: (1) grammar acceptance cases including NBA-vs-`<=` ambiguity, else-if chains, part-select LHS, `rst_n` async reset, concat/reduction, non-ANSI ports, block comments; (2) semantic invariants — gray-code comb correctness, tick timing at `count[3:0]==15`, state advancing on the edge _after_ tick (NBA ordering), BCD digit rollover capping at 9, comb-loop guard firing on `a=~b; b=a`; (3) a headless boot test running the full app scripts against DOM/THREE stubs. All three layers become vitest suites in Phase 0. The DOM-stub e2e trick (universal element factory + minimal THREE classes) is cheap and catches integration breaks — keep it alongside any future Playwright tests, not replaced by them.
