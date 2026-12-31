# rtl-to-timed-waveform

end-to-end interactive and cli flow from editing or importing verilog/systemverilog source to inspecting four-state rtl waveforms, ecp5 static timing, and picosecond gate-delay glitches.

## flow

1. user edits verilog/systemverilog in [waveform-workbench](../components/waveform-workbench.md), opens a local folder / `.zip` / `#proj=` bundle through [project-compiler](../components/project-compiler.md), or drops an external `.vcd` dump onto the wave pane.
2. [verilog-grammar](../components/verilog-grammar.md) preprocesses macros, conditionals, and includes while recording a 1-to-1 `SourceLine` map, then parses the compilation unit into a typed `Design` ast.
3. [simulation-kernel](../components/simulation-kernel.md) elaborates packages, parameters, packed types, and module/generate hierarchies in two passes and runs 4-state event-driven simulation up to `$finish` or the configured cycle cap, producing per-signal change lists and `$display` console output.
4. [ecp5-synthesizer](../components/ecp5-synthesizer.md) synthesizes the elaborated top module (or extracts the synthesizable dut from a behavioral testbench), runs `constFold` / `cse` / `dce` optimization, maps to ecp5 `LUT4` / `TRELLIS_FF` / `MULT18X18D` / `DP16KD` primitives, and computes `analyzeTiming` resource counts, `fmax`, critical paths, and setup/hold slack for `#timingBar`.
5. when `Gate timing` is enabled, [ecp5-synthesizer](../components/ecp5-synthesizer.md) runs `simulateTimedMapped` at `1 ps` resolution over the mapped primitives, surfacing inertial combinational bounces and setup/hold `X`-injection directly on the `ps`/`ns`/`us` ruler.
6. user selects signals from the virtualized hierarchy picker in [waveform-workbench](../components/waveform-workbench.md) to render windowed lod traces, place `A`–`H` delta markers, or export `.synth.v`, `.ecp5.json`, `.vcd`, and `#src=`/`#proj=` share artifacts.

## failure modes

- syntax or elaboration error in single-file or multi-file source: [project-compiler](../components/project-compiler.md) remaps the location through `lineMap` to `<file>:<line>:<col>`, switches the UI to the code pane, underlines the offending line, and preserves previous state without crashing.
- top module is behavioral or uses non-synthesizable constructs (`always_latch`, inferred latch, `>32`-bit memory word, async bram read): [ecp5-synthesizer](../components/ecp5-synthesizer.md) attempts automatic testbench dut extraction; if none is synthesizable, rtl waveforms still display normally while `#timingBar` reports the exact `SynthError` reason.
- target clock frequency exceeds `fmax` in `Gate timing` mode: `TRELLIS_FF` and `DP16KD` endpoints whose inputs transition inside `[t_clk - t_su, t_clk + t_h)` log structured `[SETUP]`/`[HOLD]` diagnostics in the console and inject red `X` metastability onto downstream traces.
- share link exceeds `8,192` characters: [waveform-workbench](../components/waveform-workbench.md) refuses truncated clipboard urls and automatically downloads a self-verifying `.owave-project.json` sha-256 bundle instead.
