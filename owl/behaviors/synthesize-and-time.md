# synthesize-and-time

how elaborated rtl or an extracted testbench dut lowers to ecp5 primitives, reports static timing, exports netlists, and runs picosecond gate-delay simulation.

## flow

1. After a design elaborates and simulates, `synth.synthesize` attempts to lower the root `Design` into a word-level `Netlist` using the kernel's context-determined width and signedness calculus.
2. If the root module contains unsynthesizable behavioral testbench constructs (`initial`, `#n` delays, `$display`), `extractTestbenchDut` identifies the instantiated synthesizable DUT (or connected multi-instance DUT assembly), captures the testbench's driven port transitions from the RTL simulation trace, and re-runs `synthesize` on the extracted DUT hierarchy.
3. `synth.optimize` runs `constFold`, `cse`, and `dce` over the word-level `Netlist`, simplifying internal operator cells without renaming or deleting user-declared ports, wires, regs, or memories.
4. `synth.techmap` lowers the optimized netlist to Lattice ECP5 primitives: pruning provably constant flops via 3-valued induction, mapping `>= 5`-bit arithmetic/comparison chains to `CCU2C`, mapping `>= 64`-partial-product multiplies to `MULT18X18D`, mapping synchronous single-clock registered-read memories to `DP16KD` (with 1-cycle write-to-read collision forwarding), and merging single-fanout 4-input `LUT4` cones (keeping named signal bits in the app, or merging across names when `keepNames: false`).
5. `synth.analyzeTiming` checks for combinational loops and runs topological arrival/required delay passes at the target clock period (`periodPs = 1_000_000 / targetMhz`), populating `#timingBar` with `LUT4`/`FF`/`CCU2C`/`DSP`/`BRAM` counts, `fmax`, critical-path delay, and setup/hold slack.
6. When the user exports a netlist (`Export netlist (.v)`, `Export ECP5 JSON`, or `pnpm project --synth`), `emitVerilog`, `emitMappedVerilog`, or `emitMappedJson` serializes the verified network.
7. When the user enables `Gate timing`, `simulateTimedMapped` (or `simulateExtractedDutTimed` using captured testbench stimulus) schedules events on a `1 ps` min-heap across `LUT4` (Kleene 4-state evaluation with inertial pulse filtering), `CCU2C`, `MULT18X18D`, `TRELLIS_FF`, and `DP16KD`.
8. At every capturing clock edge, the timed simulator checks both transitions inside `[t_clk - t_su, t_clk + t_h)` and unsettled late arrivals against the zero-delay causal reference (`settled.ts`), injecting `X` onto violating register or BRAM outputs and rendering picosecond glitches and violation counts on the `ps`/`ns`/`us` waveform ruler.

## failure modes

- **Design uses an unsynthesizable RTL construct**: `synthesize` or `techmap` throws `SynthError` naming the exact offending construct or signal (such as an inferred latch bit, `always_latch`, `casez`, `/` or `%`, asynchronous memory read, `> 32`-bit memory word, `> 1,024`-bit signal, or child `inout` port); `#timingBar` hides or displays the refusal reason while zero-delay RTL waveforms remain available.
- **Testbench contains no synthesizable DUT instance**: `extractTestbenchDut` returns `null`, `app` keeps standard RTL simulation active without enabling `Gate timing`, and `synthesizeProject` throws `ProjectError` (`ELABORATION_ERROR`).
- **Combinational cycle in mapped logic**: `analyzeTiming` flags the combinational cycle in `TimingReport`, and `simulateTimedMapped` skips late-arrival settled-value comparison on cyclic nets while bounding event wakeups.
- **Target clock exceeds `fmax` in `Gate timing` mode**: paths arriving inside `[t_clk - t_su, t_clk + t_h)` or after the capturing edge record `TimingViolation` entries and drive the destination flop or BRAM output bits to red `X` on the waveform canvas.
