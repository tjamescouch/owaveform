// G3.4: >32-bit waveform traces and synthesis (closing the D22 32-bit gap).
// Verifies end-to-end 48-bit signed MAC datapaths and 64-bit adders/shifters
// across Kernel trace recording, synthesize -> optimize -> emitVerilog ->
// techmap -> emitMappedVerilog -> simulateTimedMapped, and differential parity
// against Icarus Verilog 13.0.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate, type Change } from '@owaveform/kernel';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import {
  analyzeTiming,
  emitMappedJson,
  emitMappedVerilog,
  emitVerilog,
  extractTestbenchDut,
  MAPPED_PRIMITIVES,
  optimize,
  simulateExtractedDutTimed,
  synthesize,
  techmap,
} from '../src/index.js';

function wideValAt(list: Change[] | undefined, t: number): bigint | undefined {
  if (!list) return undefined;
  let wv: bigint | undefined;
  for (const e of list) {
    if (e[0] <= t) wv = e[3] !== undefined ? BigInt(e[3]) : BigInt(e[1] >>> 0);
    else break;
  }
  return wv;
}

const ALU64_DUT = `
module alu64 (
  input [63:0] a,
  input [63:0] b,
  input [5:0] sh,
  input [1:0] op,
  output [63:0] y,
  output lt_s,
  output eq_hi
);
  localparam [63:0] MAGIC = 64'hdeadbeef_cafebabe;
  wire [63:0] sum = a + b + (64'h00000001_00000000 + 64'h00000002_00000003);
  wire [63:0] xored = (a ^ MAGIC) << sh;
  wire signed [63:0] sa = a;
  wire signed [63:0] sb = b;
  wire [63:0] ash = $signed(sa) >>> sh;
  assign y = (op == 2'd0) ? sum :
             (op == 2'd1) ? xored :
             (op == 2'd2) ? ash : (a - b);
  assign lt_s = sa < sb;
  assign eq_hi = (y[63:32] == 32'hdeadbeef);
endmodule
`;

const ALU64_TB = `
module alu64_tb;
  reg [63:0] a, b;
  reg [5:0] sh;
  reg [1:0] op;
  wire [63:0] y;
  wire lt_s, eq_hi;

  alu64 uut (
    .a(a), .b(b), .sh(sh), .op(op),
    .y(y), .lt_s(lt_s), .eq_hi(eq_hi)
  );

  initial begin
    a = 64'h00000000_ffffffff; b = 64'h00000000_00000002; sh = 6'd0; op = 2'd0;
    #10 $display("%h %0d %0d", y, lt_s, eq_hi);
    a = 64'h00000000_00000000; b = 64'h00000000_00000001; sh = 6'd0; op = 2'd1;
    #10 $display("%h %0d %0d", y, lt_s, eq_hi);
    a = 64'h80000000_00000010; b = 64'h00000000_00000001; sh = 6'd36; op = 2'd2;
    #10 $display("%h %0d %0d", y, lt_s, eq_hi);
    a = 64'h12345678_9abcdef0; b = 64'hfedcba98_76543210; sh = 6'd17; op = 2'd1;
    #10 $display("%h %0d %0d", y, lt_s, eq_hi);
    a = 64'h00000010_00000000; b = 64'h00000001_00000001; sh = 6'd0; op = 2'd3;
    #10 $display("%h %0d %0d", y, lt_s, eq_hi);
    #10 $finish;
  end
endmodule
`;

const MAC48_DUT = `
module mac48 (
  input clk,
  input rst,
  input en,
  input signed [17:0] x,
  input signed [17:0] w,
  output reg signed [47:0] acc
);
  wire signed [35:0] prod = x * w;
  always @(posedge clk or posedge rst) begin
    if (rst) acc <= 48'hffff_0000_0005;
    else if (en) acc <= acc + prod;
  end
endmodule
`;

const MAC48_TB = `
module mac48_tb;
  reg clk, rst, en;
  reg signed [17:0] x, w;
  wire signed [47:0] acc;

  mac48 dut (.clk(clk), .rst(rst), .en(en), .x(x), .w(w), .acc(acc));

  initial begin
    clk = 0; rst = 1; en = 0; x = 0; w = 0;
    #12 rst = 0; en = 1;
    x = 18'sd90000;  w = 18'sd70000;  #10;
    $display("%h %0d", acc, acc);
    x = -18'sd120000; w = 18'sd110000; #10;
    $display("%h %0d", acc, acc);
    x = -18'sd65000; w = -18'sd80000; #10;
    $display("%h %0d", acc, acc);
    en = 0; #10;
    $display("%h %0d", acc, acc);
    $finish;
  end
  always #5 clk = ~clk;
endmodule
`;

