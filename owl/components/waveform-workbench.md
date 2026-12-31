# waveform-workbench

windowed lod three.js waveform viewer component and browser application shell combining live-linting verilog/systemverilog editing, multi-file project import, static timing inspection, and picosecond gate-timing visualization.

## state

- `WaveView` catalog hierarchy tree (`CatalogScopeNode`), opt-in displayed signal list, collapsed scope set, per-signal radix (`hex`, `dec`, `bin`, `signed`, `ascii`) and color overrides, named `A`–`H` markers with delta table, and orthographic viewport (`x0`, `pps`, `yOff`, `fit`)
- active `LoadedProject` or single-buffer editor source, simulation console transcript, `#timingBar` static timing / gate-timing snapshot, and `localStorage` / `.owave.json` session sidecar state

## capabilities

- build visible-window waveform line and activity-band geometries (`bitLaneGeom`, `busLaneGeom`) with per-pixel-column lod binning, red double-rail `x`/`z` rendering, and full `>32`-bit bus value formatting
- keep initial waveform display opt-in (`0` signals rendered until selected) with a virtualized signal catalog, wildcard search, and one-click scope or top-signal addition so `3,000+`-signal projects open without clutter or frame drops
- edit single-file sources or multi-file project trees in codemirror 6 (with headless textarea fallback) featuring 300 ms live syntax squiggles and clickable `<file>:<line>:<col>` error navigation
- import local project folders, `.zip` archives (via pure-typescript rfc 1951 `deflate-raw` decompression), `.owave-project.json` bundles, `.owave.json` sessions, and streaming `.vcd` dumps via file menus or drag-and-drop
- display live ecp5 resource counts (`LUT4`, `FF`, `DSP`, `BRAM`), `fmax`, critical-path hop tooltips, setup/hold slack, and toggleable `Gate timing` picosecond simulation (`ps`/`ns`/`us` ruler, bounce counter, and setup/hold violation console log)
- share single-file designs via `#src=` urls, multi-file projects via `#proj=` urls (up to `8,192` chars) or `.owave-project.json` downloads, and export synthesized `.synth.v` or `.ecp5.json` netlists

## interfaces

exposes:

- embeddable `WaveView` component and pure geometry/formatting/tree helpers (`bitLaneGeom`, `busLaneGeom`, `fmtVal`, `fmtPs`, `rows`) in `@owaveform/wave-view`
- web application shell (`packages/app`) building both standard static assets and standalone offline `dist/waveform.html` (`pnpm build:single`)

depends on:

- [verilog-grammar](verilog-grammar.md) for live editor syntax checking and single-file parsing
- [simulation-kernel](simulation-kernel.md) for in-browser rtl simulation
- [project-compiler](project-compiler.md) for folder/zip/bundle loading and `#proj=` sharing
- [ecp5-synthesizer](ecp5-synthesizer.md) for live `#timingBar` sta, netlist export, and `Gate timing` simulation
- [vcd-oracle](vcd-oracle.md) for streaming `.vcd` file import

## invariants

- visible-window geometry rebuilds over `500` lanes and `1,000,000` transitions stay within the `16 ms` 60 fps frame budget on the reference workstation (`40 ms` ci ceiling)
- single-run cycle input clamps at `100,000` cycles so browser tab memory remains bounded
- navigating to a new `#src=` or `#proj=` hash fragment in an already-open tab reloads the design and resets stale signal selections immediately
