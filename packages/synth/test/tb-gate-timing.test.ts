import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate, type Change } from '@owaveform/kernel';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import {
  emitMappedVerilog,
  emitVerilog,
  extractTestbenchDut,
  MAPPED_PRIMITIVES,
  optimize,
  simulateExtractedDutTimed,
  synthesize,
  SynthError,
  techmap,
} from '../src/index.js';

function valueAt(list: Change[], t: number): number {
  let v = 0;
  for (const [ct, cv] of list) {
    if (ct <= t) v = cv;
    else break;
  }
  return v;
}

const RIPPLE_SRC = `
  module full_add (input a, input b, input cin, output sum, output cout);
    assign sum = a ^ b ^ cin;
    assign cout = (a & b) | (cin & (a ^ b));
  endmodule

  module ripple4 (
    input [3:0] a,
    input [3:0] b,
    input cin,
    output [3:0] sum,
    output cout
  );
    wire c1, c2, c3;
    full_add fa0 (.a(a[0]), .b(b[0]), .cin(cin), .sum(sum[0]), .cout(c1));
    full_add fa1 (.a(a[1]), .b(b[1]), .cin(c1),  .sum(sum[1]), .cout(c2));
    full_add fa2 (.a(a[2]), .b(b[2]), .cin(c2),  .sum(sum[2]), .cout(c3));
    full_add fa3 (.a(a[3]), .b(b[3]), .cin(c3),  .sum(sum[3]), .cout(cout));
  endmodule
`;

