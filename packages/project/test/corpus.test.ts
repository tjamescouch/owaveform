/*
 * G1.1 multi-file differential corpus: 12 multi-file Verilog projects verified
 * bit-identically against pinned Icarus Verilog 13.0 (both `$display` output
 * and 4-state VCD waveforms including xmask, across compiled and interpreted
 * kernel modes).
 */
import { describe, expect, it } from 'vitest';
import {
  compileProject,
  OWAVEFORM_VERSION,
  type ProjectInput,
  type ProjectManifest,
} from '../src/index.js';
import { diffProjectWithIcarus, hasIcarus } from '../src/node.js';

const icarusAvailable = hasIcarus();

function makeManifest(partial: Omit<ProjectManifest, 'version' | 'owaveform'>): ProjectManifest {
  return {
    version: 1,
    owaveform: OWAVEFORM_VERSION,
    ...partial,
  };
}

interface CorpusCase {
  name: string;
  project: ProjectInput;
  top?: string;
  expectOutputLines?: number;
  expectSignals?: boolean;
}

const CORPUS: CorpusCase[] = [
  {
    name: '01-nested-includes',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/adder.v', 'tb/tb.v'],
        includeDirs: ['inc', 'common'],
        top: 'tb',
      }),
      files: {
        'common/base.vh': "`define BASE_W 8\n`define MAGIC 8'h5A\n",
        'inc/sub/level2.vh': '`include "base.vh"\n`define MASK (`MAGIC ^ 8\'h0F)\n',
        'inc/level1.vh': '`include "sub/level2.vh"\n`define ADD_BIAS 8\'d3\n',
        'rtl/adder.v': `
\`include "level1.vh"
module adder(
  input [\`BASE_W-1:0] a,
  input [\`BASE_W-1:0] b,
  output [\`BASE_W-1:0] y
);
  assign y = (a + b + \`ADD_BIAS) ^ \`MASK;
endmodule
`,
        'tb/tb.v': `
\`include "level1.vh"
module tb;
  reg [\`BASE_W-1:0] a, b;
  wire [\`BASE_W-1:0] y;
  adder dut(.a(a), .b(b), .y(y));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    a = 8'd10; b = 8'd20;
    #5 $display("y1=%0h", y);
    a = 8'hF0; b = 8'h15;
    #5 $display("y2=%0h", y);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '02-macros-across-files',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['defs/step1.vh', 'rtl/mod_a.v', 'defs/step2.vh', 'rtl/mod_b.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'defs/step1.vh': "`define MODE_ADD\n`define SCALE 4'd3\n",
        'rtl/mod_a.v': `
module mod_a(input [7:0] x, output [7:0] y);
\`ifdef MODE_ADD
  assign y = x + \`SCALE;
\`else
  assign y = x - \`SCALE;
\`endif
endmodule
`,
        'defs/step2.vh': "`undef MODE_ADD\n`define SCALE 4'd5\n",
        'rtl/mod_b.v': `
module mod_b(input [7:0] x, output [7:0] y);
\`ifdef MODE_ADD
  assign y = x + \`SCALE;
\`else
  assign y = x - \`SCALE;
\`endif
endmodule
`,
        'tb/tb.v': `
module tb;
  reg [7:0] x;
  wire [7:0] ya, yb;
  mod_a ua(.x(x), .y(ya));
  mod_b ub(.x(x), .y(yb));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    x = 8'd20;
    #5 $display("a=%0d b=%0d", ya, yb);
    x = 8'd50;
    #5 $display("a=%0d b=%0d", ya, yb);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '03-manifest-defines',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/alu.v', 'tb/tb.v'],
        defines: { DATA_W: '12', ENABLE_XOR: '1' },
        top: 'tb',
      }),
      files: {
        'rtl/alu.v': `
module alu(
  input [\`DATA_W-1:0] a,
  input [\`DATA_W-1:0] b,
  input sel,
  output [\`DATA_W-1:0] y
);
\`ifdef ENABLE_XOR
  assign y = sel ? (a ^ b) : (a + b);
\`else
  assign y = sel ? (a & b) : (a + b);
\`endif
endmodule
`,
        'tb/tb.v': `
module tb;
  reg [\`DATA_W-1:0] a, b;
  reg sel;
  wire [\`DATA_W-1:0] y;
  alu dut(.a(a), .b(b), .sel(sel), .y(y));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    a = 12'hABC; b = 12'h123; sel = 0;
    #5 $display("sum=%0h", y);
    sel = 1;
    #5 $display("xor=%0h", y);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '04-param-hierarchy',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/leaf.v', 'rtl/mid.v', 'rtl/top.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'rtl/leaf.v': `
module leaf #(parameter W = 4, parameter BIAS = 1) (
  input [W-1:0] in_v,
  output [W-1:0] out_v
);
  assign out_v = in_v + BIAS;
endmodule
`,
        'rtl/mid.v': `
module mid #(parameter W = 8, parameter B1 = 2, parameter B2 = 3) (
  input [W-1:0] a,
  output [W-1:0] y
);
  wire [W-1:0] t;
  leaf #(.W(W), .BIAS(B1)) u0(.in_v(a), .out_v(t));
  leaf #(.W(W), .BIAS(B2)) u1(.in_v(t), .out_v(y));
endmodule
`,
        'rtl/top.v': `
module top #(parameter W = 10) (
  input [W-1:0] x,
  output [W-1:0] y
);
  mid #(.W(W), .B1(7), .B2(11)) u_mid(.a(x), .y(y));
