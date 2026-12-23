# @owaveform/corpus

Nightly integration and differential stress-test suite against pinned **MIT-licensed** Verilog and SystemVerilog projects on GitHub, using pinned **Icarus Verilog 13.0** as the oracle.

## Included MIT Repositories

| Repo                                                         | Category     | What It Exercises                                                      |
| ------------------------------------------------------------ | ------------ | ---------------------------------------------------------------------- |
| `hughperkins/VeriGPU`                                        | GPU          | SV integer divider, IEEE-754 float adder pipeline, float test helpers  |
| `Grubre/smol-gpu`                                            | SIMT GPU     | SV `typedef enum`, `typedef logic`, `alu`, `decoder`, `fetcher`        |
| `dormando/verilog-raycaster`                                 | 3D Raycaster | Sprite scanline renderer & dual-port RAM                               |
| `dawsonjon/fpu`                                              | IEEE-754 FPU | Binary32 & binary64 add/mul/div and float/double conversions           |
| `akilm/FPU-IEEE-754`                                         | IEEE-754 FPU | Combinational binary32 adder + comparator                              |
| `abdelazeem201/Systolic-array-implementation-in-RTL-for-TPU` | Systolic TPU | 8×8 systolic array matrix multiply + quantizer + SRAM controller       |
| `alexforencich/verilog-axi`                                  | AXI4 Bus IP  | Round-robin arbiter, AXI4-Lite RAM, AXI4 burst RAM, AXI4 FIFO          |
| `alexforencich/verilog-ethernet`                             | Ethernet IP  | Parameterized LFSR CRC-32 FCS, Ethernet TX/RX AXI-Stream framing       |
| `alexforencich/verilog-pcie`                                 | PCIe/DMA IP  | MSI-X IRQ rate limiter, 2-segment 128-bit DMA RAM, AXI-Stream arb mux  |
| `AleksandarKostovic/Riscy-SoC`                               | RV64I CPU    | 64-bit ALU (66-bit arithmetic shifts) and 5-stage pipelined RV64I core |
| `jaywonchung/Verilog-Harvard-CPU`                            | Harvard CPU  | All 10 CPUs (single-cycle through cached & cycle-stealing 64-bit DMA)  |

## Usage

```bash
# Download pinned repos into .cache/corpus and run all targets against Icarus 13.0
pnpm corpus

# Filter by repo, target, or category
pnpm corpus -- --filter gpu

# Run offline using already-cached repos
pnpm corpus -- --offline

# Update baseline.json after fixing a corpus gap
pnpm corpus -- --update-baseline
```

Each target runs in an isolated child process with a wall-clock timeout and compares both `$display` output lines and 4-state `dump.vcd` waveforms (`val` + `xmask`) across **compiled** and **interpreted** kernel modes against Icarus Verilog 13.0.

`baseline.json` acts as a regression ratchet (like `packages/project/test/sv-gaps/status.json`): any regression against the recorded baseline fails the nightly run, while newly passing stress-test targets are surfaced in the GitHub Actions step summary and report artifacts.
