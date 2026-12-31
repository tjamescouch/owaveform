# project-compiler

multi-file verilog and systemverilog project loader, cross-file preprocessor and package dependency orderer, sha-256 bundle packager, and cli runner.

## state

- validated `owaveform.json` v1 `ProjectManifest` (`files`, `includeDirs`, `defines`, `top`, `testbenches`) and normalized posix file map
- cross-file module and package location indices (`Map<string, ModuleLocation>`), include dependency graph, and active root reachability closure (`reachableFiles`)
- self-verifying `ProjectBundle` payload (`owaveformBundle: 1`, `manifest`, pruned `files`, and `sha256:<64-hex>` `contentHash`)

## capabilities

- load multi-file projects from an explicit `owaveform.json` manifest or auto-discover `.v`/`.sv` sources and `.vh`/`.svh` headers from directories and `.zip` archives
- topologically order auto-discovered `.sv` files so `package` declarations compile ahead of modules and packages that import or reference `pkg::` symbols
- remap parse and elaboration errors across concatenated files and nested `` `include `` headers back to original `<file>:<line>:<col>` diagnostics, naming duplicate modules or packages with both source locations
- prune unreachable source and package files from the selected top/testbench closure and compute deterministic pure-typescript `sha256` content digests for `#proj=` share links and `.owave-project.json` bundles
- run multi-file simulation, ecp5 synthesis (`--synth`, `--emit-verilog`, `--emit-mapped`, `--emit-json`), vcd export and comparison (`--dump-vcd`, `--diff-vcd`), and live differential checks against `iverilog` 13.0 (`--diff-icarus`) from the `pnpm project` cli

## interfaces

exposes:

- browser-safe api (`compileProject`, `simulateProject`, `synthesizeProject`, `createProjectBundle`, `parseProjectBundle`, `parseManifest`, `normalizeProjectPath`, `orderFilesByPackages`)
- node-only disk and oracle api (`loadProjectFromDisk`, `diffProjectWithIcarus`, `hasIcarus`) and `packages/project/src/cli.ts`

depends on:

- [verilog-grammar](verilog-grammar.md) for preprocessing and parsing
- [simulation-kernel](simulation-kernel.md) for elaboration and simulation
- [ecp5-synthesizer](ecp5-synthesizer.md) for hierarchical and extracted-dut project synthesis
- [vcd-oracle](vcd-oracle.md) for vcd export and differential trace comparison

## invariants

- path normalization rejects null bytes, backslashes, absolute paths, windows drive letters, symlinks, and `..` root escapes with `ProjectError` (`INVALID_PATH`)
- `diffProjectWithIcarus` compares both `$display` transcripts and 4-state vcd waveforms across compiled and interpreted kernel modes against pinned `iverilog` 13.0
- loading a bundle whose files or manifest were modified after hashing surfaces an explicit `contentHash` mismatch warning
