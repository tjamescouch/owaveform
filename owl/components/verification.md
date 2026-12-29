# verification

differential fuzzing harnesses, third-party open-source rtl ratchets, formal equivalence checks, and performance budget gates.

## state

- frozen `758`-seed differential fuzz corpus (`tools/diffuzz/corpus.json`): plain Verilog (`1..200`), 4-state `x`-propagation (`1001..1100`), mixed signed/width (`2001..2100`), wide `> 32`-bit up to `130` bits (`w`-seeds), SystemVerilog stage 1 (`3001..3100`), SystemVerilog stage 2 (`4001..4100`), SystemVerilog-2012 synthesizable `sv3` (`5001..5050`), plus regression seeds
- SystemVerilog `239`-probe feature ratchet (`packages/project/test/sv-gaps/probes.txt` and `status.json`: `134` `ok`, `97` `refused`, `8` `wrong`, `0` `crash`)
- third-party MIT repository corpus (`tools/corpus/manifest.json` and `baseline.json`: `37` targets across `11` pinned repositories spanning IEEE-754 FPUs, Harvard CPUs, RV64I SoC, VeriGPU, smol-gpu, systolic TPU, raycaster, and AXI/Ethernet/PCIe IP)
- performance benchmark fixtures (`tools/bench`: 50-module / `>= 3,000`-signal hierarchical project, 20,000-cycle demo design, and 500-lane / 1,000,000-transition waveform dataset)

## capabilities

- generate deterministic random Verilog and SystemVerilog programs and compare both compiled and interpreted `@owaveform/kernel` runs event-for-event (`value` + `xmask` across all bits and `$display` output) against pinned Icarus Verilog `13.0` (`v13_0`)
- verify synthesis and technology mapping across synthesizable fuzz corpora and `sel2rtl` artifacts by demanding bit-identical `$display` and trace equivalence across RTL, raw netlist, and optimized netlist, refinement equivalence on ECP5 mapped primitives, and Yosys SAT miter proofs (`sat -tempinduct`) on constant-flop pruning, LUT merging, and `CCU2C` carry chains
- run the `239`-probe SystemVerilog status ratchet during `pnpm test`, failing immediately if any `ok` probe regresses or any probe crashes unexpectedly
- fetch and run all `37` third-party MIT targets in isolated child processes with timeouts (`pnpm corpus`), comparing compiled mode, interpreted mode, and Icarus 13.0 `$display` output and 4-state VCD waveforms against `baseline.json` [partial: `27` of `37` targets currently pass `ok` (including all `10` Harvard CPUs, all `8` IEEE-754 FPU targets, `alu64`, AXI-Lite/FIFO/arbiter, Ethernet FCS/loopback, and VeriGPU pipelines); `5` are recorded as `wrong`, `3` `refused`, and `2` `no_output` in `baseline.json`]
- measure and enforce cold/warm 50-module project compilation speed, compiled/interpreted simulation throughput, and worst-case 500-lane / 1M-transition LOD geometry rebuild latency (`pnpm bench`)
- verify that compiled `dist/` JavaScript outputs run cleanly in plain Node under `--conditions=owaveform-dist` (`pnpm smoke:dist`)

## interfaces

exposes:

- `pnpm test` / `pnpm test:sem` - unit, semantics, frozen corpus, and `sv-gaps` ratchet suites
- `pnpm diffuzz -n <count>` / `pnpm diffuzz:params` - random differential fuzzing CLI against `iverilog` `v13_0`
- `pnpm corpus [-- --filter <pat>] [-- --offline] [-- --update-baseline]` - third-party open-source differential stress runner
- `pnpm bench` - performance budget gate
- `pnpm smoke:dist` - built-package Node execution check

depends on:

- [grammar](grammar.md), [kernel](kernel.md), [project](project.md), [synth](synth.md), [vcd](vcd.md), and [wave-view](wave-view.md)

## invariants

- differential fuzzing inspects the installed `iverilog -V` banner and refuses to run against any Icarus Verilog release other than `13.0` (skipping cleanly only when `iverilog` is not installed)
- any regression from `ok` in `packages/project/test/sv-gaps/status.json` or `tools/corpus/baseline.json` fails its test suite
- `pnpm bench` exits non-zero if 50-module / `>= 3,000`-signal compile+init exceeds `1,000 ms` locally (`2,500 ms` CI) or if any 500-lane / 1M-transition geometry tier exceeds `16 ms` locally (`40 ms` CI)
