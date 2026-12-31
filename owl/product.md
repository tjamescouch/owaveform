# owaveform

browser-native four-state verilog and systemverilog simulator, ecp5 technology-mapping synthesizer, picosecond gate-timing analyzer, logic-analyzer waveform viewer, and differential vcd temporal-assertion oracle in the [Thoughtscape](https://github.com/tjamescouch/thoughtscape) hardware and scientific instrument suite.

## components

- [verilog-grammar](components/verilog-grammar.md) - preprocessor with source-line mapping and peggy parser for verilog-2005 and synthesizable/testbench systemverilog-2012
- [simulation-kernel](components/simulation-kernel.md) - two-pass hierarchical elaborator, context-determined width calculus, and event-driven four-state simulation kernel
- [project-compiler](components/project-compiler.md) - multi-file project manifest and folder compiler, package topological ordering, pruned sha-256 bundles, and icarus runner
- [ecp5-synthesizer](components/ecp5-synthesizer.md) - word-level netlist builder, optimization passes, ecp5 primitive mapper, static timing analyzer, and picosecond gate-timing simulator
- [vcd-oracle](components/vcd-oracle.md) - streaming four-state vcd reader/writer, cycle-aligned differential equivalence checker, temporal assertion engine, timing/glitch counter, and uart/handshake/ulpi decoders
- [waveform-workbench](components/waveform-workbench.md) - windowed lod webgl waveform viewer, virtualized hierarchy signal picker, live-linting editor, and offline single-file browser shell

## behaviors

- [rtl-to-timed-waveform](behaviors/rtl-to-timed-waveform.md) - compiling single-file or multi-file rtl, simulating four-state traces, mapping to ecp5 primitives, and inspecting static timing and gate-delay glitches
- [differential-oracle-verification](behaviors/differential-oracle-verification.md) - holding simulation, synthesis, and hardware protocol vcd traces against icarus verilog 13.0 and yosys

## constraints

see [constraints.md](constraints.md)
