// Review fixes F275 & F279:
// - F275: `hasZLiteral(expr, true)` only checks z-transparent value paths, so
//   wildcard equality patterns (`a ==? 4'b1??1`) and `===` checks on wide (>32b)
//   continuous assigns are not rejected as tristate drivers, while real wide
//   tristate drivers still reject cleanly.
// - F279: `$clog2` of an unknown value produces a 32-bit signed all-x result
//   extended into the outer context via `extB` (zero-extended in unsigned >32b
//   contexts, x-extended in signed >32b contexts).
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string }[] = [
  {
    name: 'F275: wildcard equality patterns with ?/z in wide (>32-bit) continuous assigns simulate cleanly',
    src: `module top;
  logic [3:0] a;
  logic [39:0] p = 40'h12_3456_789a;
  logic [39:0] q = 40'hab_cdef_0123;
  wire [39:0] y1;
  wire [39:0] y2;
  assign y1 = (a ==? 4'b1??1) ? p : q;
  assign y2 = (a !=? 4'bz0z1) ? p : q;

  initial begin
    a = 4'b1001;
    #1 $display("a=1001: y1=%h y2=%h", y1, y2);
    a = 4'b1101;
    #1 $display("a=1101: y1=%h y2=%h", y1, y2);
    a = 4'b0101;
    #1 $display("a=0101: y1=%h y2=%h", y1, y2);
    a = 4'b1000;
    #1 $display("a=1000: y1=%h y2=%h", y1, y2);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F279: $clog2 of an unknown value zero-extends above bit 31 in unsigned wide contexts and x-extends in signed wide contexts',
    src: `module top;
  logic [7:0] u;
  logic [47:0] uw;
  logic [39:0] z = 40'd0, y_u, y_uw;
  logic signed [39:0] zs = 40'sd0, y_s;
  logic [15:0] y_n;

  initial begin
    y_u = z | $clog2(u);
    y_uw = z | $clog2(uw);
    y_s = zs + $clog2(u);
    y_n = 16'd0 | $clog2(u);
    $display("u_unsigned=%b", y_u);
    $display("uw_unsigned=%b", y_uw);
    $display("u_signed=%b", y_s);
    $display("u_narrow=%b", y_n);
    $finish;
  end
endmodule`,
  },
];

describe('review fixes F275 & F279', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const compiled = runOurs(c.src, false);
      const interpreted = runOurs(c.src, true);
      expect(interpreted).toEqual(compiled);
      if (hasIcarus()) {
        const oracle = runIcarus(c.src, '-g2012');
        expect(compiled).toEqual(oracle);
      }
    });
  }

  it('F275: genuine wide tristate drivers resolve cleanly across >32-bit buses', () => {
    const src = `module top;
  logic en;
  logic [39:0] d;
  wire [39:0] y;
  assign y = en ? d : 40'bz;
  initial begin
    en = 0; d = 40'hAB_CDEF_1234;
    #1 en = 1;
    #1 $display("y=%h", y);
    $finish;
  end
endmodule`;
    expect(runOurs(src, false)).toEqual(['y=abcdef1234']);
    expect(runOurs(src, true)).toEqual(['y=abcdef1234']);
    if (hasIcarus()) {
      expect(runIcarus(src, '-g2012')).toEqual(['y=abcdef1234']);
    }
  });
});
