// Seed differential corpus vs Icarus Verilog (working agreement 2: Icarus is
// the oracle). Every Phase 1 language feature has at least one case here.
// Skipped when iverilog is not installed; CI installs it.
import { describe, it, expect } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: Record<string, string> = {
  '%0d prints signed operands as signed': `
    module tb;
      reg signed [31:0] a;
      reg signed [7:0] b;
      reg [31:0] u;
      integer i;
      initial begin
        a = -24157; b = -5; u = 32'hFFFFA123; i = -1;
        $display("a=%0d b=%0d u=%0d i=%0d", a, b, u, i);
        $display("sum=%0d diff=%0d", a + a, b - b);
        $finish;
      end
    endmodule
  `,

  'signed memory elements are signed operands': `
    module tb;
      reg signed [31:0] lut [0:3];
      reg signed [15:0] sm [0:1];
      reg signed [31:0] a, p;
      initial begin
        lut[0] = -32'sd4096; lut[1] = 32'sd2048; lut[2] = -32'sd100;
        sm[0] = -16'sd300; sm[1] = 16'sd7;
        a = 32'sd3;
        p = (a * lut[0]) >>> 12;
        $display("p=%0d lut0=%0d cmp=%0d sh=%0d", p, lut[0],
                 (lut[2] < 32'sd0) ? 1 : 0, lut[0] >>> 4);
        $display("sm0=%0d ext=%0d", sm[0], sm[0] + 32'sd0);
        $finish;
      end
    endmodule
  `,

  'counter with async reset': `
    module tb;
      reg clk, rst;
      reg [7:0] count;
      always @(posedge clk or posedge rst) begin
        if (rst) count <= 0;
        else count <= count + 1;
      end
      always #1 clk = ~clk;
      initial begin
        clk = 0; rst = 1;
        #4 rst = 0;
        #10 $display("count=%0d", count);
        #10 $display("count=%0d", count);
        $finish;
      end
    endmodule
  `,

  'NBA swap and blocking order': `
    module tb;
      reg clk;
      reg [3:0] a, b, c;
      always @(posedge clk) begin
        a <= b;
        b <= a;
      end
      always @(posedge clk) begin
        c = a;
        c = c + b;
      end
      always #1 clk = ~clk;
      initial begin
        clk = 0; a = 4'd3; b = 4'd9; c = 0;
        #7 $display("a=%0d b=%0d c=%0d", a, b, c);
        $finish;
      end
    endmodule
  `,

  'case FSM and casez priority encoder': `
    module tb;
      reg clk, rst;
      reg [1:0] state;
      reg [3:0] req;
      reg [2:0] gnt;
      always @(posedge clk or posedge rst) begin
        if (rst) state <= 0;
        else case (state)
          2'd0: state <= 2'd1;
          2'd1: state <= 2'd2;
          default: state <= 2'd0;
        endcase
      end
      always @(*) begin
        casez (req)
          4'b???1: gnt = 3'd0;
          4'b??10: gnt = 3'd1;
          4'b?100: gnt = 3'd2;
          4'b1000: gnt = 3'd3;
          default: gnt = 3'd7;
        endcase
      end
      always #1 clk = ~clk;
      initial begin
        clk = 0; rst = 1; req = 4'b0000;
        $monitor("t=%0d state=%0d req=%0h gnt=%0d", $time, state, req, gnt);
        #4 rst = 0;
        #2 req = 4'b1000;
        #2 req = 4'b0110;
        #2 req = 4'b0101;
        #2 req = 4'b1111;
        #2 $finish;
      end
    endmodule
  `,

  'parameterized hierarchy (pipelined multiplier)': `
    module mstage #(parameter I = 0) (
      input clk,
      input [7:0] a, input [7:0] b,
      input [15:0] acc_in,
      output reg [15:0] acc_out
    );
      initial acc_out = 0;
      always @(posedge clk)
        acc_out <= acc_in + (b[I] ? (a << I) : 16'd0);
    endmodule

    module pipemul(input clk, input [7:0] a, input [7:0] b, output [15:0] p);
      wire [15:0] c0, c1, c2;
      mstage #(.I(0)) s0 (.clk(clk), .a(a), .b(b), .acc_in(16'd0), .acc_out(c0));
      mstage #(.I(1)) s1 (.clk(clk), .a(a), .b(b), .acc_in(c0), .acc_out(c1));
      mstage #(.I(2)) s2 (.clk(clk), .a(a), .b(b), .acc_in(c1), .acc_out(c2));
      mstage #(.I(3)) s3 (.clk(clk), .a(a), .b(b), .acc_in(c2), .acc_out(p));
    endmodule

    module tb;
      reg clk;
      reg [7:0] a, b;
      wire [15:0] p;
      pipemul dut (.clk(clk), .a(a), .b(b), .p(p));
      always #1 clk = ~clk;
      initial begin
        clk = 0; a = 8'd12; b = 8'd11;
        #20 $display("p=%0d", p);
        a = 8'd7; b = 8'd13;
        #20 $display("p=%0d", p);
        $finish;
      end
    endmodule
  `,

  'memory write/read with NBA ordering': `
    module tb;
      reg clk;
      reg [7:0] mem [0:15];
      reg [3:0] wptr;
      reg [7:0] snoop;
      always @(posedge clk) begin
        snoop <= mem[wptr];
        mem[wptr] <= {4'd0, wptr} * 8'd3;
        wptr <= wptr + 1;
      end
      always #1 clk = ~clk;
      initial begin
        clk = 0; wptr = 0; snoop = 0;
        mem[0] = 0; mem[1] = 0; mem[2] = 0; mem[3] = 0;
        mem[4] = 0; mem[5] = 0; mem[6] = 0; mem[7] = 0;
        mem[8] = 0; mem[9] = 0; mem[10] = 0; mem[11] = 0;
        mem[12] = 0; mem[13] = 0; mem[14] = 0; mem[15] = 0;
        #40;
        $display("m2=%0d m7=%0d m15=%0d snoop=%0d wptr=%0d",
                 mem[2], mem[7], mem[15], snoop, wptr);
        $finish;
      end
    endmodule
  `,

  'functions with case': `
    module tb;
      reg [7:0] v;
      wire [7:0] g;
      function [7:0] gray;
        input [7:0] x;
        gray = x ^ (x >> 1);
      endfunction
      function [2:0] pri;
        input [3:0] x;
        begin
          casez (x)
            4'b???1: pri = 3'd0;
            4'b??10: pri = 3'd1;
            4'b?100: pri = 3'd2;
            4'b1000: pri = 3'd3;
            default: pri = 3'd7;
          endcase
        end
      endfunction
      assign g = gray(v);
      initial begin
        v = 8'd0;
        #1 $display("g=%0h p=%0d", g, pri(v[3:0]));
        v = 8'd170;
        #1 $display("g=%0h p=%0d", g, pri(v[3:0]));
        v = 8'd77;
        #1 $display("g=%0h p=%0d", g, pri(v[3:0]));
        $finish;
      end
    endmodule
  `,

  'operator semantics': `
    module tb;
      reg [7:0] a, b;
      wire [7:0] q = (a * b) ^ (a / (b + 8'd1)) ^ (a % 8'd7) ^ {a[3:0], b[3:0]};
      wire r = ((&a[2:0]) | (^b) | (!a)) || (a >= b && a != 8'haa);
      wire [7:0] y = r ? q : (~q) - 8'd3;
      wire [15:0] w = {8'd0, a} << b[2:0];
      initial begin
        a = 8'd0; b = 8'd0;
        #1 $display("y=%0h w=%0h", y, w);
        a = 8'd255; b = 8'd3;
        #1 $display("y=%0h w=%0h", y, w);
        a = 8'd170; b = 8'd170;
        #1 $display("y=%0h w=%0h", y, w);
        a = 8'd7; b = 8'd200;
        #1 $display("y=%0h w=%0h", y, w);
        $finish;
      end
    endmodule
  `,

  'part-select writes (BCD counter)': `
    module tb;
      reg clk, rst;
      reg [7:0] d;
      always @(posedge clk or posedge rst) begin
        if (rst) d <= 8'h00;
        else if (d[3:0] == 4'd9) begin
          d[3:0] <= 4'd0;
          d[7:4] <= d[7:4] + 4'd1;
        end else begin
          d[3:0] <= d[3:0] + 4'd1;
        end
      end
      always #1 clk = ~clk;
      initial begin
        clk = 0; rst = 1;
        #4 rst = 0;
        #46 $display("d=%0h", d);
        #30 $display("d=%0h", d);
        $finish;
      end
    endmodule
  `,
};

