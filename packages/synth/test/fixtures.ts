// The round-trip fixtures, shared by roundtrip.test.ts (synthesize ->
// emit -> simulate reproduces the original) and passes.test.ts (every
// pass preserves the emitted netlist's behaviour). Shaped like sel2rtl's
// RTL plus the stage-2/3 additions (narrow signed, async reset).
import type { SimOptions } from '@owaveform/kernel';

export interface Fixture {
  name: string;
  dut: string;
  tb: string;
  opts?: SimOptions;
}

export const fixtures: Fixture[] = [
  {
    name: 'counter with sync reset and wrap compare',
    dut: `
      module counter(clk, rst, count, wrapped);
        input clk, rst;
        output [7:0] count;
        output wrapped;
        reg [7:0] count;
        assign wrapped = (count == 8'd5);
        always @(posedge clk) begin
          if (rst) count <= 8'd0;
          else if (wrapped) count <= 8'd0;
          else count <= count + 8'd1;
        end
      endmodule`,
    tb: `
      module tb;
        reg clk, rst;
        wire [7:0] count;
        wire wrapped;
        counter u(.clk(clk), .rst(rst), .count(count), .wrapped(wrapped));
        always #1 clk = ~clk;
        integer i;
        initial begin
          clk = 0; rst = 1;
          #4 rst = 0;
          for (i = 0; i < 14; i = i + 1)
            #2 $display("SAMPLE %0d: count=%0d wrapped=%0d", i, count, wrapped);
          $finish;
        end
      endmodule`,
  },
  {
    name: 'combinational datapath: signed add/sub, mux, concat, repl, compare',
    dut: `
      module comb1(a, b, sel, y, z, w);
        input signed [31:0] a, b;
        input sel;
        output signed [31:0] y;
        output [7:0] z;
        output [31:0] w;
        wire signed [31:0] s = a + b;
        wire signed [31:0] d = a - b;
        assign y = sel ? s : d;
        assign z = {a[3:0], b[3:0]};
        assign w = {2{a[7:0]}} | (b < a ? 32'd3 : 32'd12);
      endmodule`,
    tb: `
      module tb;
        reg signed [31:0] a, b;
        reg sel;
        wire signed [31:0] y;
        wire [7:0] z;
        wire [31:0] w;
        comb1 u(.a(a), .b(b), .sel(sel), .y(y), .z(z), .w(w));
        initial begin
          a = -32'sd1200; b = 32'sd34; sel = 0;
          #1 $display("SAMPLE 0: y=%0d z=%0d w=%0d", y, z, w);
          sel = 1;
          #1 $display("SAMPLE 1: y=%0d z=%0d w=%0d", y, z, w);
          a = 32'sd999; b = -32'sd1000; sel = 0;
          #1 $display("SAMPLE 2: y=%0d z=%0d w=%0d", y, z, w);
          #1 $finish;
        end
      endmodule`,
  },
  {
    name: 'single-assign @(*) processes (mlp_infer shape)',
    dut: `
      module layer(x0, x1, z);
        input signed [31:0] x0, x1;
        output signed [31:0] z;
        reg signed [31:0] z;
        always @(*) z = ((-32'sd10 <<< 8) + (-32'sd199 * x0) + (32'sd571 * x1)) >>> 8;
      endmodule`,
    tb: `
      module tb;
        reg signed [31:0] x0, x1;
        wire signed [31:0] z;
        layer u(.x0(x0), .x1(x1), .z(z));
        initial begin
          x0 = 32'sd256; x1 = -32'sd512;
          #1 $display("SAMPLE 0: z=%0d", z);
          x0 = -32'sd300; x1 = 32'sd77;
          #1 $display("SAMPLE 1: z=%0d", z);
          #1 $finish;
        end
      endmodule`,
  },
  {
    name: 'FSM with case, signed ROM, RAM writeback (mlp_seq shape)',
    dut: `
      module macc(clk, rst, start, n, a, q, acc, done);
        input clk, rst, start;
        input [31:0] n, a;
        output signed [31:0] q, acc;
        output done;
        reg signed [31:0] acc;
        reg done;
        reg [1:0] state;
        reg [31:0] i;
        reg signed [31:0] ram [0:7];
        reg signed [15:0] rom [0:7];
        assign q = ram[a];
        wire signed [31:0] prod = (rom[i] * rom[i]) >>> 1;
        always @(posedge clk) begin
          if (rst) begin state <= 2'd0; acc <= 32'sd0; done <= 1'b0; i <= 0; end
          else begin
            case (state)
              2'd0: if (start) begin state <= 2'd1; i <= 0; acc <= 32'sd0; done <= 1'b0; end
              2'd1: begin
                acc <= acc + prod;
                ram[i] <= acc + prod;
                if (i == n - 1) state <= 2'd2;
                else i <= i + 1;
              end
              2'd2: begin done <= 1'b1; state <= 2'd0; end
            endcase
          end
        end
        initial begin
          rom[0] = -16'sd100;
          rom[1] = 16'sd251;
          rom[2] = 16'sd300;
          rom[3] = 16'sd7;
          rom[4] = 16'sd104;
          rom[5] = -16'sd1;
          rom[6] = 16'sd0;
          rom[7] = -16'sd127;
        end
      endmodule`,
    tb: `
      module tb;
        reg clk, rst, start;
        reg [31:0] n, a;
        wire signed [31:0] q, acc;
        wire done;
        macc u(.clk(clk), .rst(rst), .start(start), .n(n), .a(a), .q(q), .acc(acc), .done(done));
        always #1 clk = ~clk;
        integer j;
        initial begin
          clk = 0; rst = 1; start = 0; n = 32'd8; a = 0;
          #4 rst = 0;
          #2 start = 1;
          #2 start = 0;
          #24 $display("SAMPLE 0: acc=%0d done=%0d", acc, done);
          for (j = 0; j < 8; j = j + 1) begin
            a = j;
            #2 $display("SAMPLE %0d: q=%0d", j + 1, q);
          end
          $finish;
        end
      endmodule`,
    opts: { cycles: 200 },
  },
  {
    name: 'narrow signed datapath (stage 2: context-determined widths)',
    dut: `
      module nsig(a, b, u, y, p, z, c);
        input signed [15:0] a, b;
        input [15:0] u;
        output signed [31:0] y, p, z;
        output c;
        assign y = a + b;
        assign p = (a * b) >>> 1;
        assign z = a + u;
        assign c = a < b;
      endmodule`,
    tb: `
      module tb;
        reg signed [15:0] a, b;
        reg [15:0] u;
        wire signed [31:0] y, p, z;
        wire c;
        nsig dut(.a(a), .b(b), .u(u), .y(y), .p(p), .z(z), .c(c));
        initial begin
          a = -200; b = -200; u = 3;
          #1 $display("SAMPLE 0: y=%0d p=%0d z=%0d c=%0d", y, p, z, c);
          a = -200; b = 100;
          #1 $display("SAMPLE 1: y=%0d p=%0d z=%0d c=%0d", y, p, z, c);
          a = 251; b = 251; u = 65535;
          #1 $display("SAMPLE 2: y=%0d p=%0d z=%0d c=%0d", y, p, z, c);
          #1 $finish;
        end
      endmodule`,
  },
  {
    name: 'async-reset counter (two-edge canonical shape)',
    dut: `
      module arst_counter(clk, rst, rstn, count, shadow);
        input clk, rst, rstn;
        output [7:0] count;
        output [7:0] shadow;
        reg [7:0] count, shadow;
        always @(posedge clk or posedge rst) begin
          if (rst) count <= 8'd17;
          else begin
            if (count == 8'd21) count <= 8'd0;
            else count <= count + 8'd1;
          end
        end
        always @(posedge clk or negedge rstn) begin
          if (!rstn) shadow <= 8'd0;
          else shadow <= count;
        end
      endmodule`,
    tb: `
      module tb;
        reg clk, rst, rstn;
        wire [7:0] count, shadow;
        arst_counter u(.clk(clk), .rst(rst), .rstn(rstn), .count(count), .shadow(shadow));
        always #1 clk = ~clk;
        integer i;
        initial begin
          clk = 0; rst = 1; rstn = 0;
          #3 rst = 0; rstn = 1;
          for (i = 0; i < 10; i = i + 1)
            #2 $display("SAMPLE %0d: count=%0d shadow=%0d", i, count, shadow);
          rst = 1;           // async: fires between clock edges
          #1 $display("MIDRESET count=%0d", count);
          rst = 0;
          #4 $display("AFTER count=%0d shadow=%0d", count, shadow);
          $finish;
        end
      endmodule`,
  },
  {
    name: 'reset and ROM constants obey the assignment context (F8)',
    dut: `
      module cctx(clk, rst, y, u, m0);
        input clk, rst;
        output signed [7:0] y;
        output [7:0] u;
        output signed [15:0] m0;
        reg signed [7:0] y;
        reg [7:0] u;
        reg signed [15:0] m [0:1];
        initial m[0] = -8'sd3;
        assign m0 = m[0];
        always @(posedge clk or posedge rst) begin
          if (rst) begin
            y <= -4'sd3;
            u <= ~4'd0;
          end else begin
            y <= y;
            u <= u;
          end
        end
      endmodule`,
    tb: `
      module tb;
        reg clk, rst;
        wire signed [7:0] y;
        wire [7:0] u;
        wire signed [15:0] m0;
        cctx dut(.clk(clk), .rst(rst), .y(y), .u(u), .m0(m0));
        always #1 clk = ~clk;
        initial begin
          clk = 0; rst = 1;
          #3 rst = 0;
          #2 $display("Y %0d U %0d M0 %0d", y, u, m0);
          $finish;
        end
      endmodule`,
  },
  {
    name: 'user signals named like generated nets (F2) and undriven reads (F5)',
    dut: `
      module nn(a, y, w);
        input [7:0] a;
        output [7:0] y, w;
        wire [7:0] n2 = a + 8'd1;
        wire [7:0] u;
        assign y = n2 * 8'd2;
        assign w = u | 8'hf0;
      endmodule`,
    tb: `
      module tb;
        reg [7:0] a;
        wire [7:0] y, w;
        nn dut(.a(a), .y(y), .w(w));
        initial begin
          a = 8'd4;
          #1 $display("Y %0d W %b", y, w);
          $finish;
        end
      endmodule`,
  },
  {
    name: 'an undriven clock is still declared (F16)',
    dut: `
      module uclk(a, y);
        input [3:0] a;
        output [3:0] y;
        reg [3:0] y;
        wire ck;
        always @(posedge ck) y <= a;
      endmodule`,
    tb: `
      module tb;
        reg [3:0] a;
        wire [3:0] y;
        uclk dut(.a(a), .y(y));
        initial begin
          a = 4'd9;
          #2 $display("Y %b", y);
          $finish;
        end
      endmodule`,
  },
  {
    name: 'reduction operators feed a datapath',
    dut: `
      module reduce(a, b, y);
        input [7:0] a, b;
        output [7:0] y;
        assign y = (&a ? 8'd100 : 8'd3) + {7'd0, ^b} + {7'd0, |a};
      endmodule`,
    tb: `
      module tb;
        reg [7:0] a, b;
        wire [7:0] y;
        reduce dut(.a(a), .b(b), .y(y));
        initial begin
          a = 8'd255; b = 8'd7;
          #1 $display("SAMPLE 0: y=%0d", y);
          a = 8'd0; b = 8'd6;
          #1 $display("SAMPLE 1: y=%0d", y);
          a = 8'd9; b = 8'd0;
          #1 $display("SAMPLE 2: y=%0d", y);
          #1 $finish;
        end
      endmodule`,
  },
  {
    name: 'narrow unsigned context wraps before a right shift',
    dut: `
      module wrap8(a, b, y);
        input [7:0] a, b;
        output [7:0] y;
        reg [7:0] y;
        always @(*) y = (a + b) >> 1;
      endmodule`,
    tb: `
      module tb;
        reg [7:0] a, b;
        wire [7:0] y;
        wrap8 dut(.a(a), .b(b), .y(y));
        initial begin
          a = 200; b = 200;
          #1 $display("SAMPLE 0: y=%0d", y);
          a = 3; b = 4;
          #1 $display("SAMPLE 1: y=%0d", y);
          #1 $finish;
        end
      endmodule`,
  },
  {
    name: 'vectors whose lowest index is not 0 (F154)',
    dut: `
      module low(clk, rst, d, i, q, lo, hi, pick, n);
        input clk, rst;
        input [4:1] d;
        input [2:0] i;
        output [8:1] q;
        output [1:0] lo;
        output [5:4] hi;
        output pick;
        output [2:-1] n;
        reg [8:1] q;
        assign lo = q[2:1];
        assign hi = q[8:7];
        assign pick = q[i + 4'd1];
        assign n = {d[1], d[4:2]};
        always @(posedge clk)
          if (rst) q <= 8'h01;
          else q <= {q[7:1], q[8] ^ d[4]};
      endmodule`,
    tb: `
      module tb;
        reg clk, rst;
        reg [4:1] d;
        reg [2:0] i;
        wire [8:1] q;
        wire [1:0] lo, hi;
        wire pick;
        wire [3:0] n;
        low u(.clk(clk), .rst(rst), .d(d), .i(i), .q(q), .lo(lo), .hi(hi), .pick(pick), .n(n));
        always #1 clk = ~clk;
        integer k;
        initial begin
          clk = 0; rst = 1; d = 4'b1001; i = 0;
          #4 rst = 0;
          for (k = 0; k < 20; k = k + 1) begin
            d = d * 3 + k; i = k;
            #2 $display("SAMPLE %0d: %b %b %b %b %b", k, q, lo, hi, pick, n);
          end
          $finish;
        end
      endmodule`,
  },
];
