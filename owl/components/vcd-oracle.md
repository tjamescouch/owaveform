# vcd-oracle

streaming four-state (`0`/`1`/`x`/`z`) vcd reader and writer, cycle-aligned differential vcd equivalence checker, sva-style temporal assertion engine, setup/hold/glitch/toggle analyzer, and hardware protocol decoders.

## state

- parsed `VcdDoc` holding header metadata (`date`, `version`, `timescale`), scoped `VcdVar` declarations (up to `4,096` bits with optional `[msb:lsb]` bounds), viewer-compatible `changes` tuples, exact 4-state `fourState` (`value`, `xmask`, `zmask`) change lists, `sawXZ`/`sawZ`/`truncated` sets, and parser warnings
- cycle-aligned or timescale-normalized `VcdDiffReport`, temporal `VcdAssertionReport`, switching/hazard `VcdTimingReport`, and decoded `UartDecodeReport`, `HandshakeDecodeReport`, and `UlpiDecodeReport` diagnostics

## capabilities

- stream arbitrary chunked vcd dumps from `owaveform`, `iverilog` (`vvp`), `yosys` (`sim -vcd` and gate netlists), verilator, and hardware logic analyzers, handling `$` id codes, multi-scope id aliases, negative vector bounds (`[5:-2]`), 1-bit `b0`/`b1`/`bx`/`bz` vectors, mid-body `$comment` blocks, and separate `'x'` vs `'z'` bit planes up to `4,096` bits
- emit vcd waveforms (`writeVcd`) from kernel or timed-gate change lists and 4-state `z`-preserving traces with configurable root scope and streaming chunk callbacks
- compare two `.vcd` traces signal-by-signal (`diffVcd`) at active clock edges (`post-edge`, `pre-edge`, or `before-next-edge` across differing clock periods and root scopes) or across continuous timestamps under `exact-4state`, `xz-equivalent`, or `refinement` semantics, reporting per-bit `0`/`1`/`x`/`z` bitvectors, hex values, and ASCII caret masks
- evaluate clocked temporal assertions and `cover` properties (`checkVcdAssertions`) supporting `always`, `never`, `|->`, `|=>`, `##N`, `##[M:N]`, `##[M:$]`, `[*N]`, `until`, `until_with`, `$rose`, `$fell`, `$stable`, `$changed`, `$past`, `$isunknown`, `$onehot`, `$onehot0`, `$countones`, `===`, and `==?` wildcard patterns with reset disable gating and failure signal witnesses
- count per-signal transitions, bitwise hamming toggles, rising/falling edges, narrow-pulse glitches, intra-cycle combinational bounces, setup/hold window violations, and unknown `x`/`z` captures at active clock edges (`analyzeVcdTiming`)
- decode asynchronous 8n1/configurable `uart` byte frames and little-endian signed `int32` inference words (`decodeUart` for `sel2rtl` and `iCESugar-Pro`), synchronous valid/ready `axi-stream` / fifo transfers with backpressure stability checks (`decodeHandshake`), and 60 mhz usb 2.0 high-speed `ulpi` packets, register accesses, and high-z `dir` turnaround cycles (`decodeUlpi` for `Cynthion`)
- run all six verification workflows (`diff`, `assert`, `timing`, `uart`, `handshake`, `ulpi`) from the `pnpm vcd` (`owaveform-vcd`) cli with human-readable or `--json` output and exit code `0`/`1`/`2`

## interfaces

exposes:

- `VcdParser`, `parseVcd`, `writeVcd`, `sampleVcd4State`, `extractClockEdges`, `format4StateBits`, `format4StateHex`, `parse4StatePattern`
- `diffVcd`, `formatVcdDiffReport`, `checkVcdAssertions`, `parseTemporalRule`, `formatVcdAssertionReport`, `analyzeVcdTiming`, `formatVcdTimingReport`
- `decodeUart`, `assembleInt32Words`, `decodeHandshake`, `decodeUlpi`, and `packages/vcd/src/cli.ts` (`runVcdCli`)

## invariants

- `doc.changes` maintains exact backward-compatible `[time, value, xmask?, wideVal?, wideX?]` tuples while `doc.fourState` preserves distinct `'x'` (`xmask`) and `'z'` (`zmask`) planes without loss up to `4,096` bits
- `diffVcd` fails (`ok: false`) whenever zero signals match, any paired signal differs in declared width, clock cycle counts diverge (unless `allowCycleCountMismatch` or `maxCycles` bounds the window), or any bit violates the selected equivalence relation
- temporal assertion strings parse through a deterministic recursive-descent grammar with zero `eval` or `new Function` execution
