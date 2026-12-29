# app

browser workbench uniting the source editor, multi-file project loader, simulator, timing bar, hardware board menu, share links, offline pwa shell, and standalone single-file build.

## state

- active workspace source: either a single-file editor buffer (seeded from `#src=`, persisted browser session state, or built-in `DEMO` / `EXAMPLES`) or an open `LoadedProject` (`activeProject`: file map, manifest or auto-discovery metadata, selected `rootModule`, and project file tree)
- simulation and timing snapshots (`lastSim`, `lastTiming`, `lastSynth`), target clock frequency in MHz (`1`..`2000`, default `100`), max cycles (`1`..`100000`, default `96`), and `gateTimingOn` toggle
- layout view mode (`wave`, `code`, or `split`, collapsing `split` to single-pane `wave` on narrow phone viewports)
- connected FPGA board session (`activeJtag`, `activeBoardInfo`, `laDepth` `4`..`1024`, and `lastGeneratedLaSignals`)

## capabilities

- edit Verilog/SystemVerilog source with live parse-error diagnostics (`#parseErr`), textarea fallback in headless environments, `$display` console output (`#console`), and `Ctrl+Enter` / `Cmd+Enter` instant re-simulation [partial: the single-file editor buffer has no backing directory and skips unresolved `` `include `` directives with a warning; multi-file project mode resolves project includes]
- open local project folders, `.zip` archives (with an in-memory RFC 1951 `deflate-raw` decompressor fallback when native stream decompression is unavailable), `.owave-project.json` bundles, multi-file selections, `.vcd` dumps, or `.owave.json` session sidecars via `Open` or drag-and-drop, and switch top/testbench roots live
- compute and display live ECP5 static timing (`LUT4`/`FF`/`CCU2C`/`DSP`/`BRAM` counts, `fmax`, critical-path delay, and setup/hold slack) in `#timingBar` beside the waveforms, export structural `.v` and ECP5 `.json` netlists, and toggle `Gate timing` to render picosecond inertial glitches and setup/hold `X`-injection
- share single-file designs via compressed `#src=` URL fragments, multi-file projects via pruned `#proj=` URL fragments up to `8,192` characters (automatically downloading a self-verifying `.owave-project.json` bundle when a `#proj=` URL exceeds `8,192` characters), and public `.vcd` captures via `?vcd=<https-url>` / `#vcd=<https-url>` links (restricted to `https://` or local `http://localhost` / `http://127.0.0.1`, auto-selecting and fitting all signals with optional `&signed=<sig>` radix hints), hot-reloading `#src=`, `#proj=`, and `#vcd=` on `hashchange` in an already-open tab
- persist and restore source, cycle bounds, and `WaveSession` state across reloads without clobbering saved viewer state during initial boot autosave, and cache the application offline via a service worker (`sw.js`)
- connect to an ECP5 board from the `Board` menu to probe `IDCODE`/status, load volatile SRAM `.bit` files, flash persistent 4 KB SPI NOR sectors (gated by explicit user confirmation), export `owave_jtag_la.v`, capture multi-cycle `'OWLA'` traces, or poll 32 live `ER1` register snapshots directly into the waveform pane
- build a zero-dependency standalone `dist/waveform.html` file with pre-generated parser and all assets inlined (`pnpm build:single`), superseding `docs/waveform.html` [deprecated: `docs/waveform.html` is kept frozen as a historical v0 prototype; `pnpm build:single` produces `dist/waveform.html`]

## interfaces

exposes:

- web application UI (`index.html`, `?vcd=<url>`, `#vcd=<url>`, `#src=<lz>`, `#proj=<lz>`)
- `pnpm dev` / `pnpm --filter @owaveform/app build` - standard web bundle and PWA assets
- `pnpm build:single` - self-contained single-file `dist/waveform.html`

depends on:

- [grammar](grammar.md) - preprocesses and parses single-file editor buffers
- [kernel](kernel.md) - elaborates and simulates single-file designs
- [project](project.md) - compiles, simulates, and bundles multi-file projects
- [synth](synth.md) - runs live synthesis, STA, netlist export, DUT extraction, and picosecond gate simulation
- [vcd](vcd.md) - streams imported `.vcd` files and hardware JTAG captures
- [wave-view](wave-view.md) - renders simulation, gate-timing, VCD, and silicon waveforms
- [fpga](fpga.md) - drives WebHID JTAG programming and `JTAGG` capture

## invariants

- persisted browser viewer session state (`displayed` signals, radices, markers, zoom) is captured before the initial boot `run()` autosaves, preventing boot-order session clobbering
- `dist/waveform.html` executes completely offline from a `file://` or static origin with zero external script or module requests
- persistent SPI flash writes from the UI always require explicit user confirmation unless invoked through test hooks with `skipConfirm = true`
