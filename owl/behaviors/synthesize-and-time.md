# synthesize-and-time

how elaborated rtl or an extracted testbench dut lowers to ecp5 primitives, reports static timing, exports netlists, and runs picosecond gate-delay simulation.

## flow

1. after a design elaborates and simulates, [synth](../components/synth.md) lowers the root design into a word-level netlist using [kernel](../components/kernel.md)'s context-determined width and signedness calculus.
2. if the root module contains unsynthesizable testbench constructs (`initial`, `#n` delays, `$display`), automatic DUT extraction identifies the instantiated synthesizable DUT (or connected multi-instance DUT assembly), captures driven port transitions from the RTL simulation trace, and synthesizes the extracted DUT hierarchy.
3. word-level optimization runs constant folding, common-subexpression elimination, and dead-cell elimination without renaming or deleting user-declared ports, wires, registers, or memories.
4. technology mapping lowers the optimized netlist to Lattice ECP5 primitives: pruning provably constant flip-flops via 3-valued induction, mapping `>= 5`-bit arithmetic and comparison chains to `CCU2C`, mapping `>= 64`-partial-product multiplies to `MULT18X18D`, mapping synchronous single-clock registered-read memories to `DP16KD` (with 1-cycle write-to-read collision forwarding), and merging single-fanout 4-input `LUT4` cones (preserving named signal bits by default, or merging across names when `keepNames: false`).
5. static timing analysis checks for combinational loops and computes topological arrival and required delays at the target clock period (`1,000,000 / targetMhz` ps), displaying `LUT4`/`FF`/`CCU2C`/`DSP`/`BRAM` counts, `fmax`, critical-path delay, and setup/hold slack in the timing bar.
6. netlist export serializes either word-level structural Verilog, mapped ECP5 structural Verilog, or Yosys/`nextpnr-ecp5` JSON from the single mapped netlist graph.
7. enabling `Gate timing` schedules events on a `1 ps` min-heap across `LUT4` (Kleene 4-state evaluation with inertial pulse filtering), `CCU2C`, `MULT18X18D`, `TRELLIS_FF`, and `DP16KD`.
8. at every capturing clock edge, timed gate simulation checks both transitions inside `[t_clk - t_su, t_clk + t_h)` and unsettled late arrivals against the zero-delay causal reference, injecting red `X` onto violating register or BRAM outputs and rendering picosecond glitches on the `ps`/`ns`/`us` ruler.

## failure modes

- design uses an unsynthesizable RTL construct: synthesizer or mapper throws a named refusal identifying the exact offending construct or signal (such as an inferred latch bit, `always_latch`, `casez`, `/` or `%`, asynchronous memory read, `> 32`-bit memory word, `> 1,024`-bit signal, or child `inout` port) while zero-delay RTL waveforms remain active.
- testbench contains no synthesizable DUT instance: DUT extraction declines gracefully in the UI, keeping behavioral RTL waveforms active without enabling `Gate timing`, and raises a named project error on `--synth` CLI runs.
- combinational cycle in mapped logic: static timing flags the combinational cycle in its report, and picosecond gate simulation skips late-arrival settled-value checks on cyclic nets while bounding event wakeups.
- target clock exceeds `fmax` in `Gate timing` mode: paths arriving inside the setup/hold window or after the capturing edge record timing violations and drive destination flip-flop or BRAM output bits to `X` on [wave-view](../components/wave-view.md).
