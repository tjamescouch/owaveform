# SystemVerilog gap plan

What owaveform does with SystemVerilog (IEEE 1800-2017) today, measured, and the
order the gaps are closed in.

## How it is measured

`packages/project/test/sv-gaps/probes.txt` holds 239 small self-checking
programs, one feature each. `packages/project/test/sv-gaps.test.ts` runs every
one (about a second) and compares what happened with
`packages/project/test/sv-gaps/status.json`:

| status    | meaning                                                     |
| --------- | ----------------------------------------------------------- |
| `ok`      | ran and printed what the standard says                      |
| `refused` | owaveform raised an error on purpose (a parse error counts) |
| `wrong`   | ran and printed something else                              |
| `crash`   | an error owaveform did not mean to raise                    |

The test is a ratchet. A pull request that makes a probe work moves its status to
`ok` in the same change; a probe that stops working fails the test. To rewrite
the file from what owaveform does now:

    SV_GAPS_WRITE=1 pnpm vitest run --project project packages/project/test/sv-gaps.test.ts

Expected outputs were cross-checked against Icarus Verilog 13.0 `-g2012` where
Icarus accepts the program. A probe is a survey entry, not the feature's test:
each feature still lands with grammar tests, kernel tests and a differential
test, as `CLAUDE.md` requires.

## Where it stands (23 Dec 2026, counted from `status.json`)

| area                    |  ok | refused | wrong | crash |
| ----------------------- | --: | ------: | ----: | ----: |
| types                   |  30 |      29 |       |       |
| expressions             |  15 |       4 |       |       |
| statements              |  15 |       2 |       |       |
| functions and tasks     |  16 |       5 |       |       |
| processes and timing    |   8 |      17 |       |       |
| hierarchy               |  25 |       6 |       |       |
| nets                    |   3 |      13 |     5 |       |
| classes                 |     |       6 |       |       |
| assertions              |   6 |       4 |       |       |
| system tasks            |   9 |      11 |     3 |       |
| preprocessor            |   6 |         |       |       |
| whole design (RTL FIFO) |   1 |         |       |       |
| **total**               | 134 |      97 |     8 |       |

What works is the synthesizable core: `logic` and the 2-state integers, `enum`,
`typedef`, packed structs and unions, packed and unpacked arrays, casts, `==?`,
`always_ff`/`always_comb`/`always_latch`, `unique`/`priority case`, loops with
`break`/`continue`/`return`, automatic functions, static tasks, parameters,
`.name`/`.*`, `generate ... endgenerate`, hierarchical names and packages.

## The order

Ordered by how soon someone pasting real RTL or a plain testbench meets the gap.
One pull request each; the probe names are the ones in `probes.txt`.

### 1. Things the first pasted file hits

