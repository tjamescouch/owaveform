# ecp5-synthesizer

synthesizable verilog and systemverilog lowering engine, word-level netlist optimizer, lattice ecp5 primitive mapper, static timing analyzer, and picosecond four-state inertial gate-timing simulator.

## state

- word-level `Netlist` ir (`Net`s with width and signedness, single-op `Cell`s, `Dff` flip-flops with optional async reset, `MemDecl`s with rom init, and `MemWrite` ports)
- technology-mapped `MappedNetlist` over bit-level `BitId`s (`0 = 1'b0`, `1 = 1'b1`) containing `Lut` (`LUT4`), `MappedFf` (`TRELLIS_FF`), `MappedMul` (`MULT18X18D`), and `MappedBram` (`DP16KD`) primitives plus `sigBits`/`portBits` provenance maps
- static timing `TimingReport` (`ECP5_TIMING_MODEL`, fanout wire delays, `reg2reg`/`in2reg`/`reg2out`/`in2out` `TimingPath`s, `fmaxMhz`, and `HoldCheck`) and picosecond `TimedSimResult` min-heap event state

## capabilities

- lower continuous `assign` datapaths, procedural `always_comb` / `always @(*)` blocks (path-branch symbolic execution across `if`/`else`, `case`, and statically unrolled `for` loops up to `1,024` iterations with `break`/`continue`/`return`), pure combinational module/package function calls, `always_ff` registers, and connected multi-module hierarchies into a word-level `Netlist` up to `1,024`-bit vector widths
- extract synthesizable dut instances or connected dut assemblies automatically when the selected root module is a behavioral testbench
- optimize word-level netlists via `constFold`, `cse`, and `dce` (`optimize`) while preserving all named signals
- technology-map optimized netlists to ecp5 `LUT4` truth tables, `TRELLIS_FF` flip-flops, limb-split `MULT18X18D` dsp multipliers (for dense products `>= 64` partial-product bits), and `DP16KD` block rams with collision write-forwarding, emitting both structural simulation verilog (`MAPPED_PRIMITIVES`) and yosys/nextpnr-ecp5 json
- map memories wider than 32 bits per word, memories with asynchronous reads, or division/modulo cells to ecp5 primitives [not-implemented: refused by name with `SynthError` so designs outside `DP16KD` or lut arithmetic limits never miscompile]
- place and route mapped ecp5 netlists and pack native fpga bitstreams in the browser [not-implemented: roadmap stage 6; emitted ecp5 json feeds external `nextpnr-ecp5` and `ecppack`]
- compute topological static timing analysis (`analyzeTiming`) with combinational cycle detection, full-cycle and opposite-edge half-cycle `fmax`, critical-path hop breakdowns, and min-delay hold slack
- simulate mapped netlists at `1 ps` resolution (`simulateTimedMapped`) using exact 4-state kleene `LUT4` evaluation (`evalLut4State`), inertial glitch filtering, transport flop/bram clock-to-out delays, and setup/hold window `X`-injection

## interfaces

exposes:

- `synthesize`, `constFold`, `cse`, `dce`, `optimize`, `emitVerilog`, `SynthError`
- `techmap`, `emitMappedVerilog`, `emitMappedJson`, `MAPPED_PRIMITIVES`, `extractTestbenchDut`
- `analyzeTiming`, `ECP5_TIMING_MODEL`, `evalLut4State`, `simulateTimedMapped`, `simulateExtractedDutTimed`

depends on:

- [verilog-grammar](verilog-grammar.md) for ast inspection during testbench dut extraction
- [simulation-kernel](simulation-kernel.md) for elaborated `Design`s, `ops.ts` constant evaluation, and shared expression width/signedness functions

## invariants

- reading or finishing an `always_comb` / `always @(*)` block with any partially driven bit (`defined !== touched`) or any `always_latch` throws `SynthError` naming the latched signal
- for every design in the synthesizable subset with resolved control conditions, raw netlist, optimized netlist, and mapped netlist refine the rtl simulation trace bit-for-bit on all defined bits in both `@owaveform/kernel` and `iverilog` 13.0
- `analyzeTiming` throws `SynthError` on any combinational `LUT4`/`MULT18X18D` cycle before propagating delays
