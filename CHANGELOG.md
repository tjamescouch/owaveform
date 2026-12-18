# Changelog

## Unreleased

- **npm**: the five library packages (`@owaveform/grammar`, `kernel`,
  `synth`, `vcd`, `wave-view`) build real ESM JS + declarations into
  `dist/` and carry publish metadata (v0.1.0, `publishConfig` pointing
  at dist, files whitelists); a packed kernel+grammar pair runs a
  simulation from plain node.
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