describe('testbench-driven DUT extraction and picosecond gate timing', () => {
  it('extracts a combinational ripple-adder DUT from a behavioral testbench and surfaces carry-chain bounces', () => {
    const src = `
      ${RIPPLE_SRC}
      module ripple4_tb;
        reg [3:0] a, b;
        reg cin;
        wire [3:0] sum;
        wire cout;
        ripple4 uut (.a(a), .b(b), .cin(cin), .sum(sum), .cout(cout));
        initial begin
          a = 4'b0000; b = 4'b0000; cin = 0;
          #10 a = 4'b1111; b = 4'b0000; cin = 0;
          #10 cin = 1; // ripples carry through all 4 stages: 4'hF + 1 -> 4'h0, cout=1
          #10 a = 4'b0101; b = 4'b0011; cin = 0;
          #10 $finish;
        end
      endmodule
    `;
    const ast = parse(src);
    const tbDesign = elaborate(ast, 'ripple4_tb');
    const sim = simulate(tbDesign);

    const extracted = extractTestbenchDut(ast, tbDesign, sim, { periodPs: 10_000 });
    expect(extracted).not.toBeNull();
    expect(extracted!.instName).toBe('uut');
    expect(extracted!.moduleName).toBe('ripple4');
    expect(extracted!.sta.resources.luts).toBeGreaterThan(0);

    const timed = simulateExtractedDutTimed(extracted!);
    const sumTrace = timed.changes.get('uut.sum')!;
    const coutTrace = timed.changes.get('uut.cout')!;
    expect(sumTrace).toBeTruthy();

    // During vector #2 (t = 20_000 ps .. 29_999 ps: 4'hF + 0 + 1 -> 4'h0, cout=1),
    // intermediate staggered bit transitions occur before settling to sum=0, cout=1.
    const step2Changes = sumTrace.filter(([t]) => t > 20_000 && t < 30_000);
    expect(step2Changes.length).toBeGreaterThan(1);
    expect(valueAt(sumTrace, 29_500)).toBe(0);
    expect(valueAt(coutTrace, 29_500)).toBe(1);
    // Vector #3 (5 + 3 = 8) settles to 8 before end of run
    expect(valueAt(sumTrace, 39_500)).toBe(8);
  });

  it('matches Icarus Verilog 13.0 across synthesized and techmapped bit-select output assembly and refuses partial/overlapping drivers', () => {
    const d = elaborate(parse(RIPPLE_SRC), 'ripple4');
    const opt = optimize(synthesize(d));
    const mapped = techmap(opt);

    const tb = `
      module tb;
        reg [3:0] a, b;
        reg cin;
        wire [3:0] sum;
        wire cout;
        ripple4 u (.a(a), .b(b), .cin(cin), .sum(sum), .cout(cout));
        integer i;
        initial begin
          for (i = 0; i < 512; i = i + 1) begin
            {cin, b, a} = i[8:0];
            #1 $display("%0d %0d %0d", i, cout, sum);
          end
          $finish;
        end
      endmodule
    `;
    const refSim = simulate(elaborate(parse(RIPPLE_SRC + tb), 'tb'), { maxTime: 2000 });
    const emitSrc = emitVerilog(opt) + '\n' + tb;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + tb;
    expect(simulate(elaborate(parse(emitSrc), 'tb'), { maxTime: 2000 }).output).toEqual(
      refSim.output,
    );
    expect(simulate(elaborate(parse(mapSrc), 'tb'), { maxTime: 2000 }).output).toEqual(
      refSim.output,
    );
    if (hasIcarus()) {
      expect(runIcarus(emitSrc)).toEqual(refSim.output);
      expect(runIcarus(mapSrc)).toEqual(refSim.output);
    }

    // Partial (undriven bit) vector continuous assign is refused by name
    expect(() =>
      synthesize(
        elaborate(
          parse(`
            module partial_drv (input a, output [1:0] y);
              assign y[0] = a;
            endmodule
          `),
        ),
      ),
    ).toThrowError(SynthError);
    expect(() =>
      synthesize(
        elaborate(
          parse(`
            module partial_drv (input a, output [1:0] y);
              assign y[0] = a;
            endmodule
          `),
        ),
      ),
    ).toThrow(/leaves bit 1 undriven/);

    // Overlapping slice continuous assign is refused by name
    expect(() =>
      synthesize(
        elaborate(
          parse(`
            module overlap_drv (input [1:0] a, input b, output [1:0] y);
              assign y[1:0] = a;
              assign y[1] = b;
            endmodule
          `),
        ),
      ),
    ).toThrow(/two combinational drivers/);
  });

  it('preserves testbench parameter overrides on a clocked DUT, matching RTL at 100 MHz and injecting X on setup violation when overclocked', () => {
    const src = `
      module param_acc #(parameter W = 4, parameter INIT = 0, parameter STEP = 1) (
        input clk,
        input rst,
        input en,
        output reg [W-1:0] acc
      );
        always @(posedge clk) begin
          if (rst) acc <= INIT;
          else if (en) acc <= acc + STEP;
        end
      endmodule

      module acc_tb;
        localparam WIDTH = 8;
        localparam START = 8'h7D;
        localparam INC = 1;
        reg clk, rst, en;
        wire [WIDTH-1:0] acc;
        param_acc #(.W(WIDTH), .INIT(START), .STEP(INC)) dut (
          .clk(clk), .rst(rst), .en(en), .acc(acc)
        );

        initial begin
          clk = 0; rst = 1; en = 0;
          #12 rst = 0; en = 1;
          #60 en = 0;
          #10 $finish;
        end
        always #5 clk = ~clk;
      endmodule
    `;
    const ast = parse(src);
    const tbDesign = elaborate(ast, 'acc_tb');
    const sim = simulate(tbDesign);

    // 1. At 100 MHz (10,000 ps period), setup/hold are clean and final value matches RTL (0x7D + 6 = 0x83)
    const extSafe = extractTestbenchDut(ast, tbDesign, sim, { periodPs: 10_000 })!;
    expect(extSafe).not.toBeNull();
    expect(extSafe.dutDesign.signals.get('acc')?.width).toBe(8);
    expect(extSafe.sta.minPeriodPs).not.toBeNull();

    const timedSafe = simulateExtractedDutTimed(extSafe);
    expect(timedSafe.violations).toHaveLength(0);
    const rtlFinal = valueAt(sim.changes.get('dut.acc')!, sim.endTime);
    const timedFinal = valueAt(timedSafe.changes.get('dut.acc')!, timedSafe.endTimePs);
    expect(rtlFinal).toBe(0x83);
    expect(timedFinal).toBe(rtlFinal);

    // 2. Setting periodPs just below STA minPeriodPs lands the 0x7F -> 0x80 carry ripple
    // directly inside the capture FF setup window, triggering setup violation + X-injection.
    const fastPeriodPs = extSafe.sta.minPeriodPs! - Math.floor(extSafe.sta.model.ffSetupPs / 2);
    const timedFast = simulateExtractedDutTimed(extSafe, { periodPs: fastPeriodPs });
    expect(timedFast.violations.length).toBeGreaterThan(0);
    const accTrace = timedFast.changes.get('dut.acc')!;
    expect(accTrace.some(([, , x]) => (x ?? 0) !== 0)).toBe(true);
  });

  it('offsets testbench DUT inputs driven on @(posedge clk) so capture flops count cleanly without setup violations (F216)', () => {
    const src = `
      module dff4(input clk, input [3:0] d, output reg [3:0] q);
        always @(posedge clk) q <= d;
      endmodule

      module dff4_tb;
        reg clk = 0;
        reg [3:0] d = 0;
        wire [3:0] q;
        dff4 dut (.clk(clk), .d(d), .q(q));
        always #5 clk = ~clk;
        always @(posedge clk) d <= d + 4'd1;
        initial #100 $finish;
      endmodule
    `;
    const ast = parse(src);
    const tbDesign = elaborate(ast, 'dff4_tb');
    const sim = simulate(tbDesign);
    const extracted = extractTestbenchDut(ast, tbDesign, sim, { periodPs: 10_000 })!;
    expect(extracted).not.toBeNull();

    const timed = simulateExtractedDutTimed(extracted);
    expect(timed.violations).toEqual([]);
    const qCh = timed.changes.get('dut.q')!;
    // 1st edge at 5 ns captures initial d=0; 2nd edge at 15 ns captures 1; 3rd at 25 ns captures 2; 4th at 35 ns captures 3
    expect(valueAt(qCh, 18_000)).toBe(1);
    expect(valueAt(qCh, 28_000)).toBe(2);
    expect(valueAt(qCh, 38_000)).toBe(3);
  });

  it('extracts and synthesizes multiple connected DUT modules wired directly inside a testbench while skipping behavioral monitors', () => {
    const src = `
      module gray_enc #(parameter W = 4) (
        input clk,
        input rst,
        input en,
        output reg [W-1:0] bin_o,
        output [W-1:0] gray_o
      );
        always @(posedge clk) begin
          if (rst) bin_o <= 0;
          else if (en) bin_o <= bin_o + 1'b1;
        end
        assign gray_o = bin_o ^ (bin_o >> 1);
      endmodule

      module accum_pipe #(parameter W = 4) (
        input clk,
        input rst,
        input [W-1:0] x_i,
        output reg [W+3:0] sum_o
      );
        always @(posedge clk) begin
          if (rst) sum_o <= 0;
          else sum_o <= sum_o + x_i;
        end
      endmodule

      module behav_mon (input clk, input [7:0] val);
        always @(posedge clk) begin
          if (val === 8'hFF) $display("sat");
        end
      endmodule

      module multi_dut_tb;
        localparam WIDTH = 4;
        reg clk = 0;
        reg rst_n = 0;
        reg en = 0;
        wire rst = ~rst_n;
        wire [WIDTH-1:0] bin_w;
        wire [WIDTH-1:0] gray_w;
        wire [WIDTH+3:0] total_w;

        gray_enc #(.W(WIDTH)) u_enc (
          .clk(clk),
          .rst(rst),
          .en(en),
          .bin_o(bin_w),
          .gray_o(gray_w)
        );

        accum_pipe #(.W(WIDTH)) u_acc (
          .clk(clk),
          .rst(rst),
          .x_i(gray_w),
          .sum_o(total_w)
        );

        behav_mon u_mon (.clk(clk), .val(total_w));

        always #5 clk = ~clk;
        initial begin
          rst_n = 0; en = 0;
          #12 rst_n = 1; en = 1;
          #50 en = 0;
          #10 $display("BIN=%0d TOTAL=%0d", bin_w, total_w);
          $finish;
        end
      endmodule
    `;

    const ast = parse(src);
    const tbDesign = elaborate(ast, 'multi_dut_tb');
    const sim = simulate(tbDesign);
    expect(sim.output).toEqual(['BIN=5 TOTAL=19']);
    if (hasIcarus()) {
      expect(runIcarus(src)).toEqual(['BIN=5 TOTAL=19']);
    }

    const extracted = extractTestbenchDut(ast, tbDesign, sim, { periodPs: 10_000 })!;
    expect(extracted).not.toBeNull();
    expect(extracted.instName).toBe('');
    expect(extracted.instNames).toEqual(['u_enc', 'u_acc']);
    expect(extracted.moduleName).toBe('u_enc+u_acc');
    expect(extracted.sta.resources.ffs).toBe(12); // 4-bit bin_o + 8-bit sum_o

    const timed = simulateExtractedDutTimed(extracted);
    expect(timed.violations).toEqual([]);
    expect(timed.changes.has('u_enc.bin_o')).toBe(true);
    expect(timed.changes.has('u_acc.sum_o')).toBe(true);
    expect(timed.changes.has('total_w')).toBe(true);
    expect(valueAt(timed.changes.get('u_enc.bin_o')!, timed.endTimePs)).toBe(5);
    expect(valueAt(timed.changes.get('total_w')!, timed.endTimePs)).toBe(19);
  });

  it('F289: does not merge unrelated DUT and golden reference model into one assembly', () => {
    const src = `
      module counter(input clk, input rst, output reg [7:0] q);
        always @(posedge clk) q <= rst ? 8'd0 : q + 8'd1;
      endmodule
      module ref_counter(input clk, input rst, output reg [7:0] q);
        always @(posedge clk) q <= rst ? 8'd0 : q + 8'd1;
      endmodule
      module tb;
        reg clk = 0;
        reg rst = 1;
        wire [7:0] q, q_ref;
        counter dut (.clk(clk), .rst(rst), .q(q));
        ref_counter golden (.clk(clk), .rst(rst), .q(q_ref));
        always #5 clk = ~clk;
        initial begin
          #12 rst = 0;
          #30 $finish;
        end
      endmodule
    `;
    const ast = parse(src);
    const tbDesign = elaborate(ast, 'tb');
    const sim = simulate(tbDesign);
    const extracted = extractTestbenchDut(ast, tbDesign, sim, { periodPs: 10_000 })!;
    expect(extracted).not.toBeNull();
    expect(extracted.instName).toBe('dut');
    expect(extracted.sta.resources.ffs).toBe(8);
  });
});
