# differential-verification

how every language feature, evaluator path, and synthesis pass is held to icarus verilog 13.0 and yosys across unit, fuzz, and corpus suites.

## flow

1. `pnpm test` regenerates the parser from `verilog.pegjs` and executes the test suites across `grammar`, `kernel`, `project`, `synth`, `vcd`, `wave-view`, `fpga`, `app`, and `diffuzz`.
2. Exhaustive and boundary operator tests (`ops.test.ts`) verify that the single 4-state arbitrary-width operator table (`ops.ts`), elaboration constant evaluator (`constant.ts`), 32-bit dual-plane evaluator (`eval.ts`), wide evaluator (`wide.ts`), compiled expression emitter (`compile.ts`), and synthesis constant folder (`passes.ts`) agree across all 10 unary and 24 binary operators.
3. When `iverilog` `13.0` (`v13_0`) is present, the differential harness (`icarus-diff.test.ts` and `tools/diffuzz`) compiles each seed program with `iverilog` (`-g2005-sv` or `-g2012`), runs `vvp`, parses `dump.vcd` via `@owaveform/vcd`, runs `@owaveform/kernel` in both compiled (`interpret: false`) and interpreted (`interpret: true`) modes, and asserts exact parity on `$display` lines and every bit of `(value, xmask)` across all `758` frozen corpus seeds.
4. Synthesis round-trip and pass fuzz suites lower in-subset fixtures, `sel2rtl` artifacts, and synthesizable diffuzz seeds (`plain`, `signed`, and `sv3` `5001..5050`) through `synthesize` -> `optimize` -> `techmap`, re-simulate `emitVerilog` and `emitMappedVerilog` + `MAPPED_PRIMITIVES` in both `@owaveform/kernel` and Icarus 13.0, and check exact trace equality (word-level) and definite-bit refinement (technology-mapped).
5. Formal miter tests (when `yosys` is installed) prove `techmap` outputs (constant-register pruning, single-fanout LUT merging with and without `keepNames`, and `CCU2C` carry chains) equivalent to the source RTL via `sat -tempinduct` and confirm that inverting a single LUT table refutes the miter.
6. `sv-gaps.test.ts` executes all `239` SystemVerilog feature probes and compares each probe's outcome (`ok`, `refused`, `wrong`, `crash`) against `status.json`, while `pnpm corpus` runs `37` third-party open-source RTL targets against Icarus 13.0 and compares outcomes against `tools/corpus/baseline.json`.
7. `pnpm bench` and `pnpm smoke:dist` verify that cold/warm 50-module project compilation, `< 16 ms` 500-lane / 1M-transition waveform geometry rebuilds, and plain-Node `dist/` package imports all pass.

## failure modes

- **Wrong Icarus Verilog version installed**: `tools/diffuzz/src/run.ts` rejects any `iverilog` binary whose version is not `13.0` (`v13_0`) with an explicit version-mismatch error rather than reporting false literal-signing divergences from Icarus 12.
- **Compiled vs. interpreted kernel divergence**: differential runners execute both kernel modes on every seed and fail immediately naming the mode, signal, timestamp, and `(value, xmask)` mismatch.
- **Synthesis or techmap behavioral drift**: any mismatch in `$display` output or defined signal bits between RTL and emitted word-level or mapped Verilog (in either `@owaveform/kernel` or Icarus 13.0), or any disparity between `emitMappedVerilog` and `emitMappedJson` cell tables/connections, fails the synthesis suite.
- **Ratchet regression or unexpected crash**: if any `ok` entry in `sv-gaps/status.json` or `tools/corpus/baseline.json` turns `wrong`, `refused`, or `no_output`, or if any probe throws an unclassified `crash`, the suite exits non-zero.
