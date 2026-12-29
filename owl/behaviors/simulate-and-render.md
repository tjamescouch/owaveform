# simulate-and-render

how single-file buffers, multi-file projects, and local or remote vcd dumps become interactive 4-state waveforms on screen.

## flow

1. on boot or `hashchange`, [app](../components/app.md) selects the active input from `?vcd=` / `#vcd=` (remote `https://` or localhost `.vcd` URL fetched, auto-populated across all signals, and fitted full-width with optional `&signed=` radix hints), `#proj=` (compressed multi-file bundle), `#src=` (compressed single-file source), persisted browser session storage (capturing saved viewer state before initial autosave), or the built-in demo design.
2. when the user opens or drops a folder, `.zip` archive, `.owave-project.json` bundle, or multiple `.v`/`.sv` files, paths are normalized in memory and handed to [project](../components/project.md).
3. for a single-file buffer, [grammar](../components/grammar.md) expands macros and conditionals and parses the compilation-unit syntax tree; for a multi-file project, [project](../components/project.md) orders package files ahead of consumers, resolves cross-file `` `include `` headers and shared macros, and maps every line back to `<file>:<line>`.
4. [kernel](../components/kernel.md) elaborates the design in two passes—evaluating parameters, `enum` members, constant functions, and `generate` blocks in pass 1, then resolving hierarchical references, rebasing `[msb:lsb]` bounds, flattening packed types, and wiring ports in pass 2.
5. [kernel](../components/kernel.md) seeds `t = 0` values (`x` for 4-state signals, `0` for 2-state variables, settling passive wiring without spurious edges), auto-drives `clk` and `rst` when undriven, and advances the event wheel (`active` -> `NBA` -> next delta) until `$finish`, `$stop`, or `maxTime`.
6. when opening a local or remote `.vcd` capture instead of RTL, [vcd](../components/vcd.md) streams the dump into 4-state change lists up to `4,096` bits wide.
7. [app](../components/app.md) passes the signal catalog, change lists, and time-axis mode (`cycles` or `ticks`) to [wave-view](../components/wave-view.md), preserves or restores displayed signals, radices, colors, and markers, and displays `$display` lines and warnings in the console pane.
8. [wave-view](../components/wave-view.md) binary-searches only the visible `[tStart, tEnd]` window (plus a 1-screen prefetch margin), collapses sub-pixel toggles into LOD bands, batches colored definite segments and red double-rail `x` segments, and renders within a `< 16 ms` frame budget.

## failure modes

- preprocessor, syntax, or elaboration error: failing `<file>:<line>` diagnostic renders in the error bar and editor gutter while keeping the previous valid waveform intact on screen.
- unresolved `` `include `` in single-buffer mode: preprocessor emits a warning and skips the directive in single-file mode; in multi-file project mode, compilation fails naming the missing header and search paths.
- combinational oscillation or infinite procedural loop: if a time step exceeds `max(100_000, 1_000 * assigns)` active wakeups or `10,000` delta cycles, the simulator emits a combinational-loop warning and advances to the next scheduled timestamp; procedural loops abort after `1,000,000` iterations.
- testbench never calls `$finish`: simulation stops cleanly at `maxTime` (bounded by `Max cycles`) and records a truncation warning.
- corrupted `#proj=` link, disallowed/unreachable `?vcd=` URL, or tampered `.owave-project.json` bundle: remote VCD loader rejects non-`https://` (non-localhost) schemes and HTTP errors, bundle verification detects invalid JSON or SHA-256 mismatches, and the UI surfaces the error without overwriting the active session.
