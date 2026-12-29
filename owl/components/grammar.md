# grammar

preprocessor, parser, and syntax tree definitions for the supported verilog-2005 and systemverilog-2012 rtl and testbench subset.

## state

- macro table mapping defined macro names to object-like bodies or function-like formal parameter lists (with optional default values)
- source-line origin table (`SourceLine[]`) mapping expanded line numbers back to original file paths and line numbers across multi-line macro expansions and nested includes
- compilation-unit syntax tree (`Design`) holding ordered top-level packages, `$unit` declarations and imports, modules, and interfaces

## capabilities

- expand object-like and function-like `` `define `` macros with default arguments, comments inside formal and actual argument lists, line continuations, nested calls, `` `" `` stringification, and `` `` `` token pasting
- resolve `` `include `` directives through a caller-supplied callback while preventing recursive include cycles and recording unresolved includes as non-fatal warnings when requested
- evaluate `` `ifdef ``, `` `ifndef ``, `` `elsif ``, `` `else ``, and `` `endif `` directives both on dedicated lines and inline mid-line by replacing skipped spans with spaces so kept tokens retain exact line and column coordinates
- strip `` `timescale ``, `` `default_nettype ``, `` `celldefine ``, and `` `resetall `` compiler directives [partial: `timeunit`, `timeprecision`, and fractional `#1.5` real delays are not parsed]
- accept `(* ... *)` attribute instances anywhere in declarations or statements as ignored annotations [partial: attributes carry no semantic effect in simulation or synthesis]
- parse verilog-2005 and systemverilog-2012 rtl and testbench constructs: packages, `import` and `::`, `interface` and `modport`, `logic` and 2-state integers (`bit`, `byte`, `shortint`, `int`, `longint`), `typedef`, `enum`, `struct packed`, `union packed`, multi-dimensional packed and 1d/2d unpacked arrays, positional/replicated/keyed `'{...}` patterns, static/width/sign casts, `==?`/`!=?`, `inside` and `case ... inside`, `'0`/`'1`/`'x`/`'z` fill literals, `always_ff`/`always_comb`/`always_latch`, `unique`/`unique0`/`priority` on `case` and `if`, `for`/`foreach`/`while`/`do..while`/`repeat`/`forever` with `break`/`continue`/`return`, `++`/`--` and compound assignments, `function` (automatic, static, `void`, `output`/`inout` args, named/default args), static `task`, immediate `assert`/`assume`/`cover`, `.port`/`.*`, gate primitives (`and`, `nand`, `or`, `nor`, `xor`, `xnor`, `not`, `buf`), and keyword or bare `generate` blocks
- permit systemverilog contextual keywords (`logic`, `bit`, `byte`, `shortint`, `int`, `longint`, `unsigned`, `typedef`, `enum`, `struct`, `union`, `packed`, `package`, `import`, `unique`, `unique0`, `priority`, `type`, `void`, `do`, `return`, `break`, `continue`, `interface`) as ordinary identifiers in verilog-2001 declarations and port lists
- reject unsupported ieee 1364 and 1800 constructs (`class` oop, constrained `randomize`, `covergroup`, concurrent `property`/`sequence`/`assert property`, `fork`/`join`, `disable`, named `event`, `clocking`, `program`, `checker`, `config`, `bind`, `let`, `dpi`, `real`/`shortreal`, `string` variables, dynamic/associative/queue arrays, unpacked `struct`/`union`, `tagged union`, `defparam`, user-defined `primitive` tables, `specify`, drive-strength/pull nets, and intra-assignment `#` delays) [not-implemented: excluded from the rtl and testbench subset]

## interfaces

exposes:
- `preprocess(source, options?)` - expand macros, conditionals, and includes into `{ code, defines, warnings, includedFiles, lineMap }`
- `parse(source)` - parse preprocessed verilog/systemverilog text into a `Design` syntax tree or throw `SyntaxError` with line and column metadata
- syntax tree types (`Design`, `Module`, `PackageDecl`, `Stmt`, `Expr`, `TypeSpec`, `SyntaxError`)

## invariants

- generated parser artifacts are produced at install and build time from `verilog.pegjs` and are never committed to version control
- inline and multi-line conditional directives preserve original 1-based line numbers for all unskipped tokens
- directives inside string literals and `//` or `/* ... */` comments are treated strictly as literal text
