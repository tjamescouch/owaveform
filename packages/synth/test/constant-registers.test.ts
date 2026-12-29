// D31: a flop that can only ever hold its configured value is a constant, and
// the logic behind it folds away. What matters most is what must NOT go.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  synthesize,
  optimize,
  techmap,
  emitMappedVerilog,
  MAPPED_PRIMITIVES,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

const map = (dut: string) => techmap(optimize(synthesize(elaborate(parse(dut)))));

const tb = (ports: string) => `
module tb;
  reg clk = 0, rst = 1; reg [7:0] a = 0; wire [7:0] y; integer i;
  m dut(.clk(clk), .rst(rst), .a(a), .y(y));
  initial begin
    #1 clk = 1; #1 clk = 0; #1 clk = 1; #1 clk = 0; rst = 0;
    for (i = 0; i < 40; i = i + 1) begin
      a = i * 37 + ${ports};
      #1 clk = 1; #1 clk = 0; $display("%0d %b", i, y);
    end
    $finish;
  end
endmodule`;

const cases: { name: string; ffs: number; body: string }[] = [
  {
    name: 'a wide register whose low bits are always 0 keeps only the live bit',
    ffs: 1,
    body: "reg [7:0] r; always @(posedge clk) if (rst) r <= 0; else r <= (a > 100) ? 8'd128 : (r & 8'd128); assign y = r;",
  },
  {
    name: 'constants that hold only because of each other',
    ffs: 0,
    body: 'reg [7:0] r, q; always @(posedge clk) if (rst) begin r <= 0; q <= 0; end else begin r <= q & a; q <= r | (q & a); end assign y = r ^ q;',
  },
  {
    name: 'an asynchronous reset to 1, held at 1',
    ffs: 0,
    body: "reg [7:0] r; always @(posedge clk or posedge rst) if (rst) r <= 8'hff; else r <= r | a; assign y = r;",
  },
  {
    name: 'a synchronous reset to 1 is not where the flop powers up, so it stays',
    ffs: 8,
    body: "reg [7:0] r; always @(posedge clk) if (rst) r <= 8'hff; else r <= r; assign y = r;",
  },
  {
    name: 'a one that takes eight clocks to arrive',
    ffs: 8,
    body: "reg [7:0] r; always @(posedge clk) if (rst) r <= 0; else r <= {r[6:0], 1'b1}; assign y = r;",
  },
  {
    name: 'flop to flop with no logic between, behind a live input',
    ffs: 16,
    body: 'reg [7:0] r, q; always @(posedge clk) if (rst) r <= 0; else r <= a; always @(posedge clk) q <= r; assign y = q;',
  },
  {
    name: 'a counter whose top bit moves only after 128 clocks',
    ffs: 8,
    body: "reg [7:0] r; always @(posedge clk) if (rst) r <= 0; else r <= r + 8'd1; assign y = r;",
  },
  {
    name: 'a toggle with no input at all',
    ffs: 1,
    body: 'reg r; always @(posedge clk) if (rst) r <= 0; else r <= ~r; assign y = {8{r}};',
  },
];

describe('techmap: constant registers', () => {
  for (const c of cases) {
    const dut = `module m(input clk, input rst, input [7:0] a, output [7:0] y);\n  ${c.body}\nendmodule`;
    it(c.name, () => {
      const m = map(dut);
      expect(m.ffs.length).toBe(c.ffs);
      const mapped = emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES;
      const o = { cycles: 9000 };
      const ref = simulate(elaborate(parse(dut + tb('3'))), o).output;
      expect(ref.length).toBe(40);
      expect(simulate(elaborate(parse(mapped + tb('3'))), o).output).toEqual(ref);
      if (hasIcarus()) expect(runIcarus(mapped + tb('3'))).toEqual(ref);
    });
  }
});