endmodule
`,
        'tb/tb.v': `
module tb;
  reg [9:0] x;
  wire [9:0] y;
  top #(.W(10)) dut(.x(x), .y(y));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    x = 10'd100;
    #5 $display("y=%0d", y);
    x = 10'd1020;
    #5 $display("y=%0d", y);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '05-x-propagation',
    expectOutputLines: 3,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/mux_unit.v', 'rtl/logic_unit.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'rtl/mux_unit.v': `
module mux_unit(
  input sel,
  input [3:0] a,
  input [3:0] b,
  output [3:0] y
);
  assign y = sel ? a : b;
endmodule
`,
        'rtl/logic_unit.v': `
module logic_unit(
  input [3:0] a,
  input [3:0] b,
  output [3:0] band,
  output [3:0] bor,
  output [3:0] sum
);
  assign band = a & b;
  assign bor  = a | b;
  assign sum  = a + b;
endmodule
`,
        'tb/tb.v': `
module tb;
  reg sel;
  reg [3:0] a, b;
  wire [3:0] ym, band, bor, sum;
  mux_unit u_mux(.sel(sel), .a(a), .b(b), .y(ym));
  logic_unit u_log(.a(a), .b(b), .band(band), .bor(bor), .sum(sum));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    // Initial X state
    #2 $display("t2 ym=%b band=%b bor=%b sum=%b", ym, band, bor, sum);
    // Partial X bits: 0 & x == 0, 1 | x == 1, addition smears X
    sel = 1'bx; a = 4'b10x1; b = 4'b1100;
    #5 $display("t7 ym=%b band=%b bor=%b sum=%b eq=%b", ym, band, bor, sum, (band === 4'b1000));
    // Resolve to known values
    sel = 1'b1; a = 4'b0110; b = 4'b0011;
    #5 $display("t12 ym=%b band=%b bor=%b sum=%b", ym, band, bor, sum);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '06-generate-hierarchy',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/stage.v', 'rtl/chain.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'rtl/stage.v': `
module stage #(parameter INV = 0) (
  input [7:0] d,
  output [7:0] q
);
  assign q = INV ? (~d) : (d + 8'd1);
endmodule
`,
        'rtl/chain.v': `
module chain #(parameter N = 4) (
  input [7:0] in_d,
  output [7:0] out_q
);
  wire [8*(N+1)-1:0] bus;
  assign bus[7:0] = in_d;
  genvar i;
  generate
    for (i = 0; i < N; i = i + 1) begin : g_st
      stage #(.INV(i % 2)) u_st(
        .d(bus[8*i +: 8]),
        .q(bus[8*(i+1) +: 8])
      );
    end
  endgenerate
  assign out_q = bus[8*N +: 8];
endmodule
`,
        'tb/tb.v': `
module tb;
  reg [7:0] d;
  wire [7:0] q;
  chain #(.N(4)) dut(.in_d(d), .out_q(q));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    d = 8'h12;
    #5 $display("q1=%0h", q);
    d = 8'hA5;
    #5 $display("q2=%0h", q);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '07-signed-wide-cross-file',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/smul.v', 'rtl/wide_acc.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'rtl/smul.v': `
module smul(
  input signed [15:0] a,
  input signed [15:0] b,
  output signed [31:0] p
);
  assign p = a * b;
endmodule
`,
        'rtl/wide_acc.v': `
module wide_acc(
  input [47:0] base,
  input signed [31:0] delta,
  output [47:0] out_v
);
  assign out_v = base + {{16{delta[31]}}, delta};
endmodule
`,
        'tb/tb.v': `
