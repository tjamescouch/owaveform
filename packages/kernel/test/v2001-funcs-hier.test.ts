import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'Verilog-2001 ANSI signed functions sign-extend and clamp',
    src: `module t;
  function signed [15:0] sat16(input signed [31:0] x);
    begin
      if (x > 32767) sat16 = 16'sd32767;
      else if (x < -32768) sat16 = -16'sd32768;
      else sat16 = x[15:0];
    end
  endfunction

  function signed [31:0] mac2(input signed [15:0] a, b, c);
    mac2 = a * b + c;
  endfunction

  reg signed [15:0] a, b, c;
  wire signed [31:0] m = mac2(a, b, c);
  wire signed [31:0] cl = sat16(m);
  initial begin
    a = -300; b = 200; c = -500;
    #1 $display("M %0d CL %0d", m, cl);
    a = 200; b = 200; c = 10;
    #1 $display("M2 %0d CL2 %0d", m, cl);
    $finish;
  end
endmodule`,
    expect: ['M -60500 CL -32768', 'M2 40010 CL2 32767'],
  },
  {
    name: '$signed and $unsigned casts steer context extension and shifts',
    src: `module t;
  reg [7:0] u;
  reg signed [7:0] s;
  wire signed [15:0] sext = $signed(u);
  wire [15:0] zext = $unsigned(s);
  wire signed [15:0] ashr = $signed(u) >>> 2;
  wire [15:0] lshr = $unsigned(s) >>> 2;
  initial begin
    u = 8'hF4;
    s = -8'sd12;
    #1 $display("SEXT %0d ZEXT %0d ASHR %0d LSHR %0d", sext, zext, ashr, lshr);
    $finish;
  end
endmodule`,
    expect: ['SEXT -12 ZEXT 244 ASHR -3 LSHR 61'],
  },
  {
    name: 'hierarchical testbench writes and reads child memories and signals',
    src: `module child;
  reg [6:0] tok [0:3];
  reg signed [15:0] acc;
  wire [7:0] sum01 = tok[0] + tok[1];
endmodule

module tb;
  child dut();
  initial begin
    dut.tok[0] = 7'd53;
    dut.tok[1] = 7'd52;
    dut.acc = -16'sd19;
    #1 $display("T0 %0d SUM %0d ACC %0d", dut.tok[0], dut.sum01, dut.acc);
    $finish;
  end
endmodule`,
    expect: ['T0 53 SUM 105 ACC -19'],
  },
];

describe('Verilog-2001 signed functions, $signed/$unsigned, and hierarchical references', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect);
    });
  }

  it('elaborates $readmemh with a whole memory argument without throwing', () => {
    const src = `module t;
  reg [15:0] rom [0:3];
  initial $readmemh("weights.hex", rom);
  initial begin
    rom[0] = 16'h0800;
    #1 $display("ROM0 %0d", rom[0]);
    $finish;
  end
endmodule`;
    expect(runOurs(src)).toEqual(['ROM0 2048']);
  });
});

describe.skipIf(!hasIcarus())('Verilog-2001 additions match Icarus', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runIcarus(c.src)).toEqual(c.expect);
    });
  }
});
