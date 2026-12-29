# synth

rtl-to-netlist synthesizer, word-level optimizer, lattice ecp5 technology mapper, static timing analyzer, and picosecond 4-state inertial gate simulator.

## state

- word-level `Netlist` IR: top module `ports`, named `regs` and `mems`, typed `nets` (`width`, `signed`), combinational `cells` (single-operator arithmetic, bitwise, reduction, comparison, shift, mux, slice, concat, const), clocked `dffs` (with optional canonical async reset), synchronous `memWrites`, and constant `roms` initializers
- bit-level `MappedNetlist` targeting Lattice ECP5 primitives: 4-input `Lut` tables (`LUT4`), ripple `MappedCarry` chains (`CCU2C`), per-bit flip-flops (`TRELLIS_FF` with `REGSET`), 18x18 DSP multipliers (`MULT18X18D`), 18-Kb synchronous dual-port block RAMs (`DP16KD` with `INITVAL`), and per-signal bit maps (`portBits`, `sigBits`)
- `TimingReport`: ECP5-6 cell and fanout-aware wire delay model (`ECP5_TIMING_MODEL`), resource and logic-level counts, synchronous `reg2reg` `fmaxMhz`, worst `TimingPath` with named RTL `TimingHop[]` stages, and min-delay `HoldCheck` slack
- picosecond timed simulation state: 1 ps min-heap event queue, Kleene 4-state `LUT4` evaluator, zero-delay causal reference state (`settled.ts`) for late-arrival detection, and `TimingViolation[]` log

## capabilities

- lower single-module and multi-module elaborated RTL hierarchies (signals up to `1,024` bits) into a word-level `Netlist`, reusing the kernel's exact context-determined width and signedness calculus
- synthesize continuous `assign` datapaths (including LHS concatenations), procedural `always_comb` / `always @(*)` control flow (`if`/`else`, `case`, static `for` unrolling up to `1,024` iterations with conditional `break`/`continue`, block-local temporaries, dynamic bit/slice/struct-field overrides, split multi-block combinational drivers, and inlined pure module/package functions), and `always_ff` / `@(edge clk)` registers (including canonical async resets, static `for` loops, LHS concatenations, dynamic slice/member NBAs, and ROM-style `initial` memory fills)
- extract synthesizable single-instance or connected multi-instance DUT hierarchies automatically from behavioral testbenches (`extractTestbenchDut`) and replay captured testbench stimulus into timed gate simulation
- optimize word-level netlists via constant folding (`constFold`), common-subexpression elimination (`cse`), and dead-cell elimination (`dce`) while keeping every named user port, wire, reg, and memory intact [partial: `constFold` does not fold intermediate nets wider than `32` bits]
- map optimized netlists to ECP5 primitives: prune provably constant flip-flops by 3-valued induction, map non-constant-comparator adder/subtractor/comparator runs of `>= 5` bits onto `CCU2C` carry chains, map multiplies needing `>= 64` partial-product bits onto limb-split `MULT18X18D` DSP blocks, map single-clock registered-read memories (`<= 2,048` words, `<= 32` bits/word) onto `DP16KD` block RAMs with 1-cycle write-to-read collision forwarding, and merge single-reader 4-input `LUT4` cones (preserving named signal bits unless `keepNames: false` is requested)
- emit word-level structural Verilog (`emitVerilog`), bit-level structural Verilog with simulation primitive models (`emitMappedVerilog` + `MAPPED_PRIMITIVES`), and Yosys/`nextpnr-ecp5` JSON (`emitMappedJson`) [not-implemented: browser-native place-and-route and bitstream packing (roadmap stage 6); `emitMappedJson` relies on external `nextpnr-ecp5`]
- refuse out-of-subset constructs explicitly by name with `SynthError`: division (`/`) and modulo (`%`) in `techmap`, inferred latches (checked per bit) and `always_latch`, `casez`/`casex`, tristate outputs and child `inout` ports, `interface` ports, `$countones`/`$onehot`/`$onehot0`/`$isunknown`, recursive or stateful-static functions, signals `> 1,024` bits, `2^31+` unsized decimal literals, `x`/`z` literals outside `==?`/`!=?` RHS masks, and asynchronous-read, multi-write, dual-clock, `> 32`-bit-wide, or `> 2,048`-word memories [not-implemented: refused loudly by name rather than approximated]
- compute topological static timing (`analyzeTiming`) across `in2reg`, `in2out`, and synchronous `reg2reg` paths, reporting `fmaxMhz`, setup slack, hold slack, and RTL hop breakdowns
- run 1 ps resolution 4-state inertial gate simulation (`simulateTimedMapped`) surfacing combinational glitches and injecting `X` on `TRELLIS_FF` / `DP16KD` outputs when data transitions inside `[t_clk - t_su, t_clk + t_h)` or misses its causal launch edge altogether [partial: async resets and cross-clock-domain inputs receive one capturing edge of grace on late-arrival setup checks, combinational loops skip late-arrival checks, and analog SPICE/IBIS signal integrity is out of scope]

## interfaces

exposes:

- `synthesize(design)` -> `Netlist` (or throws `SynthError`)
- `constFold(nl)`, `cse(nl)`, `dce(nl)`, `optimize(nl)` -> `Netlist`
- `techmap(nl, options?)` -> `MappedNetlist` (`options`: `dsp`, `carry`, `keepNames`)
- `emitVerilog(nl)`, `emitMappedVerilog(mapped)`, `emitMappedJson(mapped)`, `MAPPED_PRIMITIVES`
- `analyzeTiming(mapped, options?)` -> `TimingReport`
- `simulateTimedMapped(mapped, options?)` -> `TimedSimResult`
- `extractTestbenchDut(ast, design, sim, options?)`, `simulateExtractedDutTimed(...)`

depends on:

- [grammar](grammar.md) - reads expression and case AST node structures
- [kernel](kernel.md) - consumes elaborated `Design` and single-sourced width/constant/operator functions (`ops.ts`, `selfWidth`, `selfSigned`, `assignCtx`, `caseCtx`, `cmpCtx`)

## invariants

- `synth` depends on `kernel`; `kernel` never depends on `synth`
- for resolved (`0`/`1`) control conditions, every in-subset design simulates bit-identically across original RTL, raw `Netlist`, and `optimize(Netlist)` in both `@owaveform/kernel` and Icarus Verilog 13.0
- every technology-mapped `MappedNetlist` refines the RTL simulation trace (wherever RTL bits are definite `0` or `1`, mapped simulation matches bit-for-bit; `TRELLIS_FF` powers up at deterministic `REGSET` rather than `x`)
- `emitMappedVerilog` and `emitMappedJson` serialize the exact same `MappedNetlist` graph, truth tables, carry chains, DSP limbs, and BRAM `INITVAL` payloads
