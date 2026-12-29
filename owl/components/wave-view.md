# wave-view

framework-free embeddable waveform logic-analyzer component with windowed level-of-detail geometry and 4-state bus formatting.

## state

- loaded `WaveData` catalog (`WaveSignal[]` with `name`, `width`, `lsb`, `isClk`, `sawXZ`), per-signal `ChangeList` arrays, simulation `endTime`, and active time-axis mode (`cycles`, `ticks`, or picosecond `ps`)
- interactive `WaveSession` state: ordered `displayed` signal paths, collapsed hierarchy prefixes, substring search filter, per-signal `Radix` (`hex`, `dec`, `bin`, `signed`, `ascii`), per-signal palette color index (`7`-color palette), cursor time, named markers `A`–`H` with `Δ` table visibility, visible `[tStart, tEnd]` viewport, and drag mode (`pan` or `zoom`)
- cached visible-window line geometry batches (one batched geometry per color plus one shared red double-rail batch for `x`/`z` spans) with a 1-screen horizontal prefetch margin

## capabilities

- build visible-window 1-bit and multi-bit bus lane geometry (`bitLaneGeom`, `busLaneGeom`) directly from sparse change lists, collapsing sub-pixel high-frequency transitions into level-of-detail activity bands and rendering unknown (`xmask != 0`) intervals as red double-rails
- format narrow (`<= 32`-bit) and wide (`> 32`-bit, up to `4,096`-bit) 4-state values at any timestamp via binary search (`entryAt`) across `hex`, `dec`, `bin`, `signed`, and `ascii` radices with per-digit/per-bit `x` rendering
- derive a collapsible module/scope gutter tree from dotted hierarchical signal names with substring filtering, same-scope drag-and-drop lane reordering, and signal add/remove controls [partial: internal viewer DOM elements still bind prototype element IDs rather than scoped CSS classes]
- navigate waveforms via wheel/pinch zoom, modal `PAN`/`ZOOM` pointer drag (`Shift` inverts mode), previous/next transition edge stepping (`prevChange`, `nextChange`), `Fit` (`F`), and named markers `A`–`H` with pairwise time-delta readouts
- render dynamic `1-2-5` timing rulers in cycles, raw VCD ticks, or `ps`/`ns`/`us` physical units
- serialize and restore `WaveSession` snapshots and notify host containers via `onSessionChange` callbacks

## interfaces

exposes:

- `WaveView` (`setData`, `addSignals`, `getSession`, `setSession`, `fit`, `resize`, `destroy`, `onSessionChange`, `stretchLanes`) - embeddable viewer class mounted on a container `HTMLElement`
- pure geometry builders (`bitLaneGeom`, `busLaneGeom`, `nextChange`, `prevChange`)
- pure 4-state formatters and time queries (`fmtVal`, `fmtT`, `fmtDelta`, `fmtPs`, `valueAt`, `xmaskAt`, `wideValueAt`, `wideXmaskAt`, `entryAt`, `gridSpacing`)
- pure hierarchy tree projection (`rows`, `visibleSignals`)

## invariants

- worst-case full-viewport geometry rebuild across `500` lanes and `1,000,000` transitions completes in `< 16 ms` locally (`< 40 ms` on shared CI runners)
- panning within the cached margin without crossing a zoom-spacing bucket allocates zero new lane geometry
- `geom.ts`, `format.ts`, and `tree.ts` remain pure functions free of WebGL or DOM calls so geometry budgets and value formatting are testable headlessly