describe('>32-bit traces and synthesis (G3.4)', () => {
  it('records upper-word-only transitions in Kernel.changes', () => {
    const src = `
      module upper_toggle;
        reg [63:0] bus;
        initial begin
          bus = 64'h00000001_00000000;
          #5 bus = 64'h00000002_00000000; // low 32 bits stay 0; only bits 33:32 change
          #5 bus = 64'hdeadbeef_00000000;
          #5 $finish;
        end
      endmodule
    `;
    const sim = simulate(elaborate(parse(src), 'upper_toggle'));
    const ch = sim.changes.get('bus')!;
    expect(ch.map(([t]) => t)).toEqual([0, 5, 10]);
    expect(wideValAt(ch, 0)).toBe(0x00000001_00000000n);
    expect(wideValAt(ch, 5)).toBe(0x00000002_00000000n);
    expect(wideValAt(ch, 10)).toBe(0xdeadbeef_00000000n);
    // F215: sim.changes for >32-bit signals (including X planes) must JSON.stringify cleanly
    const serialized = JSON.stringify(Object.fromEntries(sim.changes));
    expect(JSON.parse(serialized).bus).toEqual([
      [0, 0, 0, '0x100000000'],
      [5, 0, 0, '0x200000000'],
      [10, 0, 0, '0xdeadbeef00000000'],
    ]);
  });

  it('synthesizes, constant-folds, techmaps, and matches Icarus 13.0 on a 64-bit ALU/shifter', () => {
    const design = elaborate(parse(ALU64_DUT), 'alu64');
    const rawNl = synthesize(design);
    const optNl = optimize(rawNl);
    // 64'h00000001_00000000 + 64'h00000002_00000003 folds at 64-bit precision
    expect(optNl.cells.length).toBeLessThan(rawNl.cells.length);

    const mapped = techmap(optNl);
    expect(mapped.portBits.get('y')?.length).toBe(64);
    const json = JSON.parse(emitMappedJson(mapped));
    expect(json.modules.alu64.ports.y.bits.length).toBe(64);

    const refSim = simulate(elaborate(parse(ALU64_DUT + '\n' + ALU64_TB), 'alu64_tb'));
    const rawSrc = emitVerilog(rawNl) + '\n' + ALU64_TB;
    const optSrc = emitVerilog(optNl) + '\n' + ALU64_TB;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + ALU64_TB;

    expect(simulate(elaborate(parse(rawSrc), 'alu64_tb')).output).toEqual(refSim.output);
    expect(simulate(elaborate(parse(optSrc), 'alu64_tb')).output).toEqual(refSim.output);
    expect(simulate(elaborate(parse(mapSrc), 'alu64_tb')).output).toEqual(refSim.output);

    if (hasIcarus()) {
      expect(runIcarus(ALU64_DUT + '\n' + ALU64_TB)).toEqual(refSim.output);
      expect(runIcarus(optSrc)).toEqual(refSim.output);
      expect(runIcarus(mapSrc)).toEqual(refSim.output);
    }
  });

  it('synthesizes, maps to MULT18X18D + 48 FFs with wide async reset, and runs testbench Gate Timing on a 48-bit signed MAC', () => {
    const ast = parse(MAC48_DUT + '\n' + MAC48_TB);
    const dutDesign = elaborate(ast, 'mac48');
    const optNl = optimize(synthesize(dutDesign));
    const mapped = techmap(optNl);

    expect(mapped.muls.length).toBe(1);
    expect(mapped.ffs.length).toBe(48);
    const sta = analyzeTiming(mapped, { periodPs: 10_000 });
    expect(sta.fmaxMhz).not.toBeNull();

    const tbDesign = elaborate(ast, 'mac48_tb');
    const refSim = simulate(tbDesign);
    const optSrc = emitVerilog(optNl) + '\n' + MAC48_TB;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + MAC48_TB;

    expect(simulate(elaborate(parse(optSrc), 'mac48_tb')).output).toEqual(refSim.output);
    expect(simulate(elaborate(parse(mapSrc), 'mac48_tb')).output).toEqual(refSim.output);
    if (hasIcarus()) {
      expect(runIcarus(MAC48_DUT + '\n' + MAC48_TB)).toEqual(refSim.output);
      expect(runIcarus(optSrc)).toEqual(refSim.output);
      expect(runIcarus(mapSrc)).toEqual(refSim.output);
    }

    // Testbench-driven picosecond Gate Timing preserves full 48-bit acc trace!
    // Because mac48_tb drives inputs at #12 (0.3 * period before the #15 posedge),
    // choose periodPs >= 4 * the longest path, which starts at an input: 18x18 DSP, then the chain.
    const safePeriodPs = Math.ceil(sta.criticalPath!.requiredPeriodPs * 4);
    const extracted = extractTestbenchDut(ast, tbDesign, refSim, { periodPs: safePeriodPs })!;
    expect(extracted).not.toBeNull();
    const timed = simulateExtractedDutTimed(extracted);
    expect(timed.violations).toHaveLength(0);
    // F215: 36-bit products and 48-bit accumulators in both RTL and Gate Timing JSON.stringify cleanly
    expect(() => JSON.stringify(Object.fromEntries(refSim.changes))).not.toThrow();
    expect(() => JSON.stringify(Object.fromEntries(timed.changes))).not.toThrow();
    const rtlFinal = wideValAt(refSim.changes.get('dut.acc'), refSim.endTime);
    const timedFinal = wideValAt(timed.changes.get('dut.acc'), timed.endTimePs);
    expect(rtlFinal).toBeDefined();
    expect(timedFinal).toBe(rtlFinal);
  });
});
