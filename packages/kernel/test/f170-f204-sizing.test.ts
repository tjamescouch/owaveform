import { describe, expect, it } from 'vitest';
import { parse, type Expr, type ParamDecl } from '@owaveform/grammar';
import { constDecimalString, storeParam, type ParamEntry } from '../src/constant.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function parseExpr(exprSrc: string): Expr {
  const mod = parse(`module m; localparam P = ${exprSrc}; endmodule`).modules[0];
  return (mod.items[0] as ParamDecl).params[0].value;
}

describe('Branch 5 kernel constant and expression sizing findings (F170–F204)', () => {
  it('F204: grows ** width on unsized and lossless operands in localparam and runtime expressions', () => {
    const env = new Map<string, ParamEntry>();
    for (const [name, expr] of [
      ['A', '2**31'],
      ['B', '2**32'],
      ['C', '2**40 - 1'],
      ['D', '(-2)**33'],
      ['E', '2**0'],
    ] as const) {
      env.set(name, { c: storeParam(parseExpr(expr), env), lsb: 0 });
    }
    expect(constDecimalString(env.get('A')!.c)).toBe('2147483648');
    expect(constDecimalString(env.get('B')!.c)).toBe('4294967296');
    expect(constDecimalString(env.get('C')!.c)).toBe('1099511627775');
    expect(constDecimalString(env.get('D')!.c)).toBe('-8589934592');
    expect(constDecimalString(env.get('E')!.c)).toBe('1');

    const src = `module top;
  localparam A = 2**31;
  localparam B = 2**32;
  localparam C = 2**40 - 1;
  localparam [7:0] U8 = 8'd3;
  localparam P_U8 = U8 ** 10;
  reg [63:0] r64;
  reg [7:0] u8;
  initial begin
    u8 = 8'd1;
    r64 = A;
    $display("%0d %0d %0d %0d %0d", A, B, C, P_U8, r64);
    $display("%0d %0d %0d %b", 2**31, 2**32, 3000000000 ** 2, (3000000000 ** 2) + u8);
    r64 = 3000000000 ** 2;
    $display("%0d", r64);
    $finish;
  end
endmodule`;
    const comp = runOurs(src, false);
    const interp = runOurs(src, true);
    expect(comp).toEqual(interp);
    if (hasIcarus()) {
      expect(comp).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it("F170: left-pads unsized leading-x/z/? based literals ('bx, 'hz, 'h?2) past 32 bits", () => {
    const src = `module top;
  localparam LP_EQX = (40'bx === 'bx);
  localparam LP_EQZ = (40'bz === 'bz);
  localparam LP_NEX = (40'h00_ffff_ffff === 'bx);
  reg [39:0] x40, z40;
  reg hit1, hit2, hit3;
  initial begin
    x40 = 'bx;
    z40 = 'hz;
    hit1 = 0; hit2 = 0; hit3 = 0;
    casez (40'h12_3456_7892)
      'h?2: hit1 = 1;
      default: hit1 = 0;
    endcase
    casez (40'hff_ffff_fff3)
      'h?2: hit2 = 1;
      default: hit2 = 0;
    endcase
    casex (40'hab_cdef_0125)
      'hx5: hit3 = 1;
      default: hit3 = 0;
    endcase
    $display("%b %0d %0d %0d %0d %0d %0d %0d %0d",
      x40, LP_EQX, LP_EQZ, LP_NEX, (x40 === 'bx), (z40 === 'hz), hit1, hit2, hit3);
    $finish;
  end
endmodule`;
    const comp = runOurs(src, false);
    const interp = runOurs(src, true);
    expect(comp).toEqual(interp);
    expect(comp).toEqual(['xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx 1 1 0 1 1 1 0 1']);
    if (hasIcarus()) {
      expect(comp).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it('F174: yields x for out-of-range bit, part, and indexed part selects on parameters', () => {
    const src = `module top;
  localparam [7:0] T = 8'h5a;
  localparam Q1 = T[9];
  localparam Q2 = T[9:6];
  localparam [3:0] Q3 = T[9:6];
  initial begin
    $display("%b %b %b %b %b %b %b %b",
      T[9], T[9:6], T[-1], T[2:-2], T[6 +: 4], Q1, Q2, Q3);
    $finish;
  end
endmodule`;
    const comp = runOurs(src, false);
    const interp = runOurs(src, true);
    expect(comp).toEqual(interp);
    expect(comp).toEqual(['x xx01 x 010xx xx01 x xx01 xx01']);
    if (hasIcarus()) {
      expect(comp).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it('F177: preserves parameter width and signedness in constant-condition $display ternaries', () => {
    const src = `module top;
  localparam EN = 1;
  localparam M_NEG = -3;
  localparam [7:0] M_U8 = 8'd5;
  localparam signed [15:0] P16 = -16'sd1;
  reg [31:0] w32;
  reg [39:0] w40;
  initial begin
    w32 = 32'd99;
    w40 = 40'd7;
    $display("[%0d] [%d] [%d] [%0d] [%d] [%b]",
      EN ? M_NEG : w32,
      EN ? M_U8 : w32,
      1 ? 8'd5 : w32,
      EN ? -8'sd3 : w32,
      33'h1_0000_0001 ? P16 : {P16, w40},
      33'h1_0000_0001 ? P16 : {P16, w40});
    $finish;
  end
endmodule`;
    const comp = runOurs(src, false);
    const interp = runOurs(src, true);
    expect(comp).toEqual(interp);
    if (hasIcarus()) {
      expect(comp).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it('F178 & F191: evaluates $signed/$unsigned in castW context and memoizes deep nested casts in O(d)', () => {
    let nested = "(v8 + 'h8000_0000)";
    let nestedConst = "(1 + 'h8000_0000)";
    for (let i = 0; i < 80; i++) {
      const fn = i % 2 === 0 ? '$signed' : '$unsigned';
      nested = `${fn}(${nested})`;
      nestedConst = `${fn}(${nestedConst})`;
    }
    const src = `module top;
  localparam LP = ${nestedConst};
  localparam LP_NOT = $unsigned(~(|('h8000_0000)));
  reg [7:0] v8, out8;
  wire [63:0] w = ${nested};
  initial begin
    v8 = 8'd1;
    #1;
    out8 = $unsigned(~(|(v8 + 'h8000_0000)));
    $display("%0d %0d %b %h %h %0d",
      LP, w, out8,
      $unsigned(~(|(v8 + 'h8000_0000))),
      LP_NOT,
      $signed(-(|(v8 + 'h8000_0000))));
    $finish;
  end
endmodule`;
    const t0 = performance.now();
    const comp = runOurs(src, false);
    const interp = runOurs(src, true);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
    expect(comp).toEqual(interp);
    if (hasIcarus()) {
      expect(comp).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it('F179, F190, F194: propagates EXPAND/LOSSLESS monotonically across >> and >>> shifts and sibling branches', () => {
    const src = `module top;
  localparam LA = 3000000000;
  localparam signed LSA = -3000000000;
  localparam N2 = -1500000000;
  localparam LN = 64'h1_2345_6789;
  localparam LN_U = 4886718345;
  localparam signed [15:0] P3 = -16'sd12345;

  reg [31:0] w32;
  reg [39:0] w40;
  reg [63:0] w64;
  reg [7:0] m8, q8;
  reg c1;
  integer i32;

  wire signed [30:0] w11 = c1 ? ((w40 - w64) / 48'sd72432) : ((P3 + 'sd3000000000) >> 1);

  initial begin
    w32 = 32'd10;
    w40 = 40'h37_6dd0_4105;
    w64 = 64'hffff_ff37_6dd0_4106;
    m8 = 8'd2;
    q8 = 8'd10;
    c1 = 1'b1;
    i32 = 5;
    #1;
    $display("F194 %0d %0d %0d %0d",
      $unsigned(w32 - ((LA <<< 19) >> 19)),
      w32 - $unsigned(LA >> 1),
      $unsigned(w32 - ((LSA <<< 19) >> 19)),
      w32 - $unsigned(LSA >> 1));
    $display("F190 %0d %b",
      c1 ? ((m8 - q8) / 8'd3) : (3000000000 >> 1),
      w11);
    c1 = 1'b0;
    #1;
    $display("F190_0 %0d %b",
      c1 ? ((m8 - q8) / 8'd3) : (3000000000 >> 1),
      w11);
    $display("F179 %0d %0d %0d",
      ((N2 <<< 32) >> 32) - i32,
      ((LN_U <<< 32) >> 32) - i32,
      ((LN <<< 32) >> 32) - i32);
    $finish;
  end
endmodule`;
    const comp = runOurs(src, false);
    const interp = runOurs(src, true);
    expect(comp).toEqual(interp);
    if (hasIcarus()) {
      expect(comp).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });
});
