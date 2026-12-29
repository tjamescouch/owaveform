# owaveform

browser-native verilog and systemverilog simulator, waveform logic analyzer, ecp5 synthesizer, and fpga bring-up workbench.

## components

- [grammar](components/grammar.md) - preprocessor, parser, and syntax tree definitions for the verilog and systemverilog subset
- [kernel](components/kernel.md) - two-pass lexical elaborator, context-determined width calculus, and event-driven 4-state simulator
- [project](components/project.md) - multi-file project compiler, manifest and folder discovery, self-verifying bundles, and cli
- [synth](components/synth.md) - word-level netlist lowering, optimization passes, ecp5 technology mapping, static timing, and picosecond gate simulator
- [vcd](components/vcd.md) - streaming value change dump reader and 4-state writer
- [wave-view](components/wave-view.md) - embeddable windowed level-of-detail waveform viewer
- [fpga](components/fpga.md) - jtag programmer for ecp5 sram and spi flash plus live hardware logic-analyzer capture
- [app](components/app.md) - browser ide shell, shareable links, remote vcd loader, offline pwa, and standalone single-file build
- [verification](components/verification.md) - differential fuzzing against icarus verilog 13.0, yosys formal miters, corpus ratchets, and performance budgets

## behaviors

- [simulate-and-render](behaviors/simulate-and-render.md) - compiling single-file or multi-file rtl, running 4-state simulation, or loading local and remote vcd traces into the waveform viewer
- [synthesize-and-time](behaviors/synthesize-and-time.md) - lowering elaborated designs or extracted testbench duts to ecp5 primitives, static timing reports, and picosecond gate waveforms
- [board-bringup-and-capture](behaviors/board-bringup-and-capture.md) - connecting an ecp5 board in the browser, programming bitstreams, and capturing jtag silicon traces
- [differential-verification](behaviors/differential-verification.md) - enforcing simulation and synthesis parity across compiled mode, interpreted mode, icarus verilog 13.0, and yosys

## constraints

see [constraints.md](constraints.md)
