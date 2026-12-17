# owaveform — roadmap: from simulation to synthesis

**Status (2026-12-16):** direction set; stage 1 in progress. The product plan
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

1. **Netlist IR + verified round-trip** _(in progress)_. Elaborated design →
   word-level netlist of single-operation cells (ops, muxes, DFFs, memory
   ports) → re-emitted Verilog. No optimization. The check: every fixture
   simulates bit-identically before and after the trip, original testbench
   unchanged. The width/signedness calculus is the kernel's own
   (`exprWidth`/`exprSigned`) — single-sourced, so the two can't drift.
2. **Kernel signed-width repair.** Stage 1's differential digging found the
   kernel's signed support deviates from Icarus outside the all-32-bit shape
   (narrow signed signals read zero-extended into arithmetic; static-width
   reinterpretation where the LRM widens the context — see SEMANTICS.md,
   2026-12-16 entry). The oracle is right: implement context-determined
   widths in both evaluators, matched by diffuzz with signed narrow operands
   added to the generator. Until then synth refuses narrow signed signals
   loudly.
3. **Passes.** Constant folding, dead-cell sweep, common-subexpression
   sharing. One pass per PR, each differentially fuzzed (diffuzz generates
   the RTL; the pass must preserve its behaviour seed-for-seed). Payoff
   beyond synthesis: the kernel can simulate the simplified netlist faster.
4. **Technology mapping.** Cells → gates → k-input LUTs (FlowMap is
   polynomial and well-trodden). Emit Yosys-compatible JSON here and
   nextpnr — which runs as WASM — can place-and-route for a real iCE40
   without us writing a placer. This is the escape hatch to hardware.
5. **Timing and resources in the viewer.** Static timing on the mapped
   netlist is graph traversal with cell delays. The browser feature nothing
   else offers: paste RTL, see LUT/FF/DSP counts and the critical path,
   zero install, next to the waveforms.
6. **The summit.** Browser-native place-and-route and an iCE40 bitstream
   (the format is fully documented, thanks to IceStorm). Year-scale, not
   week-scale; stages 1–5 do not wait for it, and WASM-nextpnr covers the
   gap meanwhile.

## The demo this is for

A network trained in sel, compiled to fixed point by sel2rtl, synthesized by
owaveform, running on an $8 iCE40 board. The sequential MAC engine
(memories + FSM, one MAC per cycle) is already the right architecture for an
UP5K's 8 DSPs and SPRAM — the unrolled combinational style never was. Every
layer of that stack differentially verified, every layer ours.

## What does not change

The working agreements (`CLAUDE.md`) hold: the semantics suite is the
constitution, Icarus is the oracle, the single-file build stays alive, small
PRs, benchmarks for performance claims. Synthesis is a new consumer of the
elaborated design, not a fork of it — `packages/synth` depends on
`packages/kernel`, never the reverse.
