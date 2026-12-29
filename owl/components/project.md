# project

multi-file verilog and systemverilog project compiler, manifest and folder auto-discovery, self-verifying bundle packager, and command-line runner.

## state

- parsed `owaveform.json` project manifest (`version: 1`, `files`, optional `top`, `testbench`, `includeDirs`, `defines`) or auto-discovered virtual file map
- compiled project state: normalized file map, topologically ordered compilation list, cross-file line origin table, combined syntax tree, elaborated design, discovered modules map, candidate roots, selected root module, and pruned reachable-file closure
- portable `.owave-project.json` bundle (`version: 1`, manifest, pruned source map, per-file SHA-256 digests, and bundle-level SHA-256 digest)

## capabilities

- discover `.v` and `.sv` sources plus `.vh` and `.svh` include directories automatically from plain folders or archives when `owaveform.json` is absent, ordering package-defining files ahead of package consumers
- validate `owaveform.json` manifests strictly, rejecting path traversal (`..`), missing declared files, and cross-file duplicate module or package definitions with both `<file>:<line>` locations [partial: plain-folder auto-discovery without `owaveform.json` compiles the first duplicate sibling testbench module by default while keeping the remaining testbenches selectable]
- preprocess multiple source files in order with shared `` `define `` macro state and scoped relative plus `includeDirs` `` `include `` resolution, translating syntax and elaboration error line numbers back to original `<file>:<line>` locations
- select the active root module automatically (preferring explicit `--top` -> `manifest.testbench` -> `manifest.top` -> uninstantiated testbench root -> unique top module) and compute the minimal reachable closure of modules, interfaces, packages, and included headers
- package a project into a pruned, SHA-256-verified `.owave-project.json` bundle and verify bundle integrity on load, flagging tampering or truncation
- simulate multi-file projects, run side-by-side differential comparisons (`$display` + 4-state signal traces in both compiled and interpreted modes) against Icarus Verilog 13.0 via `--diff-icarus`, and synthesize multi-file RTL or automatically extracted testbench DUT assemblies via `--synth`

## interfaces

exposes:

- multi-file manifest parser, project compiler, simulator, synthesizer, and SHA-256 bundle serializer/verifier
- `pnpm project <owaveform.json|dir> [--top <mod>] [--diff-icarus] [--synth] [--dut <inst>] [--mhz <n>] [--merge-names] [--emit-verilog <f|->] [--emit-mapped <f|->] [--emit-json <f|->]` command-line runner

depends on:

- [grammar](grammar.md) for preprocessing and parsing across project files
- [kernel](kernel.md) for elaborating and simulating combined compilation units
- [synth](synth.md) for testbench DUT extraction, netlist lowering, ECP5 mapping, and static timing

## invariants

- core project compilation, simulation, synthesis, and bundle verification use zero Node.js or DOM globals so the exact same pipeline runs in browsers and Node
- bundle packaging excludes every unreachable source, package, and header outside the active root closure and produces deterministic SHA-256 digests
- a 50-module, `>= 3,000`-signal multi-file project loads, preprocesses, parses, elaborates, and initializes `t = 0` in under `1,000 ms` locally (`2,500 ms` on shared CI runners)
