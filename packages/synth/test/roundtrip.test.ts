// ROADMAP stage 1: synthesize -> emit -> simulate must reproduce the
// original design's $display output bit-for-bit, original testbench
// unchanged. The fixtures are shaped like sel2rtl's emitted RTL (assign
// datapaths, single-assign @(*), posedge FSMs with case/if, memories with
// ROM init) because that subset is the stage-1 contract; all seven real
// sel2rtl artifacts round-trip under this same harness (checked out of
// tree -- they live in the sel2rtl repo).
//
// Testbench ground rules follow kernel/test/icarus.ts: init every reg at
// t=0, %0d only, end with $finish, sample only after reset settles.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import type { SimOptions } from '@owaveform/kernel';
import { synthesize, emitVerilog, SynthError } from '../src/index.js';
// the kernel's differential helper is the single source for oracle runs
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

interface Fixture {
  name: string;
  dut: string;
  tb: string;
  opts?: SimOptions;
}

const fixtures: Fixture[] = [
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
];

function emitted(f: Fixture): string {
  return emitVerilog(synthesize(elaborate(parse(f.dut))));
}

describe('stage 1 round-trip: original and synthesized designs agree', () => {
  for (const f of fixtures) {
    it(f.name, () => {
      const o = { cycles: 400, ...f.opts };
      const ref = simulate(elaborate(parse(f.dut + '\n' + f.tb)), o);
      const syn = emitted(f);
      const sim = simulate(elaborate(parse(syn + '\n' + f.tb)), o);
      expect(ref.output.length).toBeGreaterThan(0);
      expect(sim.output).toEqual(ref.output);
    });
  }

  it('the FSM keeps its ROM as a constant init and its always block', () => {
    const syn = emitted(fixtures[3]);
    expect(syn).toContain('always @(posedge clk)');
    expect(syn).toContain('initial begin');
    expect(syn).toContain('rom[2] =');
  });
});

// The netlist must mean the same thing to both simulators: the emitted
// Verilog carries explicit widths and signedness on every cell, so our
// kernel and the oracle have no room to disagree about it.
describe.skipIf(!hasIcarus())('emitted netlists are simulator-independent', () => {
  for (const f of fixtures) {
    it(f.name, () => {
      const syn = emitted(f);
      const src = syn + '\n' + f.tb;
      const ours = simulate(elaborate(parse(src)), { cycles: 9000, ...f.opts }).output;
      expect(runIcarus(src)).toEqual(ours);
      expect(ours.length).toBeGreaterThan(0);
    });
  }
});

describe('outside the subset fails loudly, never silently', () => {
  const synth = (src: string) => () => synthesize(elaborate(parse(src)));

  it('rejects testbench constructs', () => {
    expect(synth(`module tb; reg clk; always #1 clk = ~clk; endmodule`)).toThrowError(SynthError);
    expect(synth(`module t; initial begin $display("hi"); end endmodule`)).toThrowError(
      /initial block is not a constant memory init/,
    );
  });

  it('rejects blocking assignment in an edge process', () => {
    expect(
      synth(`module t(clk, y); input clk; output [7:0] y; reg [7:0] y;
        always @(posedge clk) y = y + 1; endmodule`),
    ).toThrowError(/blocking assignment/);
  });

  it('rejects casez', () => {
    expect(
      synth(`module t(clk, s, y); input clk; input [1:0] s; output y; reg y;
        always @(posedge clk) casez (s) 2'b1?: y <= 1; default: y <= 0; endcase
        endmodule`),
    ).toThrowError(/casez/);
  });

  it('rejects x/z literals (a masked constant would be silently wrong)', () => {
    expect(
      synth(`module t(a, y); input [3:0] a; output [3:0] y;
        assign y = a & 4'b10x1; endmodule`),
    ).toThrowError(/x\/z digits/);
  });

  it('rejects a two-edge process that is not the canonical reset shape', () => {
    expect(
      synth(`module t(clk, rst, y); input clk, rst; output [3:0] y; reg [3:0] y;
        always @(posedge clk or posedge rst) y <= y + 1; endmodule`),
    ).toThrowError(/canonical async-reset shape/);
  });

  it('rejects a register written under async reset but never reset', () => {
    expect(
      synth(`module t(clk, rst, y, z); input clk, rst; output [3:0] y, z; reg [3:0] y, z;
        always @(posedge clk or posedge rst) begin
          if (rst) y <= 4'd0;
          else begin y <= y + 1; z <= z + 1; end
        end endmodule`),
    ).toThrowError(/never reset/);
  });

  it('rejects signals wider than 32 bits', () => {
    expect(
      synth(`module t(a, y); input [39:0] a; output [39:0] y;
        assign y = a; endmodule`),
    ).toThrowError(/wider than 32 bits/);
  });

  it('rejects double drivers', () => {
    expect(
      synth(`module t(a, y); input a; output y;
        assign y = a; assign y = ~a; endmodule`),
    ).toThrowError(/two combinational drivers/);
  });
});