CASES['signed alu ops (>>> and signed compares)'] = `
    module tb;
      reg signed [15:0] a;
      reg [15:0] sr, tcp;
      reg gz, lz;
      initial begin
        a = 16'h8001; sr = 0; tcp = 0; gz = 0; lz = 0;
        #1 sr = a >>> 1; tcp = ~a + 1'b1; gz = a > 0; lz = a < 0;
        $display("sr=%0h tcp=%0h gz=%0b lz=%0b", sr, tcp, gz, lz);
        a = 16'd42;
        #1 sr = a >>> 1; gz = a > 0; lz = a < 0;
        $display("sr=%0h gz=%0b lz=%0b", sr, gz, lz);
        $finish;
      end
    endmodule
  `;

CASES['wide register file with indexed part-selects'] = `
    module tb;
      reg clk;
      reg [63:0] register;
      reg [1:0] a1, a3;
      reg [15:0] d3;
      wire [15:0] data1 = register[16*a1 +: 16];
      always @(posedge clk) register[16*a3 +: 16] <= d3;
      always #1 clk = ~clk;
      initial begin
        clk = 0; register = 64'b0; a1 = 0; a3 = 3; d3 = 16'hBEEF;
        #2 a3 = 1; d3 = 16'h1234;
        #2 a1 = 3;
        #1 $display("d1=%0h", data1);
        #1 a1 = 1;
        #1 $display("d1=%0h", data1);
        $finish;
      end
    endmodule
  `;

