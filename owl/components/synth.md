# synth

rtl-to-netlist synthesizer, word-level optimizer, lattice ecp5 technology mapper, static timing analyzer, and picosecond 4-state inertial gate simulator.

## state

- word-level netlist representation: top module ports, named registers and memories, typed nets (`width`, `signed`), combinational operator cells, clocked D flip-flops (with optional canonical asynchronous reset), synchronous memory write ports, and constant ROM initializers
- bit-level Lattice ECP5 mapped netlist: 4-input lookup tables (`LUT4`), ripple carry chains (`CCU2C`), per-bit flip-flops (`TRELLIS_FF` with `REGSET`), 18x18 DSP multipliers (`MULT18X18D`), 18-Kb synchronous dual-port block RAMs (`DP16KD` with `INITVAL`), and per-signal bit maps
- static timing report: ECP5-6 cell and fanout-aware wire delay table, resource and logic-level counts, synchronous `reg2reg` `fmax`, worst critical path with named RTL hop stages, and minimum-delay hold slack
- picosecond timed gate-simulation state: `1 ps` min-heap event queue, Kleene 4-state `LUT4` evaluator, zero-delay causal reference state for late-arrival detection, and setup/hold timing violation log

## capabilities

- lower single-module and multi-module elaborated RTL hierarchies (signals up to `1,024` bits) into a word-level netlist, reusing the kernel's context-determined width and signedness calculus
- synthesize continuous `assign` datapaths (including LHS concatenations), procedural `always_comb` / `always @(*)` control flow (`if`/`else`, `case`, static `for` unrolling up to `1,024` iterations with conditional `break`/`continue`, block-local temporaries, dynamic bit/slice/struct-field overrides, split multi-block combinational drivers, and inlined pure module/package functions), and `always_ff` / `@(edge clk)` registers (including canonical async resets, static `for` loops, LHS concatenations, dynamic slice/member NBAs, and ROM-style `initial` memory fills)
- extract synthesizable single-instance or connected multi-instance DUT hierarchies automatically from behavioral testbenches and replay captured testbench stimulus into picosecond timed gate simulation
- optimize word-level netlists via constant folding, common-subexpression elimination, and dead-cell elimination while keeping every named user port, wire, reg, and memory intact [partial: constant folding does not fold intermediate nets wider than `32` bits]
- map optimized netlists to ECP5 primitives: prune provably constant flip-flops by 3-valued induction, map non-constant-comparator adder/subtractor/comparator runs of `>= 5` bits onto `CCU2C` carry chains, map multiplies needing `>= 64` partial-product bits onto limb-split `MULT18X18D` DSP blocks, map single-clock registered-read memories (`<= 2,048` words, `<= 32` bits/word) onto `DP16KD` block RAMs with 1-cycle write-to-read collision forwarding, and merge single-reader 4-input `LUT4` cones (preserving named signal bits unless `keepNames: false` is requested)
- perform priority-cut / `K`-feasible multi-fanout `LUT4` cut enumeration with delay-and-area-flow recovery across reconvergent combinational DAGs [not-implemented: multi-fanout LUT4 cut-enumeration mapper closing remaining area gap with Yosys ABC when keepNames is disabled]
- emit word-level structural Verilog, bit-level structural Verilog with simulation primitive models, and Yosys/`nextpnr-ecp5` JSON [not-implemented: browser-native place-and-route and bitstream packing; ECP5 `.json` relies on external `nextpnr-ecp5` and `ecppack`]
- refuse out-of-subset constructs explicitly by name: division (`/`) and modulo (`%`) in technology mapping, inferred latches (checked per bit) and `always_latch`, `casez`/`casex`, tristate outputs and child `inout` ports, `interface` ports, `$countones`/`$onehot`/`$onehot0`/`$isunknown`, recursive or stateful-static functions, signals `> 1,024` bits, `2^31+` unsized decimal literals, `x`/`z` literals outside `==?`/`!=?` RHS masks, and asynchronous-read, multi-write, dual-clock, `> 32`-bit-wide, or `> 2,048`-word memories [not-implemented: refused loudly by name rather than approximated]
- compute topological static timing across `in2reg`, `in2out`, and synchronous `reg2reg` paths, reporting `fmax`, setup slack, hold slack, and named RTL hop breakdowns
- run `1 ps` resolution 4-state inertial gate simulation surfacing combinational glitches and injecting `X` on `TRELLIS_FF` and `DP16KD` outputs when data transitions inside `[t_clk - t_su, t_clk + t_h)` or misses its causal launch edge altogether [partial: async resets and cross-clock-domain inputs receive one capturing edge of grace on late-arrival setup checks, combinational loops skip late-arrival checks, and analog SPICE/IBIS signal integrity is out of scope]

## interfaces

exposes:

- RTL-to-word-level synthesizer and optimization passes (`constFold`, `cse`, `dce`, `optimize`)
- Lattice ECP5 technology mapper (`dsp`, `carry`, `keepNames` options) and word-level / mapped Verilog plus `nextpnr-ecp5` JSON emitters
- static timing analyzer, `1 ps` inertial gate simulator, and automatic testbench DUT extractor

depends on:

- [grammar](grammar.md) for expression and statement syntax tree nodes
- [kernel](kernel.md) for elaborated designs and shared width, constant, and 4-state operator primitives

## invariants

- `synth` depends on `kernel`; `kernel` never depends on `synth`
- for resolved (`0`/`1`) control conditions, every in-subset design simulates bit-identically across original RTL, raw word-level netlist, and optimized word-level netlist in both `@owaveform/kernel` and Icarus Verilog 13.0
- every technology-mapped ECP5 netlist refines the RTL simulation trace (wherever RTL bits are definite `0` or `1`, mapped simulation matches bit-for-bit; `TRELLIS_FF` powers up at deterministic `REGSET` rather than `x`)
- mapped Verilog and ECP5 JSON exports serialize the exact same mapped netlist graph, `LUT4` truth tables, `CCU2C` carry chains, `MULT18X18D` limbs, and `DP16KD` `INITVAL` payloads
