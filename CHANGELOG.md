# Changelog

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
