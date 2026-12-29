# project

multi-file verilog and systemverilog project compiler, manifest and folder auto-discovery, self-verifying bundle packager, and command-line runner.

## state

- parsed `ProjectManifest` (`version: 1`, `owaveform`, `files`, optional `top`, `testbench`, `includeDirs`, `defines`) or auto-discovered virtual file map (`Record<string, string>`)
- compiled project state (`CompiledProject`): normalized file map, topologically ordered compilation list, cross-file line origin table, combined syntax tree, elaborated `Design`, discovered `modules` map, `candidateRoots`, selected `rootModule`, and pruned `reachableFiles` closure
- portable `ProjectBundle` (`version: 1`, `manifest`, pruned `files`, per-file SHA-256 digests, and bundle-level SHA-256 `hash`)

## capabilities

- discover `.v` and `.sv` sources plus `.vh` and `.svh` include directories automatically from plain folders or archives when `owaveform.json` is absent, ordering package-defining files ahead of package consumers
- validate `owaveform.json` manifests strictly, rejecting path traversal (`..`), missing declared files, and cross-file duplicate module or package definitions (`DUPLICATE_MODULE`, `DUPLICATE_PACKAGE`) with both `<file>:<line>` locations [partial: plain-folder auto-discovery without `owaveform.json` compiles the first duplicate sibling testbench module by default while keeping the remaining testbenches selectable]
- preprocess multiple source files in order with shared `` `define `` macro state and scoped relative plus `includeDirs` `` `include `` resolution, translating syntax and elaboration error line numbers back to original `<file>:<line>` locations
- select `rootModule` automatically (preferring explicit `--top` -> `manifest.testbench` -> `manifest.top` -> uninstantiated testbench root -> unique top module) and compute the minimal `reachableFiles` set of modules, interfaces, packages, and included headers
- package a project into a pruned, SHA-256-verified `.owave-project.json` bundle and verify bundle integrity on load, flagging tampering or truncation
- simulate multi-file projects, run side-by-side differential comparisons (`$display` + 4-state signal traces in both compiled and interpreted modes) against Icarus Verilog 13.0 via `--diff-icarus`, and synthesize multi-file RTL or automatically extracted testbench DUT assemblies via `--synth`

## interfaces

exposes:

- `parseManifest(jsonText)` - validate and normalize an `owaveform.json` string
- `compileProject(input, options?)` - preprocess, parse, and elaborate a multi-file `ProjectInput`
- `simulateProject(input, options?)` - compile and simulate a project, returning `{ compiled, sim }`
- `synthesizeProject(input, options?)` - compile, optionally extract DUT instance(s) from a behavioral testbench, synthesize, optimize, technology-map, and run STA, exposing `toVerilog()`, `toMappedVerilog()`, and `toMappedJson()`
- `createProjectBundle(input, options?)` / `parseProjectBundle(jsonText)` - build and SHA-256-verify pruned project bundles
- `pnpm project <owaveform.json|dir> [--top <mod>] [--diff-icarus] [--synth] [--dut <inst>] [--mhz <n>] [--merge-names] [--emit-verilog <f|->] [--emit-mapped <f|->] [--emit-json <f|->]` - Node CLI entry point

depends on:

- [grammar](grammar.md) - runs `preprocess` and `parse` across project files
- [kernel](kernel.md) - elaborates and simulates combined compilation units
- [synth](synth.md) - extracts testbench DUTs, lowers netlists, maps ECP5 primitives, and analyzes timing

## invariants

- public `@owaveform/project` APIs (`index.ts`) use zero Node.js or DOM globals so the same compiler runs identically in browsers and Node
- `createProjectBundle` excludes every unreachable source, package, and header outside the active root closure and produces deterministic SHA-256 hashes
- a 50-module, `>= 3,000`-signal multi-file project loads, preprocesses, parses, elaborates, and initializes `t = 0` in under `1,000 ms` locally (`2,500 ms` on shared CI runners)
