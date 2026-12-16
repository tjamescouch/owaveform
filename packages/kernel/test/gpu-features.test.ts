import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';

function run(src: string, cycles = 40) {
  return simulate(elaborate(parse(src)), { cycles, resetCycles: 2 });
}

function lastVal(sim: ReturnType<typeof run>, name: string): number {
  const list = sim.changes.get(name) ?? [];
  return list.length ? list[list.length - 1][1] : 0;
}

describe('signed sized literals', () => {
  it('parses and evaluates s-prefixed based literals with signed semantics', () => {
    const sim = run(`
      module tb;
        reg signed [31:0] a, b;
        reg lt_pos, lt_neg;
        reg [7:0] sh;
        initial begin
          a = 32'sd10;
          b = 32'shFFFF_FFF0; // -16 as signed 32-bit
          #1 lt_neg = (b < 32'sd0);
          lt_pos = (a < 32'sd0);
          sh = 8'shF0 >>> 2;  // arithmetic shift: 0xFC
          #1 $finish;
        end
      endmodule
    `);
    expect(lastVal(sim, 'lt_neg')).toBe(1);
    expect(lastVal(sim, 'lt_pos')).toBe(0);
    expect(lastVal(sim, 'sh')).toBe(0xfc);
  });
});

describe('generate / genvar blocks', () => {
  it('instantiates a 4-lane SIMT shader core via generate for', () => {
    const sim = run(`
      module simt_lane #(parameter ID = 0) (
        input clk,
        input rst,
        input en,
        input [2:0] op,
        input signed [31:0] a,
        input signed [31:0] b,
        output reg signed [31:0] out
      );
        always @(posedge clk) begin
          if (rst) out <= 32'sd0;
          else if (en) begin
            case (op)
              3'd0: out <= a + b;
              3'd1: out <= a * b;
              3'd2: out <= a >>> 2;
              default: out <= ID;
            endcase
          end
        end
      endmodule

      module tb;
        reg clk, rst;
        reg [3:0] exec_mask;
        reg [2:0] op;
        reg [127:0] src_a, src_b;
        wire [127:0] dst;

        genvar i;
        generate
          for (i = 0; i < 4; i = i + 1) begin : lane
            simt_lane #(.ID(i)) u (
              .clk(clk), .rst(rst), .en(exec_mask[i]), .op(op),
              .a(src_a[32*i +: 32]), .b(src_b[32*i +: 32]), .out(dst[32*i +: 32])
            );
          end
        endgenerate

        always #1 clk = ~clk;

        reg [31:0] y0, y1, y2, y3;
        initial begin
          clk = 0; rst = 1; exec_mask = 4'b1111; op = 3'd0;
          src_a[31:0]   = 32'd30;
          src_a[63:32]  = 32'd20;
          src_a[95:64]  = 32'd10;
          src_a[127:96] = 32'hFFFF_FFF0; // -16
          src_b[31:0]   = 32'd7;
          src_b[63:32]  = 32'd5;
          src_b[95:64]  = 32'd3;
          src_b[127:96] = 32'd4;
          #2 rst = 0;
          #2 op = 3'd1; // MUL across all 4 lanes
          #2 y0 = dst[31:0]; y1 = dst[63:32]; y2 = dst[95:64]; y3 = dst[127:96];
          exec_mask = 4'b1010; op = 3'd2; // masked >>> 2 on lanes 3 and 1
          #2 y3 = dst[127:96]; y1 = dst[63:32];
          $finish;
        end
      endmodule
    `);
    expect(lastVal(sim, 'y0')).toBe(210);        // 30 * 7
    expect(lastVal(sim, 'y1')).toBe(5);          // 20 >>> 2
    expect(lastVal(sim, 'y2')).toBe(30);         // 10 * 3
    expect(lastVal(sim, 'y3')).toBe(0xfffffffc); // -16 >>> 2 = -4
  });

  it('supports conditional generate if / else', () => {
    const sim = run(`
      module add1(input [7:0] a, output [7:0] y);
        assign y = a + 8'd1;
      endmodule
      module add2(input [7:0] a, output [7:0] y);
        assign y = a + 8'd2;
      endmodule
      module tb #(parameter USE_TWO = 1);
        reg [7:0] a;
        wire [7:0] y;
        generate
          if (USE_TWO) begin : fast
            add2 u (.a(a), .y(y));
          end else begin : slow
            add1 u (.a(a), .y(y));
          end
        endgenerate
        initial begin
          a = 8'd10;
          #1 $finish;
        end
      endmodule
    `);
    expect(lastVal(sim, 'y')).toBe(12);
  });
});