module tb;
  reg signed [15:0] a, b;
  reg [47:0] base;
  wire signed [31:0] p;
  wire [47:0] out_v;
  smul u_mul(.a(a), .b(b), .p(p));
  wide_acc u_acc(.base(base), .delta(p), .out_v(out_v));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    a = -16'sd300; b = 16'sd400; base = 48'h0001_0000_0000;
    #5 $display("p=%0d out=%0h", p, out_v);
    a = -16'sd123; b = -16'sd456; base = 48'h0000_FFFF_0000;
    #5 $display("p=%0d out=%0h", p, out_v);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '08-fsm-counter-hierarchy',
    expectOutputLines: 5,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/counter.v', 'rtl/fsm.v', 'rtl/soc.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'rtl/counter.v': `
module counter #(parameter W = 4) (
  input clk,
  input rst,
  input en,
  output reg [W-1:0] cnt
);
  always @(posedge clk) begin
    if (rst) cnt <= {W{1'b0}};
    else if (en) cnt <= cnt + 1'b1;
  end
endmodule
`,
        'rtl/fsm.v': `
module fsm(
  input clk,
  input rst,
  input start,
  input done,
  output reg busy
);
  always @(posedge clk) begin
    if (rst) busy <= 1'b0;
    else if (!busy && start) busy <= 1'b1;
    else if (busy && done) busy <= 1'b0;
  end
endmodule
`,
        'rtl/soc.v': `
module soc(
  input clk,
  input rst,
  input start,
  output busy,
  output [3:0] cnt
);
  wire done = (cnt == 4'd3);
  fsm u_fsm(.clk(clk), .rst(rst), .start(start), .done(done), .busy(busy));
  counter #(.W(4)) u_cnt(.clk(clk), .rst(rst), .en(busy), .cnt(cnt));
endmodule
`,
        'tb/tb.v': `
module tb;
  reg clk, rst, start;
  wire busy;
  wire [3:0] cnt;
  soc dut(.clk(clk), .rst(rst), .start(start), .busy(busy), .cnt(cnt));
  always #5 clk = ~clk;
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    clk = 0; rst = 1; start = 0;
    #12 rst = 0; start = 1;
    #10 start = 0;
    $display("c1 busy=%b cnt=%0d", busy, cnt);
    #10 $display("c2 busy=%b cnt=%0d", busy, cnt);
    #10 $display("c3 busy=%b cnt=%0d", busy, cnt);
    #10 $display("c4 busy=%b cnt=%0d", busy, cnt);
    #10 $display("c5 busy=%b cnt=%0d", busy, cnt);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '09-include-dir-precedence',
    expectOutputLines: 1,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/a.v', 'other/b.v', 'tb/tb.v'],
        includeDirs: ['inc1', 'inc2'],
        top: 'tb',
      }),
      files: {
        // rtl/params.vh shadows inc1/params.vh when included from rtl/a.v
        'rtl/params.vh': "`define TAG 8'hA1\n",
        'inc1/params.vh': "`define TAG 8'hB2\n",
        'inc2/params.vh': "`define TAG 8'hC3\n",
        'inc2/only_inc2.vh': "`define EXTRA 8'h04\n",
        'rtl/a.v': `
\`include "params.vh"
\`include "only_inc2.vh"
module mod_a(output [7:0] y);
  assign y = \`TAG + \`EXTRA;
endmodule
`,
        'other/b.v': `
\`include "params.vh"
module mod_b(output [7:0] y);
  assign y = \`TAG;
endmodule
`,
        'tb/tb.v': `
module tb;
  wire [7:0] ya, yb;
  mod_a ua(.y(ya));
  mod_b ub(.y(yb));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    #5 $display("ya=%0h yb=%0h", ya, yb);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '10-testbench-switching',
    top: 'tb_edge',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/clamp.v', 'tb/tb_fast.v', 'tb/tb_edge.v'],
        top: 'clamp',
        testbenches: ['tb_fast', 'tb_edge'],
      }),
      files: {
        'rtl/clamp.v': `
module clamp #(parameter LO = 8'd10, parameter HI = 8'd200) (
  input [7:0] x,
  output [7:0] y
);
  assign y = (x < LO) ? LO : ((x > HI) ? HI : x);
endmodule
`,
        'tb/tb_fast.v': `
module tb_fast;
  reg [7:0] x;
  wire [7:0] y;
  clamp dut(.x(x), .y(y));
  initial begin
    x = 8'd50;
    #5 $display("fast=%0d", y);
    $finish;
  end
endmodule
`,
        'tb/tb_edge.v': `