CASES['replication, for loops, integers'] = `
    module tb;
      reg [7:0] imm;
      wire [15:0] sx = {{8{imm[7]}}, imm[7:0]};
      reg [15:0] mem [0:31];
      reg [15:0] sum;
      integer i;
      initial begin
        imm = 8'h80; sum = 0;
        for (i = 0; i < 32; i = i + 1) mem[i] = i * 5;
        for (i = 0; i < 32; i = i + 1) sum = sum + mem[i];
        #1 $display("sx=%0h sum=%0d", sx, sum);
        imm = 8'h7f;
        #1 $display("sx=%0h", sx);
        $finish;
      end
    endmodule
  `;

CASES['tristate bus handshake with case equality'] = `
    module tb;
      reg drv_a, drv_b;
      reg [15:0] da, db;
      wire [15:0] bus;
      assign bus = drv_a ? da : 16'bz;
      assign bus = drv_b ? db : 16'bz;
      wire idle = bus === 16'bz;
      initial begin
        drv_a = 0; drv_b = 0; da = 16'h9006; db = 16'hCAFE;
        #1 $display("idle=%0b", idle);
        #1 drv_a = 1;
        #1 $display("bus=%0h idle=%0b", bus, idle);
        #1 drv_a = 0;
        #1 drv_b = 1;
        #1 $display("bus=%0h idle=%0b", bus, idle);
        #1 drv_b = 0;
        #1 $display("idle=%0b", idle);
        $finish;
      end
    endmodule
  `;

CASES['ANSI port list: bare names inherit the preceding direction and range'] = `
  module adder(
    input [7:0] a, b,
    input cin,
    output [8:0] sum, chk
  );
    assign sum = a + b + cin;
    assign chk = sum ^ 9'h1ff;
  endmodule
  module tb;
    reg [7:0] x, y;
    wire [8:0] s, c;
    adder u(.a(x), .b(y), .cin(1'b1), .sum(s), .chk(c));
    initial begin
      x = 8'd200; y = 8'd100;
      #1 $display("s=%0d c=%0d", s, c);
      $finish;
    end
  endmodule
`;

describe.skipIf(!hasIcarus())('differential: our kernel vs Icarus Verilog', () => {
  for (const [name, src] of Object.entries(CASES)) {
    it(name, () => {
      const icarus = runIcarus(src);
      expect(icarus.length).toBeGreaterThan(0);
      expect(runOurs(src), 'compiled evaluators').toEqual(icarus);
      expect(runOurs(src, true), 'interpreted reference').toEqual(icarus);
    });
  }
});
