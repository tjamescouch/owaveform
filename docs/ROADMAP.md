# owaveform — roadmap: from simulation to synthesis

**Status (2026-12-20):** stages 1–5 shipped; stage 6 (browser-native place-and-route and bitstream) is the long-horizon summit. The product plan
(`plan.md`) is the historical record of v0.1 ("not a synthesis tool" was the
honest v1 scope line); this file is the forward arc that supersedes it.
Decisions land in `DECISIONS.md` as they are made; LRM deviations stay in
`SEMANTICS.md`.

The layout mirrors sel's: a front page (`README.md`), a reference
(`SEMANTICS.md`), the detail and history (`DECISIONS.md`), and this file —
what we are walking toward and how each step is checked.

## Thesis

Synthesis is mostly a trust problem. The algorithms are known; the reason
engineers fear their synthesis tool is that nobody can check a netlist by
hand. owaveform already owns the answer: a simulator with a differential
culture (Icarus as oracle, frozen fuzz corpora, bit-for-bit CI). So every
synthesis pass lands the way every language feature always has:

> run the design before the pass and after it, in our own kernel, and demand
> bit-identical `$display` output; fuzz it; keep Icarus as the outside
> referee. A pass that cannot survive that does not merge.

The second advantage is scope. General Verilog synthesis drowns in corner
cases, but [sel2rtl](https://github.com/tjamescouch/sel2rtl) emits a
disciplined subset — `assign` datapaths, `@(posedge)` FSMs with nonblocking
assigns, memories with ROM-style `initial` init. The synthesizable subset
**is** that subset, growing outward exactly as the simulator's subset did.
Anything outside it fails loudly with a `SynthError` naming the construct;
silently wrong netlists are the one unforgivable output.

## The stages

Each stage is useful on its own; none requires the next.

1. **Netlist IR + verified round-trip** _(done, 2026-12-16)_. Elaborated
   design → word-level netlist of single-operation cells (ops, muxes, DFFs,
   memory ports) → re-emitted Verilog. No optimization. The check: every
   fixture simulates bit-identically before and after the trip, original
   testbench unchanged; with Icarus installed, the emitted netlist is also
   checked to mean the same thing to both simulators. All seven sel2rtl
   artifacts round-trip. The width/signedness calculus is the kernel's own —
   single-sourced, so the two can't drift.
2. **Kernel signed-width repair** _(done, 2026-12-16)_. Stage 1's
   differential digging found the kernel's signed support deviated from
   Icarus outside the all-32-bit shape (narrow signed signals read
   zero-extended into arithmetic; static-width reinterpretation where the
   LRM widens the context). The oracle was right: both evaluators now
   implement context-determined widths per IEEE 1364-2005 §5.4/5.5 (see
   SEMANTICS.md), pinned by directed differential tests
   (`kernel/test/signed-width.test.ts`) and a new frozen diffuzz signed-mode
   corpus (s-seeds 2001–2100: mixed widths/signedness, unpadded comparisons,
   `>>>`, signed division). synth builds each context group's cells at the
   group's width and signedness, and the narrow-signed refusal is lifted.
3. **Passes** _(done, 2026-12-16)_. Constant folding, common-subexpression
   sharing, dead-cell sweep (`packages/synth/src/passes.ts`), landed as one
   verified unit rather than one per PR — the harness came first and all
   three run under it. Each pass, and the composed `optimize`, must
   preserve behaviour seed-for-seed: the round-trip fixtures simulate
   bit-identically before and after, and diffuzz designs (plain and signed
   corpora; async-reset flops and reductions joined the subset to admit
   them, 60/60 synthesizable) agree trace-for-trace among original RTL,
   raw netlist, and optimized netlist. On the seven sel2rtl artifacts
   optimize removes 6–18% of cells (block4: 1823 → 1499).
4. **Technology mapping** _(LUT networks done, 2026-12-17)_. The word
   netlist lowers to 4-input LUTs and per-bit flops
   (`packages/synth/src/techmap.ts`), re-implementing the kernel's width
   calculus at the bit level; two backends from one mapped network
   (`mapped.ts`): structural Verilog over simulation primitives, and
   Yosys-format JSON over the ECP5 cells (`LUT4`, `TRELLIS_FF`) that
   nextpnr-ecp5 places. The check is the house rule: every in-subset
   fixture simulates bit-identically against the original in our kernel
   and in Icarus, and the diffuzz corpora hold as refinement (mapped
   flops power up at REGSET like a configured ECP5, so defined RTL bits
   must match exactly and x bits constrain nothing -- D18). Multiplies map
   to MULT18X18D blocks _(stage 4.5, 2026-12-19, D20)_. Registered
   memory reads map to DP16KD _(stage 4.5, 2026-12-19, D21)_; asynchronous
   reads are refused by name. sel2rtl's board Makefile still drives the
   yosys `synth_ecp5` flow, because its top instantiates submodules.
5. **Timing and resources in the viewer** _(done, 2026-12-20, D26)_. Static
   timing on the mapped netlist (`packages/synth/src/timing.ts`) propagates
   fanout-aware wire and ECP5-6 cell delays across `LUT4`, `TRELLIS_FF`,
   `MULT18X18D`, and `DP16KD` primitives, reporting resource and logic-level
   counts, reg-to-reg $f_{\max}$, named RTL hop-by-hop critical paths, and
   setup/hold slack in `#timingBar` right above the waveforms. Toggling
   `GATE TIMING` runs a picosecond 4-state inertial event simulator
   (`packages/synth/src/timed-sim.ts`) over the mapped network so combinational
   bounces and overclocked setup/hold `X`-injection appear directly on the
   `ps`/`ns`/`us` waveform ruler.
6. **The summit.** Browser-native place-and-route and an iCE40 bitstream
   (the format is fully documented, thanks to IceStorm). Year-scale, not
   week-scale; stages 1–5 do not wait for it, and WASM-nextpnr covers the
   gap meanwhile.

## The demo this is for

A network trained in sel, compiled to fixed point by sel2rtl, synthesized by
owaveform, running on FPGA hardware. The first board is the iCESugar-Pro
(ECP5 LFE5U-25F, landing ~mid-January): sel2rtl's `boards/icesugar-pro`
already holds the UART-wrapped transformer block, verified bit-for-bit
against the Python reference in both simulators before any bitstream
exists, plus the LPF and the yosys/nextpnr flow for the burn itself. The sequential MAC engine
(memories + FSM, one MAC per cycle) is already the right architecture for an
UP5K's 8 DSPs and SPRAM — the unrolled combinational style never was. Every
layer of that stack differentially verified, every layer ours.

## What does not change

The working agreements (`CLAUDE.md`) hold: the semantics suite is the
constitution, Icarus is the oracle, the single-file build stays alive, small
PRs, benchmarks for performance claims. Synthesis is a new consumer of the
elaborated design, not a fork of it — `packages/synth` depends on
`packages/kernel`, never the reverse.
