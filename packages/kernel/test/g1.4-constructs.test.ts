import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const icarusIt = hasIcarus() ? it : it.skip;

function expectIcarusMatch(src: string, gen = '-g2005'): void {
  const ref = runIcarus(src, gen);
  expect(runOurs(src, false)).toEqual(ref);
  expect(runOurs(src, true)).toEqual(ref);
}

describe('G1.4 constructs (kernel + Icarus 13.0 differential)', () => {
  icarusIt('left-hand concatenation: BA, NBA, continuous assign, nested, wide, and X-prop', () => {
    expectIcarusMatch(`
      module tb;
        reg [3:0] a, b;
        reg cin;
        wire cout;
        wire [3:0] sum;
        assign {cout, sum} = a + b + cin;

        reg [1:0] hi, lo;
        reg [3:0] mid;
        reg [63:0] w1, w2;
        reg [127:0] big;
        reg clk;

        always @(posedge clk) begin
          {hi, lo} <= {lo, hi};
        end

        initial begin
          clk = 0;
          {a, b, cin} = 9'b1010_0111_1;
          #1 $display("add=%b_%h", cout, sum);

          {{hi, lo}, mid[3:0]} = 8'hA5;
          #1 $display("nested=%h_%h_%h", hi, lo, mid);

          clk = 1;
          #1 $display("nba=%h_%h", hi, lo);

          big = 128'h0123456789ABCDEF_FEDCBA9876543210;
          {w1, w2} = big;
          #1 $display("wide=%h_%h", w1, w2);

          {a, b} = 8'b1x01_01x0;
          #1 $display("xprop=%b_%b", a, b);
          $finish;
        end
      endmodule
    `);
  });

  icarusIt('built-in gate primitives: and/nand/or/nor/xor/xnor/not/buf + 4-state X-prop', () => {
    expectIcarusMatch(`
      module tb;
        reg a, b, c;
        wire y_and, y_nand, y_or, y_nor, y_xor, y_xnor, y_not1, y_not2, y_buf;

        and g1(y_and, a, b, c);
        nand (y_nand, a, b);
        or g3(y_or, a, b, c);
        nor (y_nor, a, b);
        xor g5(y_xor, a, b, c);
        xnor (y_xnor, a, b);
        not (y_not1, y_not2, a);
        buf (y_buf, b);

        integer i;
        initial begin
          for (i = 0; i < 8; i = i + 1) begin
            {a, b, c} = i[2:0];
            #1 $display("%b%b%b: %b%b%b%b%b%b%b%b%b",
              a, b, c, y_and, y_nand, y_or, y_nor, y_xor, y_xnor, y_not1, y_not2, y_buf);
          end
          // 4-state X propagation
          a = 1'b0; b = 1'bx; c = 1'b1;
          #1 $display("x0: %b %b %b %b %b", y_and, y_or, y_xor, y_not1, y_buf);
          a = 1'b1; b = 1'bx; c = 1'b1;
          #1 $display("x1: %b %b %b %b %b", y_and, y_or, y_xor, y_not1, y_buf);
          $finish;
        end
      endmodule
    `);
  });

  icarusIt(
    'power operator (**): precedence, signed negative exp, X-prop, context width, wide',
    () => {
      expectIcarusMatch(`
      module tb;
        localparam P1 = 2 ** 8;
        localparam P2 = -2 ** 2;
        localparam P3 = 2 ** 3 ** 2;

        reg [3:0] u4;
        reg [7:0] u8;
        reg signed [7:0] s8, se;
        reg [63:0] w64;
        reg [7:0] ux;

        initial begin
          $display("lp=%0d %0d %0d", P1, P2, P3);
          u4 = 4'd2;
          u8 = 8'd0 + (u4 ** 4'd7);
          $display("ctx=%0d self=%0d", u8, u4 ** 4'd7);

          s8 = -8'sd2; se = 8'sd3;
          $display("spos=%0d %0d", s8 ** se, s8 ** 8'sd2);

          s8 = 8'sd0; se = -8'sd1;
          $display("neg0=%b", s8 ** se);
          s8 = 8'sd1;
          $display("neg1=%0d", s8 ** se);
          s8 = -8'sd1;
          $display("negm1=%0d %0d", s8 ** (-8'sd1), s8 ** (-8'sd2));
          s8 = 8'sd2;
          $display("neg2=%0d", s8 ** se);

          ux = 8'bx;
          $display("xpow=%b %b %b", ux ** 8'd0, 8'd0 ** ux, 8'd2 ** ux);

          w64 = 64'd2 ** 64'd40;
          $display("wide=%h", w64);
          $finish;
        end
      endmodule
    `);
    },
  );

  icarusIt('while and repeat loops in procedural blocks and functions', () => {
    expectIcarusMatch(`
      module tb;
        function [7:0] sum_while(input [7:0] n);
          begin
            sum_while = 0;
            while (n > 0) begin
              sum_while = sum_while + n;
              n = n - 1;
            end
          end
        endfunction

        function [7:0] mul_repeat(input [7:0] a, input [7:0] b);
          begin
            mul_repeat = 0;
            repeat (b) mul_repeat = mul_repeat + a;
          end
        endfunction

        reg [7:0] cnt, acc;
        reg signed [7:0] neg;
        reg [3:0] xcnt;

        initial begin
          $display("fn=%0d %0d", sum_while(8'd5), mul_repeat(8'd7, 8'd6));

          cnt = 4;
          acc = 0;
          while (cnt > 0) begin
            #2 acc = acc + cnt;
            cnt = cnt - 1;
          end
          $display("while_t=%0t acc=%0d", $time, acc);

          repeat (3) begin
            #3 acc = acc + 10;
          end
          $display("rep_t=%0t acc=%0d", $time, acc);

          neg = -8'sd4;
          repeat (neg) acc = acc + 100;
          xcnt = 4'bx;
          while (xcnt) acc = acc + 100;
          $display("edge_acc=%0d", acc);
          $finish;
        end
      endmodule
    `);

    // IEEE 1364-2005 §9.6: an unknown repeat count executes 0 times
    const xrep = runOurs(`
      module tb;
        reg [3:0] xcnt;
        reg [7:0] acc;
        initial begin
          xcnt = 4'bx;
          acc = 8'd42;
          repeat (xcnt) acc = acc + 1;
          $display("xrep=%0d", acc);
          $finish;
        end
      endmodule
    `);
    expect(xrep).toEqual(['xrep=42']);
  });

  icarusIt('tasks: ANSI, non-ANSI, input/output/inout, local regs, and #delay inside tasks', () => {
    expectIcarusMatch(`
      module tb;
        reg [7:0] a, b, c;

        task step_add(input [7:0] x, output [7:0] y, inout [7:0] z);
          reg [7:0] tmp;
          begin
            tmp = x + z;
            #5;
            y = tmp;
            z = z + 8'd1;
          end
        endtask

        task legacy_mul;
          input [7:0] x;
          output [7:0] y;
          begin
            #2 y = x * 8'd3;
          end
        endtask

        task bump_c;
          #1 c = c + 8'd10;
        endtask

        initial begin
          a = 8'd4;
          b = 8'd0;
          c = 8'd2;
          step_add(a, b, c);
          $display("t=%0t b=%0d c=%0d", $time, b, c);
          legacy_mul(b, a);
          $display("t=%0t a=%0d", $time, a);
          bump_c;
          bump_c();
          $display("t=%0t c=%0d", $time, c);
          $finish;
        end
      endmodule
    `);
  });

  icarusIt(
    'free-running always begin #n ... end, bit-select edge sensitivity, and #delay in level always',
    () => {
      expectIcarusMatch(`
      module tb;
        reg clk, rst;
        reg [3:0] count;
        initial begin
          clk = 0;
          rst = 0;
          #1 rst = 1;
          #2 rst = 0;
          #19 $finish;
        end
        always begin
          #1 clk = ~clk;
        end
        always @(negedge clk or posedge rst)
          if (rst) count[0] <= 0; else count[0] <= ~count[0];
        always @(negedge count[0] or posedge rst)
          if (rst) count[1] <= 0; else count[1] <= ~count[1];
        always @(negedge count[1] or posedge rst)
          if (rst) count[2] <= 0; else count[2] <= ~count[2];
        always @(negedge count[2] or posedge rst)
          if (rst) count[3] <= 0; else count[3] <= ~count[3];
        always @(posedge clk)
          if (!rst) $display("t=%0t count=%b", $time, count);
      endmodule
    `);

      expectIcarusMatch(`
      module tb;
        reg [1:0] a, b;
        integer k;
        wire [2:0] sum = a + b;
        initial begin
          a = 0;
          b = 0;
          k = 0;
        end
        always @(a or b) begin
          for (k = 0; k < 8; k = k + 1) begin
            #1 {a, b} = k;
            #1 $display("t=%0t %0d+%0d=%0d", $time, a, b, sum);
          end
          #2 $finish;
        end
      endmodule
    `);
    },
  );

  it('refuses zero-delay free-running always, automatic tasks, and task calls inside functions', () => {
    expect(() =>
      elaborate(
        parse(`
          module m;
            reg clk;
            always begin
              clk = ~clk;
            end
          endmodule
        `),
      ),
    ).toThrow(/free-running always must contain a nonzero # delay/i);

    expect(() =>
      elaborate(
        parse(`
          module m;
            task automatic t(input a);
              begin end
            endtask
          endmodule
        `),
      ),
    ).toThrow(/automatic task is not supported/i);

    expect(() => {
      const d = elaborate(
        parse(`
          module m;
            reg r;
            task t; r = 1; endtask
            function f(input a);
              begin
                t;
                f = a;
              end
            endfunction
            reg y;
            initial begin y = f(1'b1); $finish; end
          endmodule
        `),
      );
      simulate(d, { maxTime: 100 });
    }).toThrow(/task call inside function/i);
  });
});
