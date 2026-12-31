# owaveform — working agreements

## Non-negotiables

1. **The semantics test suite is the constitution.** Never merge with it red. Every
   language feature lands as: grammar tests + simulator unit tests + at least one
   differential test against Icarus Verilog (once Phase 2 lands).
2. **Icarus is the oracle.** When our simulator and `iverilog` disagree on a legal
   program in our supported subset, Icarus is right until proven otherwise (document
   exceptions in `docs/SEMANTICS.md`).
3. **Small PRs, one concern each.** Grammar changes never mixed with renderer changes.
4. **Keep the single-file build alive.** `pnpm build:single` must always emit a
   dependency-free `dist/waveform.html` (parser pre-generated, three.js inlined). This
   is the shareable demo and a regression anchor.
5. **Performance changes require benchmarks** (`pnpm bench`), recorded in the PR
   description.
6. **Document deviations from the LRM** in `docs/SEMANTICS.md` the moment they are made,
   not later.

## Commands

- `pnpm test` — all vitest suites (grammar, kernel, wave-view, app boot)
- `pnpm test:sem` — kernel semantics suite only
- `pnpm typecheck` — `tsc -b` across the workspace
- `pnpm lint` / `pnpm format` — prettier check / write
- `pnpm dev` — app dev server
- `pnpm build` — all packages
- `pnpm build:single` — standalone `dist/waveform.html`
- `pnpm diffuzz -n 100` — random differential fuzz vs Icarus (frozen corpus: `tools/diffuzz/corpus.json`, runs in `pnpm test`)
- `pnpm bench` — sim throughput + viewer geometry budgets (must stay under 16ms/frame)

## Layout

- `packages/grammar` — `verilog.pegjs` (source of truth) + peggy build + AST types.
  The generated parser (`src/generated/parser.js`) is not committed; it is produced by
  the `prepare` script on `pnpm install`.
- `packages/kernel` — simulation kernel, no DOM. The interpreted evaluator is the
  reference; the compiled one (D5, Phase 1) must match it in tests.
- `packages/vcd` — streaming VCD reader/writer, no DOM.
- `packages/wave-view` — three.js viewer as a framework-free embeddable component.
- `packages/synth` — word netlist, optimize passes, ECP5 techmap, STA, timed gate sim.
- `packages/project` — multi-file project compiler, manifests, bundles, and CLI.
- `packages/fpga` — WebHID CMSIS-DAP JTAG programmer and ECP5 logic-analyzer capture.
- `packages/app` — thin web shell over the packages.
- `docs/DECISIONS.md` — append-only decision log. `docs/SEMANTICS.md` — LRM deviations.
- `docs/waveform.html` is the frozen original prototype; don't edit it.

## Git

- Short commit messages. Never push to a remote without explicit authorization.