| #   | gap                                                                                  | probes                                                                                                                |
| --- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 1   | `$fopen` overflows the stack                                                         | `fopen`, `fopen-min`, `fopen-fdisplay`                                                                                |
| 2   | `function integer f(...)`, in either port style                                      | `function-integer-return`, `function-integer-old-style`, `constant-function-param`                                    |
| 3   | generate without the keyword (`for (genvar i ...)`, a bare `if`) and `generate case` | `generate-for-if`, `generate-for-inline-genvar`, `generate-if-no-keyword`, `generate-case`                            |
| 4   | attributes `(* keep *)`: parse and ignore                                            | `attributes`, `attribute-on-decl`                                                                                     |
| 5   | keyed assignment patterns: `'{default: 0}`, `'{hi: 3, lo: 4}`                        | `struct-pattern`, `pattern-keyed-struct`, `pattern-default-struct`, `pattern-default-array`, `unpacked-array-default` |
| 6   | immediate `assert`/`assume`/`cover`, with and without action blocks                  | `assert-plain`, `assert-else`, `immediate-assert`, `immediate-assert-fails`, `assume-cover-immediate`                 |
| 7   | constant functions in parameters                                                     | `genvar-param-function`, `constant-function-param`                                                                    |
| 8   | `$countones`, `$onehot`, `$onehot0`, `$isunknown`                                    | `countones`, `onehot-isunknown`, `bit-counting-functions`                                                             |
| 9   | `foreach`                                                                            | `foreach`, `foreach-only`, `foreach-multidim`                                                                         |
| 10  | `inside`, `case ... inside`                                                          | `inside`, `set-membership-case`                                                                                       |
| 11  | `unique if`, `priority if`                                                           | `unique-if`, `priority-if`                                                                                            |
| 12  | declarations outside a module (`typedef`, functions at file scope)                   | `compilation-unit-scope`, `struct-port`                                                                               |
| 13  | function `output` arguments: a call inside an expression, a recursive function       | `function-output-arg`, `function-void-output`                                                                         |
| 14  | a select of a memory word (`m[2][3:0]`), whole-array copy and slices                 | `memory-word-bit-select`, `memory-word-part-select`, `array-copy-compare`, `array-slice`                              |
| 15  | `` `ifdef `` in the middle of a line                                                 | `ifdef-inline`, `macros`                                                                                              |
| 16  | `virtual interface` (interface ports, modports: done)                                | `virtual-interface`                                                                                                   |

### 2. Wrong answers

| #   | gap                                                                                                                 | probes                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 17  | a released tristate net reads `x`, not `z`                                                                          | `wire-z-readback`, `inout-port`, `inout-released`, `tristate-bus`, `tristate-bus-display-z` |
| 18  | two conflicting drivers give the last one's value, not `x` (documented in SEMANTICS.md; it hides a design error)    | `multiple-drivers-x`                                                                        |
| 19  | `%m` prints literally                                                                                               | `display-m`, `display-formats`                                                              |
| 20  | `$strobe` is ignored with a warning; `$error`/`$warning`/`$info` reach the warnings and not the console             | `strobe`                                                                                    |
| 30  | a system task inside a function (`$display` while debugging one) is dropped without a word; found while doing gap 7 | `display-in-function`                                                                       |

### 3. Plain Verilog testbenches

| #   | gap                                                                              |
| --- | -------------------------------------------------------------------------------- |
| 21  | `fork ... join`, named events (`->`, `@(e)`), `disable`                          |
| 22  | intra-assignment delays (`a <= #1 b`, `b = #2 a`), `assign #3`                   |
| 23  | `real`, `time`, `$realtime`, `#1.5`, `timeunit`                                  |
| 24  | `string`, `$sformatf`, `$sscanf`                                                 |
| 25  | `$random`, `$urandom_range`, `$test$plusargs`, `$value$plusargs`                 |
| 26  | `tri`, `wand`, `tri0`/`tri1`, `supply0`/`supply1`, `pullup`, `bufif1`, strengths |
| 27  | `defparam`, instance arrays, array ports, UDPs, `specify`                        |
| 28  | enum methods, `enum {S[3]}`, `const`, `var`, `final`, ascending ranges           |
| 29  | `++` inside an expression, `->` and `<->`, streaming, `$cast`, `edge`, `iff`     |

### 4. Not planned

Classes, `randomize` and constraints, covergroups, concurrent assertions
(`property`, `sequence`, `$rose`), clocking blocks, `program`, mailboxes,
semaphores, dynamic arrays, queues, associative arrays, DPI, `bind`, `checker`,
`config`, `let`, unpacked structs, tagged unions, user-defined nettypes. The
README says "not full IEEE 1800 OOP/SVA", and Icarus refuses most of these too.
Their probes stay in the file so that what is refused is known. A named refusal
(`classes are not supported`) in place of a parser's list of expected tokens
would be a cheap improvement here.

## Synthesis

A smaller survey of 18 common RTL patterns through `synthesizeProject`: 14
synthesize (counters with synchronous and asynchronous reset, an enum state
machine, packed structs, packages, functions with loops, generate hierarchies, a
synchronous RAM, signed multiply, two clock domains, negative-edge flops).
Refused by name: `casez` (so priority encoders), `/` and `%`, tristate outputs,
and latches. These are not in the ratchet yet.
