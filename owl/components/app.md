# app

browser workbench uniting the source editor, multi-file project loader, simulator, timing bar, hardware board menu, share links, remote vcd loader, offline pwa shell, and standalone single-file build.

## state

- active workspace source: either a single-file editor buffer (seeded from `#src=`, persisted browser session state, or built-in examples) or an open multi-file project (file map, manifest or auto-discovery metadata, selected root module, and project file tree)
- simulation and timing state: latest RTL simulation result, static timing report, target clock frequency in MHz (`1`..`2000`, default `100`), max cycles (`1`..`100000`, default `96`), and `Gate timing` toggle
- responsive layout mode (`wave`, `code`, or `split`, collapsing `split` to single-pane `wave` on narrow phone viewports)
- connected FPGA board session (active JTAG transport, probed board summary, logic-analyzer capture depth `4`..`1024`, and generated probe signal list)

## capabilities

- edit Verilog and SystemVerilog source with live parse-error diagnostics, headless textarea fallback, `$display` console output, and `Ctrl+Enter` / `Cmd+Enter` instant re-simulation [partial: single-file editor mode has no backing directory and skips unresolved `` `include `` directives with a warning; multi-file project mode resolves project includes]
- open local project folders, `.zip` archives (including an in-memory RFC 1951 `deflate-raw` decompressor fallback when native stream decompression is unavailable), `.owave-project.json` bundles, multi-file selections, `.vcd` dumps, or `.owave.json` session sidecars via file picker or drag-and-drop, and switch top or testbench roots live
- compute and display live ECP5 static timing (`LUT4`/`FF`/`CCU2C`/`DSP`/`BRAM` counts, `fmax`, critical-path delay, and setup/hold slack) beside the waveforms, export structural `.v` and ECP5 `.json` netlists, and toggle `Gate timing` to render picosecond inertial glitches and setup/hold `X`-injection
- share single-file designs via compressed `#src=` URL fragments, multi-file projects via pruned `#proj=` URL fragments up to `8,192` characters (automatically downloading a `.owave-project.json` bundle when `#proj=` exceeds `8,192` characters), and remote `.vcd` captures via one-click `?vcd=<url>` or `#vcd=<url>` links (restricted to `https://` or local `http://localhost` / `http://127.0.0.1`, auto-selecting and fitting all signals with optional `&signed=<sig>` radix hints), hot-reloading `#src=`, `#proj=`, and `#vcd=` on `hashchange`
- persist and restore source, cycle bounds, and waveform viewer session state across reloads without clobbering saved signal layouts during initial boot autosave, and cache the application offline via a service worker
- connect to an ECP5 board from the `Board` menu to probe `IDCODE` and status, load volatile SRAM `.bit` files, flash persistent `4 KB` SPI NOR sectors (gated by explicit user confirmation), export `owave_jtag_la.v`, capture multi-cycle `'OWLA'` silicon traces, or poll `32` live `ER1` register snapshots directly into the waveform pane
- build a zero-dependency standalone `dist/waveform.html` file with pre-generated parser and all assets inlined (`pnpm build:single`) [deprecated: `docs/waveform.html` is kept frozen as a historical v0 prototype; `pnpm build:single` produces `dist/waveform.html`]

## interfaces

exposes:

- web application UI (`index.html`, `?vcd=<url>`, `#vcd=<url>`, `#src=<lz>`, `#proj=<lz>`)
- standard web bundle + PWA build (`pnpm --filter @owaveform/app build`) and standalone single-file build (`pnpm build:single` -> `dist/waveform.html`)

depends on:

- [grammar](grammar.md), [kernel](kernel.md), [project](project.md), [synth](synth.md), [vcd](vcd.md), [wave-view](wave-view.md), and [fpga](fpga.md)

## invariants

- persisted viewer session state (displayed signals, radices, markers, zoom) is captured before the initial boot simulation autosaves, preventing boot-order session clobbering
- `dist/waveform.html` executes completely offline from a `file://` or static origin with zero external script or module requests
- persistent SPI flash writes from the UI always require explicit user confirmation unless invoked through automated test hooks with `skipConfirm = true`
