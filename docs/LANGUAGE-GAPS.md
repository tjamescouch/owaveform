# Language Gaps Survey (G1.4)

Measured refusal counts from running `@owaveform/project` (`simulateProject`, `maxTime: 5000`) across 12 small open-source Verilog projects in `Verilog-Projects`, plus a read-only check on `sel2rtl/boards/icesugar-pro`.

Surveyed against baseline `f7e5b55` (pre-G1.4) and re-measured on `g1.4-language-gaps` (post-G1.4) with Icarus Verilog 13.0 (`v13_0`) as the differential oracle.

## Refusal Table

| Rank | Construct / Refusal                                                                         | Pre-G1.4 Projects Hit | Status in G1.4  | Affected Projects                                                                                                                                           |
| ---: | ------------------------------------------------------------------------------------------- | --------------------: | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    1 | Left-hand concatenation (`{a, b} = expr`, `assign {c, s} = ...`)                            |                     7 | **Implemented** | `full_adder`, `four_bit_look_ahead_adder`, `four_bit_ripple_adder`, `three_bit_comparator`, `behavioral_adder_64`, `look_ahead_adder_64`, `ripple_adder_64` |
|    2 | Built-in gate primitives (`and`, `nand`, `or`, `nor`, `xor`, `xnor`, `not`, `buf`)          |                     2 | **Implemented** | `look_ahead_adder_64`, `ripple_adder_64`                                                                                                                    |
|    3 | `#` delay inside level-sensitive `always @(...)`                                            | 3 (unmasked after #1) | **Implemented** | `four_bit_look_ahead_adder`, `four_bit_ripple_adder`, `three_bit_comparator`                                                                                |
|    4 | Free-running `always begin ... #n ... end` & edge bit-select (`always @(negedge count[0])`) |                     1 | **Implemented** | `Project 3 – Traffic Light Controller`                                                                                                                      |

Additional planned G1.4 Verilog-2001 constructs implemented in the same ticket (with grammar, kernel, and Icarus 13.0 differential tests):

- Power operator (`**`) with IEEE 1364-2005 Table 5-6 semantics (precedence, left-associativity, signed negative exponents, X propagation, constant folding, wide BigInt evaluation).
- `while (cond) stmt` loop in procedural blocks and functions (1M iteration guard).
- `repeat (count) stmt` loop in procedural blocks and functions (negative/X count executes 0 times; 1M iteration guard).
- Static `task` declarations (ANSI and non-ANSI ports, `input`/`output`/`inout`, local declarations, `#` delays inside tasks) and `taskcall` statements (`automatic task` and calling a task inside a `function` are refused explicitly by name).
- Plain-folder auto-discovery in `@owaveform/app`: when a folder without `owaveform.json` contains multiple sibling testbench files defining the same module name (as in `Project 3 – Traffic Light Controller` with `Traffic_Test_A..H_eng312_proj3.v`), the first testbench is compiled by default while the rest stay visible in the file tree (`owaveform.json` manifests continue to reject duplicate modules strictly).

## Project-by-Project Results (`Verilog-Projects`, 12 projects)

| Project                                                     | Pre-G1.4                  | Post-G1.4 | Notes                                                                                   |
| ----------------------------------------------------------- | ------------------------- | --------- | --------------------------------------------------------------------------------------- |
| `Project 1 – Introduction to Xilinx` (`half_adder_test`)    | PASS                      | **PASS**  | 8 signals, `endTime=25`                                                                 |
| `Project 2 – Combinational Logic/dec_4_to_16`               | PASS                      | **PASS**  | 5 signals, `endTime=80`                                                                 |
| `Project 2 – Combinational Logic/full_adder`                | FAIL (LHS concat)         | **PASS**  | 11 signals, `endTime=40`                                                                |
| `Project 2 – Combinational Logic/mux_four_to_one`           | PASS                      | **PASS**  | 8 signals, `endTime=340`                                                                |
| `Project 2 – Combinational Logic/priority_encoder`          | PASS                      | **PASS**  | 7 signals, `endTime=80`                                                                 |
| `Project 2 – Combinational Logic/four_bit_look_ahead_adder` | FAIL (LHS concat)         | **PASS**  | 7 signals, `endTime=258`                                                                |
| `Project 2 – Combinational Logic/four_bit_ripple_adder`     | FAIL (LHS concat)         | **PASS**  | 31 signals, `endTime=258`                                                               |
| `Project 2 – Combinational Logic/three_bit_comparator`      | FAIL (LHS concat)         | **PASS**  | 11 signals, `endTime=69`                                                                |
| `Project 3 – Traffic Light Controller`                      | FAIL (syntax/edge select) | **PASS**  | 29 signals, `endTime=1000` (tests A–F, H pass; test G has a source typo `display(...)`) |
| `Project 4 - 64-Bit Adder/behavioral_adder_64`              | FAIL (LHS concat)         | **PASS**  | 8 signals, `endTime=4000`, 1089/1089 `$display` lines match Icarus 13.0                 |
| `Project 4 - 64-Bit Adder/look_ahead_adder_64`              | FAIL (LHS concat + gates) | **PASS**  | 458 signals, `endTime=4000`, 1089/1089 `$display` lines match Icarus 13.0               |
| `Project 4 - 64-Bit Adder/ripple_adder_64`                  | FAIL (LHS concat + gates) | **PASS**  | 970 signals, `endTime=4000`                                                             |

**Totals:** 4/12 passed pre-G1.4 → **12/12 passed post-G1.4**.

_Note on `sel2rtl/boards/icesugar-pro` (read-only check):_ failed only because generated `block4.v` lives in `sel2rtl/out`, not due to a missing language construct.
