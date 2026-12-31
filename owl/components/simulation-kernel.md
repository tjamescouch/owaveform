# simulation-kernel

two-pass lexical and hierarchical elaborator, ieee 1364/1800 context-determined width and signedness engine, and four-state event-driven verilog/systemverilog simulator.

## state

- hierarchical lexical scope tree (`LexScope`) of packages, module instances, and labeled or numbered `generate` blocks holding folded `Constant` parameters, `typedef` layouts, signals, unpacked memories, functions, and tasks
- flattened runtime `Design` containing `Signal` descriptors (`value`, `xmask`, `zmask`, `twoState`, and `wide`/`wideX`/`wideZ` word planes), `Memory` arrays, declaration initializers, continuous assignments, and behavioral `ProcDef` processes
- stratified event-wheel simulation state (`time`, active wakeup queue, non-blocking assignment queue, process generator frames, `$monitor` watches, `$display` output lines, and per-signal `[time, value, xmask?, wideVal?, wideX?]` change lists)

## capabilities

- elaborate module, interface/modport, package, and `generate` hierarchies in two passes so forward and cross-sibling hierarchical paths (`u0.tap`, `loop[2].fn(x)`, `pkg::sym`) resolve independent of declaration order
- flatten `struct packed`, `union packed`, multi-dimensional packed arrays, non-zero vector lower bounds (`[8:1]`, `[5:-2]`), and `'{...}` assignment patterns into exact bit/part/`+:` slices at elaboration
- evaluate constant functions at elaboration with a `1,000,000`-statement and `64`-call-depth guard
- propagate context-determined widths and signedness together with Icarus 13.0's five-level unsized-constant mode (`SIZED < UNSIZED < EXPAND < LOSSLESS < UPSIZE`) through one shared 4-state `BigInt` operator table (`ops.ts`) across arbitrary vector widths
- simulate 4-state (`0`, `1`, `x`, `z`) event-driven execution with active-to-nba delta cycles, `#n` delays, `@(posedge/negedge)` bit-0 and bit-select triggers, tristate `inout` resolution up to `1,024` bits, `$display`/`$write`/`$monitor`/`$sformatf`, `$clog2`/`$bits`, `$countones`/`$onehot`/`$onehot0`/`$isunknown`, and immediate `assert`/`assume`/`cover`
- store and simulate unpacked 1d/2d memories with constant or dynamic word and bit/part-slice reads and writes [partial: unpacked memory elements remain 2-state, folding x and z to 0 on write and reading 0 before initialization]
- execute pure `<=32`-bit function bodies and index/display expressions via compiled javascript closures alongside the dual-plane interpreter (`interpret: true`) [partial: statement-level process compilation is not-implemented; processes execute through the generator interpreter]
- simulate full ieee 1800 oop classes, unpacked structs/unions, `automatic` tasks, and in-source concurrent `assert property` sva blocks [not-implemented: refused by name at parse or elaboration; concurrent temporal properties over vcd traces are verified by vcd-oracle]

## interfaces

exposes:

- `elaborate(ast, topModule?)` returning an elaborated `Design`
- `simulate(design, options?)` and `Kernel` returning `SimResult` (`signals`, `changes`, `trace`, `output`, `warnings`, `steps`, `endTime`, `finished`, `toJSON()`)
- shared width, signedness, constant, and 4-state operator primitives (`ops.ts`, `selfWidth`, `selfSigned`, `assignCtx`, `caseCtx`, `cmpCtx`, `formatDisplay`)

depends on:

- [verilog-grammar](verilog-grammar.md) for parsed `Design` asts and expression/statement node types

## invariants

- compiled and interpreted execution modes agree bit-for-bit across all unary and binary operators at narrow (`1..32`-bit) and wide (`>32`-bit) widths
- every 4-state signal seeds an explicit `t = 0` change-list entry (`x` unless initialized or 2-state) and settles pure wiring aliases before behavioral processes start
- combinational feedback loops that do not stabilize trip a bounded wakeup/delta guard (`max(100,000, 1,000 * assigns)`) with an explicit warning rather than hanging the host thread
