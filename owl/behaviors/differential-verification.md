# differential-verification

how every language feature, evaluator path, and synthesis pass is held to icarus verilog 13.0 and yosys across unit, fuzz, and corpus suites.

## flow

1. `pnpm test` regenerates the parser from `verilog.pegjs` and executes unit and integration suites across [grammar](../components/grammar.md), [kernel](../components/kernel.md), [project](../components/project.md), [synth](../components/synth.md), [vcd](../components/vcd.md), [wave-view](../components/wave-view.md), [fpga](../components/fpga.md), [app](../components/app.md), and [verification](../components/verification.md).
2. exhaustive and boundary operator checks verify that the shared 4-state arbitrary-width operator table, elaboration constant evaluator, 32-bit dual-plane fast evaluator, wide evaluator, compiled expression closures, and synthesis constant folder agree across all 10 unary and 24 binary operators.
3. when Icarus Verilog `13.0` (`v13_0`) is installed, differential fuzz runners compile each seed program with `iverilog` (`-g2005-sv` or `-g2012`), run `vvp`, parse the VCD output via [vcd](../components/vcd.md), execute [kernel](../components/kernel.md) in both compiled (`interpret: false`) and interpreted (`interpret: true`) modes, and assert exact parity on `$display` lines and every bit of `(value, xmask)` across all `758` frozen corpus seeds.
4. synthesis round-trip suites lower in-subset fixtures, `sel2rtl` artifacts, and synthesizable fuzz seeds through `synthesize` -> `optimize` -> `techmap`, re-simulate word-level and ECP5-mapped Verilog in both [kernel](../components/kernel.md) and Icarus 13.0, and verify exact trace equality (word-level) and definite-bit refinement (ECP5-mapped).
5. formal miter tests (when `yosys` is installed) prove technology-mapped outputs (constant-register pruning, single-fanout LUT merging with and without `keepNames`, and `CCU2C` carry chains) equivalent to source RTL via `sat -tempinduct` and confirm that inverting a single LUT table refutes the miter.
6. the `239`-probe SystemVerilog ratchet compares every probe outcome (`ok`, `refused`, `wrong`, `crash`) against `status.json`, while `pnpm corpus` runs `37` third-party open-source RTL targets against Icarus 13.0 and compares outcomes against `tools/corpus/baseline.json`.
7. `pnpm bench` and `pnpm smoke:dist` verify that 50-module project compilation, `< 16 ms` 500-lane / 1M-transition waveform geometry rebuilds, and plain-Node `dist/` package imports all pass.

## failure modes

- wrong Icarus Verilog version installed: differential runner rejects any `iverilog` binary whose version is not `13.0` (`v13_0`) with an explicit version-mismatch error rather than reporting false divergences from older Icarus releases.
- compiled vs. interpreted kernel divergence: differential suites execute both kernel modes on every seed and fail immediately naming the mode, signal, timestamp, and `(value, xmask)` mismatch.
- synthesis or technology-mapping behavioral drift: any mismatch in `$display` output or defined signal bits between RTL and emitted word-level or mapped Verilog, or any discrepancy between mapped Verilog and ECP5 JSON exports, fails the synthesis suite.
- ratchet regression or unexpected crash: if any `ok` entry in `sv-gaps/status.json` or `tools/corpus/baseline.json` regresses, or if any probe throws an unclassified `crash`, the suite exits non-zero.
