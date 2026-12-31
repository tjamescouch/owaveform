# verilog-grammar

source preprocessor with 1-to-1 file-and-line origin tracking and peggy parser producing typed ast nodes for verilog-2005 and the supported systemverilog-2012 rtl and testbench subset.

## state

- macro definition table mapping macro names to formal argument lists, default parameter texts, and replacement bodies across compilation-unit files
- conditional compilation stack (`ifdef`, `ifndef`, `elsif`, `else`, `endif`), active include-file call stack, and per-line `SourceLine` origin map (`{ file, line }`)
- peggy grammar (`verilog.pegjs`) and generated deterministic parser module (`src/generated/parser.js`)

## capabilities

- expand object-like and function-like `` `define `` macros with default arguments, backslash line continuations, nested macro invocations, `` `" `` stringification, and ` ` `` token pasting
- evaluate block and inline `` `ifdef `` / `` `ifndef `` / `` `elsif `` / `` `else `` / `` `endif `` conditionals by replacing untaken branches with spaces so surviving tokens keep exact line and column coordinates
- resolve `` `include `` directives through a caller-supplied resolver while detecting recursive include cycles when macro state repeats
- parse modules, `package` declarations, `import pkg::sym` / `import pkg::*`, `interface` and `modport` declarations, parameterized ANSI and non-ANSI port lists, `.port` and `.*` connections, `generate` (`if`, `for`, `case`), continuous `assign`s, gate primitives, and procedural blocks (`initial`, `always`, `always_ff`, `always_comb`, `always_latch`)
- parse systemverilog types and expressions including `logic`, 2-state integers (`bit`, `byte`, `shortint`, `int`, `longint`), `typedef`, `enum`, `struct packed`, `union packed`, multi-dimensional packed and unpacked arrays, positional/replicated/keyed `'{...}` assignment patterns, static/width/sign casts, fill literals (`'0`, `'1`, `'x`, `'z`), wildcard equality (`==?`, `!=?`), `inside`, `foreach`, immediate `assert`/`assume`/`cover`, functions, and tasks
- keep systemverilog keywords contextual where legal in verilog-2001 (`logic`, `bit`, `priority`, `unique`, `package`, `interface`) so legacy verilog identifiers continue to parse

## interfaces

exposes:

- `preprocess(source, options)` returning `{ source, lineMap, defines, warnings }`
- `parse(source)` returning a typed `Design` ast (`topItems`, `packages`, `modules`, `interfaces`, `imports`) or throwing `SyntaxError` with 1-based `{ start, end }` locations

## invariants

- preprocessing preserves line numbering in `lineMap` across multi-line macro calls, inline conditionals, and nested `` `include `` expansions
- directives appearing inside string literals or comments are treated strictly as text and never alter macro or conditional state
- unsupported grammar constructs (such as `class`, `property` / `assert property`, `primitive` udps, and `specify` blocks) fail with a located `SyntaxError` rather than silently dropping items
