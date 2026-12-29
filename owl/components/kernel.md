# kernel

two-pass lexical elaborator, unified 4-state width calculus, and event-driven simulation engine with zero dom dependencies.

## state

- hierarchical lexical scope tree (`LexScope`) covering `$unit`, packages, module instances, interfaces/modports, labeled and IEEE-numbered `generate` scopes (`genblkN`), functions, tasks, and named procedural blocks
- arbitrary-width integer constant table (`{ bits, width, signed, sized }`) for `parameter`, `localparam`, `parameter type`, `enum` members, and `genvar` bindings
- flattened runtime `Design` holding dual-plane signals (`value` and `xmask`, plus per-driver `zmask` slots for tristate nets up to `1,024` bits), 1d and 2d unpacked memories, combinational and edge/delay behavioral processes, and elaborated functions/tasks
- event-driven simulation state: double-precision integer time wheel (exact to `2^53` ticks), active and non-blocking assignment (`NBA`) delta queues, per-signal change lists (`[time, low32Val, low32Xmask, wideValHex?, wideXHex?]`), `$monitor` watch state, console `$display` lines, and warning records

## capabilities

- elaborate module, interface, package, and `generate` (`if`, `for`, `case`) hierarchies in two passes so forward and cross-sibling hierarchical paths (`u_sub.sig`, `loop[k].tap`, `pkg::sym`) and constant functions resolve regardless of declaration order
- rebase non-zero lower vector bounds (`[8:1]`, `[5:-2]`) at elaboration while preserving declared `[msb:lsb]` bounds for trace and VCD presentation [partial: ascending ranges `[0:7]` work on multi-dimensional packed array outer axes and parameter widths, and are refused on 1d signal vectors]
- project `struct packed`, `union packed`, multi-dimensional packed arrays, and positional/replicated/keyed `'{...}` assignment patterns onto bit-exact packed vectors [partial: keyed patterns reject type keys such as `'{int: 0}` and packed unions; strong `enum` assignment typing is not enforced]
- connect `interface` instances and `modport` views across module ports with direction enforcement [partial: `virtual interface`, generic `interface` ports, arrays of interface instances, and modport expressions/exports/clocking are not implemented]
- expand 1d whole unpacked array copy, constant slice read, equality (`==`, `!=`, `===`, `!==`), and ternary selection element-by-element [partial: unpacked array slice LHS targets, 2d whole-array ops, continuous array assigns, and unpacked array ports or subroutine arguments are not implemented]
- evaluate all 10 unary and 24 binary operators on 4-state planes (`<= 32` bits on 32-bit fast planes, `> 32` bits on arbitrary-width wide planes) under IEEE 1364-2005 §5.4/5.5 context-determined widths and the five-level unsized-constant mode rule (`SIZED < UNSIZED < EXPAND < LOSSLESS < UPSIZE`) matching `iverilog -g2005-sv` / `-g2012` [partial: division and modulo by zero return `0` instead of `x`, and `<`/`<=`/`>`/`>=` return `x` whenever any operand bit is `x`]
- initialize 4-state signals to `x` and SystemVerilog 2-state variables (`bit`, `byte`, `shortint`, `int`, `longint`) to `0`, settling passive rename/select/invert wiring before time `0` so initializers do not fire spurious `@(posedge ...)` edges
- read and write 1d and 2d unpacked memories with full-word or constant/dynamic bit, part, and `+:`/`-:` selects [partial: unpacked memories are 2-state islands — uninitialized words and out-of-range indices read `0`, writes fold `x`/`z` to `0`, and partial memory-word slices inside LHS concatenations are refused]
- resolve multiple whole-signal continuous `assign` drivers and procedural `z`-literal writes per bit (`z` floats, opposing `0` and `1` yield `x`) across nets and aliased `inout` ports up to `1,024` bits [partial: inside expressions, `$display`, and change traces, `z` folds to `x`, partial writes convert existing `z` bits to `x`, and `zmask`-only transitions with an unchanged value plane do not record trace events]
- schedule active processes, NBA updates, `#n` delays, `@(posedge/negedge ...)` (over `{0, 1, x}` per LRM Table 44, including constant bit-selects), `@(*)`, `always_comb`/`always_latch`/`always_ff`, and `wait(cond)` with a combinational-loop guard (`max(100_000, 1_000 * assigns)` active wakeups and `10,000` deltas per time step) [partial: no inactive `#0` or postpone `$strobe` regions; `#0` advances by `1` tick, and `unique`/`unique0`/`priority` qualifiers do not emit runtime violation warnings]
- auto-drive `clk`/`clock`, `rst`/`reset`/`rst_n`/`resetn`, and cycle-counting top inputs when no testbench drives them, and bound non-terminating testbenches by `maxTime` (default `10,000` ticks)
- execute automatic and static functions (including `void`, constant functions up to `1,000,000` steps / depth `64`, and functions with `output`/`inout` arguments) and static tasks [partial: functions with `output`/`inout` arguments cannot be called inside larger expressions or recursively; `automatic task` is not implemented]
- run `foreach` loops and `inside` / `case ... inside` set membership [partial: `foreach` requires a plain array identifier; `inside` rejects `$` bounds, array set members, and `casez`/`casex ... inside`]
- format x-aware `$display`, `$write`, `$monitor`, `$sformatf`, `$info`, `$warning`, `$error`, `$fatal`, immediate `assert`/`assume`/`cover`, `$clog2`, `$bits`, array query functions, `$countones`/`$onehot`/`$onehot0`/`$isunknown`, and deterministic Marsaglia LCG `$random` [partial: `%m` prints literally, `%p` is unsupported, `%t` prints minimal raw ticks without `$timeformat` scaling, `$write` appends a newline, `$strobe` and `$monitoron`/`$monitoroff` are ignored, deferred `assert #0`/`assert final` execute immediately, `$random` sequence differs from Icarus, and `$urandom`/`$urandom_range` are not implemented]
- refuse host file-handle functions (`$fopen`, `$fgetc`, `$fscanf`) by name and warn-ignore file tasks (`$readmemh`, `$readmemb`, `$fdisplay`) [not-implemented: kernel runs in memory with no host filesystem]
- run in both default mode (compiling pure `<= 32`-bit functions and index/display expressions to native runtime closures) and `interpret: true` reference mode [not-implemented: statement-level compilation of behavioral processes to closures]

## interfaces

exposes:

- `elaborate(ast, topName?)` - elaborate a parsed `Design` syntax tree into an executable `Design`
- `simulate(design, options?)` - run event-driven simulation (`cycles`, `resetCycles`, `maxTime`, `interpret`) returning `SimResult` (`signals`, `changes`, `trace`, `steps`, `endTime`, `finished`, `output`, `warnings`)
- `Kernel` - step-by-step event-driven simulation class (`runTimeStep`, `step`)
- shared width, constant, and operator primitives (`ops.ts`, `constant.ts`, `selfWidth`, `selfSigned`, `assignCtx`, `caseCtx`, `cmpCtx`, `lvalueWidth`, `evalConst`, `collectReads`, `collectWrites`)

depends on:

- [grammar](grammar.md) - consumes parsed `Design` syntax trees and expression/statement node types

## invariants

- compiled mode (`interpret: false`) and interpreted mode (`interpret: true`) produce identical signal change traces and `$display` lines for every supported program
- every signal seeds an explicit `t = 0` entry in `changes` reflecting its initial `x` or definite state
- a running process's own blocking writes never re-trigger its own sensitivity list mid-execution
- runtime `for`, `while`, `do..while`, and `repeat` loops enforce a `1,000,000`-iteration guard per execution to prevent infinite hangs
