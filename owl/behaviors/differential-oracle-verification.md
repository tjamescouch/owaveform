# differential-oracle-verification

continuous multi-oracle verification holding owaveform's simulator, synthesizer, and four-state vcd analyzer against icarus verilog 13.0 (`vvp`) and yosys across seeded fuzz corpora, external mit designs, and hardware protocol traces.

## flow

1. oracle version gate checks that `iverilog` is exactly pinned version `13.0` (`v13_0`) and refuses older builds before running differential suites.
2. exhaustive and boundary parity checks in [simulation-kernel](../components/simulation-kernel.md) hold `ops.ts`, constant folding, dual-plane `eval4`, wide `BigInt` evaluation, and compiled closures identical across `1..4`-bit exhaustive and `31..33`-bit random operands.
3. differential fuzz runner (`tools/diffuzz`) simulates the `758`-seed frozen corpus (`plain`, `x`, `signed`, `wide`, `sv`, `sv2`, and `-g2012` `sv3`), plus `params` and `mixed` fuzzers, in both compiled and interpreted kernel modes alongside `iverilog` 13.0 (`vvp`) and requires zero 4-state trace or `$display` mismatches.
4. synthesis round-trip and pass verification in [ecp5-synthesizer](../components/ecp5-synthesizer.md) simulates original rtl, raw word netlist, optimized netlist, and ecp5 technology-mapped structural verilog in both `@owaveform/kernel` and `iverilog` 13.0, requiring exact trace equality across optimization passes and defined-bit refinement after ecp5 gsr flop mapping.
5. triple-oracle vcd verification in [vcd-oracle](../components/vcd-oracle.md) generates real `.vcd` dumps from `@owaveform/kernel`, `@owaveform/synth` picosecond gate timing, `iverilog` 13.0 (`vvp`), and `yosys` (`synth` gate netlists and `sim -vcd`), then runs `diffVcd` across active clock cycles, `checkVcdAssertions` temporal rules, `analyzeVcdTiming` setup/hold/toggle checks, and `decodeUart` / `decodeHandshake` / `decodeUlpi` protocol decoders (`sel2rtl` + `iCESugar-Pro` uart mac packets and `Cynthion` usb-hs ulpi turnarounds).
6. external mit corpus runner (`tools/corpus`) fetches commit-pinned open-source verilog/systemverilog repositories (cpus, gpus, axi interconnects, ethernet/pcie cores, fpus), compares every target against `iverilog` 13.0 and `tools/corpus/baseline.json`, and fails ci on any regression.

## failure modes

- missing or wrong-version `iverilog` in ci: `hasIcarus()` throws an immediate error failing the build rather than silently skipping differential tests.
- behavioral divergence between `owaveform`, `iverilog` 13.0, or `yosys` vcd traces: `diffVcd` exits non-zero and prints the exact failing cycle, timestamps, signal paths, `0`/`1`/`x`/`z` bitvectors, hex values, and ASCII `^` bit-lane caret mask; `diffuzz` writes `diffuzz-fail-<seed>.v` for minimization into a permanent regression test.
- protocol framing, backpressure stability, or temporal assertion failure (`valid` dropped before `ready`, `tdata` mutated under stall, `ulpi` `stp` or `x`-contention during `dir` turnaround, or unfulfilled `##[M:N]` handshake): [vcd-oracle](../components/vcd-oracle.md) reports the exact trigger cycle, fail cycle, and 4-state signal witness values and exits with code `1`.
