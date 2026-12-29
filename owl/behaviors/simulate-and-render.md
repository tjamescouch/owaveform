# simulate-and-render

how single-file buffers, multi-file projects, and external vcd dumps become interactive 4-state waveforms on screen.

## flow

1. On boot or `hashchange`, `app` selects the active input from `?vcd=` / `#vcd=` (remote `https://` or localhost `.vcd` URL fetched, auto-populated across all signals, and fitted full-width), `#proj=` (compressed multi-file bundle), `#src=` (compressed single-file source), persisted browser session storage (capturing any saved `WaveSession` before initial autosave), or the built-in demo design.
2. When the user opens or drops a folder, `.zip` archive, `.owave-project.json` bundle, or multiple `.v`/`.sv` files, `app` normalizes paths (extracting `.zip` entries in memory) and hands the virtual file map to `compileProject`.
3. For a single-file buffer, `grammar.preprocess` expands macros and conditionals and `grammar.parse` builds the `Design` syntax tree; for a multi-file project, `project` orders package files first (when auto-discovered), resolves cross-file `` `include `` headers and shared macros, and maps every line back to `<file>:<line>`.
4. `kernel.elaborate` runs Pass 1 (building lexical scopes, evaluating parameters, `enum` members, constant functions, and `generate` blocks, and registering signals, memories, and function headers) followed by Pass 2 (resolving hierarchical references, rebasing non-zero `[msb:lsb]` bounds, flattening packed structs/unions/arrays, and wiring ports).
5. `kernel.simulate` seeds `t = 0` values (`x` for 4-state signals, `0` for 2-state variables, settling passive wiring without spurious edges), auto-drives `clk` and `rst` if no testbench writes them, and advances the time wheel (`active` -> `NBA` -> next delta) until `$finish`, `$stop`, or `maxTime`.
6. Alternatively, when the user opens or drops a `.vcd` file, `vcd.VcdParser` streams the file into a `VcdDoc` with 4-state change lists up to `4,096` bits wide.
7. `app` passes the resulting `WaveSignal` catalog, `ChangeList` map, and time-axis mode (`cycles` or `ticks`) to `wave-view`, restores or preserves the user's signal selection, radices, colors, and markers, and writes `$display` output and warnings to `#console`.
8. `wave-view` binary-searches only the visible `[tStart, tEnd]` window (plus a 1-screen margin), bins sub-pixel toggles into LOD bands, batches colored definite segments and red double-rail `x` segments, and renders the waveform and hierarchy gutter within a `< 16 ms` frame budget.

## failure modes

- **Preprocessor, syntax, or elaboration error**: the failing `<file>:<line>` message renders in `#parseErr` (and inline editor lint squiggles for single-file errors) while leaving the previous valid waveform intact on screen.
- **Unresolved `` `include `` in single-buffer mode**: `preprocess` emits a warning and skips the directive in single-file mode; in multi-file project mode `compileProject` throws a `ProjectError` naming the missing header and include search paths.
- **Combinational oscillation or infinite procedural loop**: if a time step exceeds `max(100_000, 1_000 * assigns)` active wakeups or `10,000` delta cycles, `kernel` emits a `combinational loop did not settle` warning and advances to the next scheduled timestamp instead of freezing the tab; procedural `for`/`while`/`repeat` loops abort after `1,000,000` iterations.
- **Testbench never calls `$finish`**: simulation stops cleanly at `maxTime` (bounded by the UI `Max cycles` setting) and records a truncation warning.
- **Corrupted `#proj=` link, disallowed/unreachable `?vcd=` URL, or tampered `.owave-project.json` bundle**: `validateRemoteVcdUrl` rejects non-`https://` (non-localhost) schemes and failed HTTP responses, `parseProjectBundle` detects invalid JSON or a SHA-256 digest mismatch, and `app` surfaces the load error in `#status` and `#parseErr` without overwriting the current session.