module tb_edge;
  reg [7:0] x;
  wire [7:0] y;
  clamp dut(.x(x), .y(y));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb_edge);
    x = 8'd3;
    #5 $display("lo=%0d", y);
    x = 8'd250;
    #5 $display("hi=%0d", y);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '11-sv-typedef-enum-include',
    expectOutputLines: 3,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/op_alu.sv', 'tb/tb_alu.sv'],
        includeDirs: ['inc'],
        top: 'tb_alu',
      }),
      files: {
        'inc/opcodes.svh': `
typedef enum logic [1:0] {
  OP_ADD = 2'd0,
  OP_SUB = 2'd1,
  OP_XOR = 2'd2,
  OP_AND = 2'd3
} op_t;
`,
        'rtl/op_alu.sv': `
module op_alu(
  input logic [1:0] op,
  input logic [7:0] a,
  input logic [7:0] b,
  output logic [7:0] y
);
  \`include "opcodes.svh"
  always_comb begin
    case (op)
      OP_ADD: y = a + b;
      OP_SUB: y = a - b;
      OP_XOR: y = a ^ b;
      default: y = a & b;
    endcase
  end
endmodule
`,
        'tb/tb_alu.sv': `
module tb_alu;
  \`include "opcodes.svh"
  logic [1:0] op;
  logic [7:0] a, b;
  logic [7:0] y;
  op_alu dut(.op(op), .a(a), .b(b), .y(y));
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb_alu);
    a = 8'd30; b = 8'd12;
    op = OP_ADD; #5 $display("add=%0d", y);
    op = OP_SUB; #5 $display("sub=%0d", y);
    op = OP_XOR; #5 $display("xor=%0d", y);
    $finish;
  end
endmodule
`,
      },
    },
  },
  {
    name: '12-memory-and-functions',
    expectOutputLines: 2,
    expectSignals: true,
    project: {
      manifest: makeManifest({
        files: ['rtl/regfile.v', 'rtl/parity.v', 'rtl/top.v', 'tb/tb.v'],
        top: 'tb',
      }),
      files: {
        'rtl/regfile.v': `
module regfile(
  input clk,
  input we,
  input [1:0] waddr,
  input [7:0] wdata,
  input [1:0] raddr,
  output [7:0] rdata
);
  reg [7:0] mem [0:3];
  always @(posedge clk) begin
    if (we) mem[waddr] <= wdata;
  end
  assign rdata = mem[raddr];
endmodule
`,
        'rtl/parity.v': `
module parity(
  input [7:0] d,
  output p
);
  function calc_par;
    input [7:0] x;
    begin
      calc_par = ^x;
    end
  endfunction
  assign p = calc_par(d);
endmodule
`,
        'rtl/top.v': `
module top(
  input clk,
  input we,
  input [1:0] waddr,
  input [7:0] wdata,
  input [1:0] raddr,
  output [7:0] rdata,
  output par
);
  regfile u_rf(.clk(clk), .we(we), .waddr(waddr), .wdata(wdata), .raddr(raddr), .rdata(rdata));
  parity u_par(.d(rdata), .p(par));
endmodule
`,
        'tb/tb.v': `
module tb;
  reg clk, we;
  reg [1:0] waddr, raddr;
  reg [7:0] wdata;
  wire [7:0] rdata;
  wire par;
  top dut(.clk(clk), .we(we), .waddr(waddr), .wdata(wdata), .raddr(raddr), .rdata(rdata), .par(par));
  always #5 clk = ~clk;
  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    clk = 0; we = 1; waddr = 2'd1; wdata = 8'h35; raddr = 2'd1;
    #10 waddr = 2'd2; wdata = 8'h37;
    #10 we = 0; raddr = 2'd1;
    #2 $display("r1=%0h p=%b", rdata, par);
    raddr = 2'd2;
    #2 $display("r2=%0h p=%b", rdata, par);
    $finish;
  end
endmodule
`,
      },
    },
  },
];

describe('G1.1 multi-file differential corpus vs Icarus 13.0', () => {
  it('contains at least 10 distinct multi-file designs', () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(10);
  });

  for (const tc of CORPUS) {
    it.skipIf(!icarusAvailable)(tc.name, () => {
      const res = diffProjectWithIcarus(tc.project, { top: tc.top });
      expect(res.outputMismatches).toEqual([]);
      expect(res.signalMismatches).toEqual([]);
      expect(res.ok).toBe(true);
      if (tc.expectOutputLines !== undefined) {
        expect(res.oursOutput.length).toBe(tc.expectOutputLines);
      }
      if (tc.expectSignals) {
        expect(res.comparedSignals).toBeGreaterThan(0);
      }
    });
  }

  it.skipIf(!icarusAvailable)(
    '10-testbench-switching: alternate tb_fast also matches Icarus 13.0 and trims reachability',
    () => {
      const tc = CORPUS.find((c) => c.name === '10-testbench-switching')!;
      const res = diffProjectWithIcarus(tc.project, { top: 'tb_fast' });
      expect(res.ok).toBe(true);
      expect(res.oursOutput).toEqual(['fast=50']);

      const compiled = compileProject(tc.project, { top: 'tb_fast' });
      expect(compiled.reachableFiles).toEqual(['rtl/clamp.v', 'tb/tb_fast.v']);
      expect(compiled.reachableFiles).not.toContain('tb/tb_edge.v');
    },
  );
});
