// Review fix F276:
// - Function-like macro calls whose argument lists span multiple lines (including
//   nested multi-line calls, line-leading statement macro calls, macro names
//   followed by `(` on the next line, and line/block comments inside arguments)
//   expand cleanly while preserving source line counts.
// - Comments between or around formal macro arguments (including default values)
//   in `define headers parse cleanly, matching Icarus Verilog 13.0 (`-g2012`).
import { describe, expect, it } from 'vitest';
import { preprocess } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const SRC = [
  '`define F(a /* c1 */, /* c2 */ b) ((a) + (b))',
  '`define DFLT(a, b = 10 /* dflt */) ((a) + (b))',
  '`define STMT(lhs, rhs) lhs = (rhs)',
  '`define OUTER(x, y) ((x) * 10 + (y))',
  'module top;',
  '  int r1, r2, r3, r4, r5, r6;',
  '  initial begin',
  '    r1 = `F(4,',
  '      9);',
  '    r2 = `F(',
  '      10, // line comment in call with ) and ,',
  '      /* block',
  '         comment */ 20',
  '    );',
  '    `STMT(',
  '      r3,',
  '      `DFLT(7)',
  '    );',
  '    r4 = `OUTER(',
  '      `F(1,',
  '         2), // nested multiline',
  '      5',
  '    );',
  '    r5 = `F',
  '      (6, 8);',
  '    r6 = `F(1,',
  '      2) + `F(3,',
  '      4);',
  '    $display("r1=%0d r2=%0d r3=%0d r4=%0d r5=%0d r6=%0d", r1, r2, r3, r4, r5, r6);',
  '    $finish;',
  '  end',
  'endmodule',
].join('\n');

describe('review fix F276: multi-line function-like macros and commented formal params', () => {
  it('matches Icarus 13.0 (-g2012) in both compiled and interpreted modes and preserves line counts', () => {
    const pp = preprocess(SRC, { file: 'f276.sv' });
    expect(pp.warnings).toEqual([]);
    expect(pp.source.split('\n').length).toBe(SRC.split('\n').length);

    const compiled = runOurs(pp.source, false);
    const interpreted = runOurs(pp.source, true);
    expect(interpreted).toEqual(compiled);
    expect(compiled).toEqual(['r1=13 r2=30 r3=17 r4=35 r5=14 r6=10']);

    if (hasIcarus()) {
      const oracle = runIcarus(SRC, '-g2012');
      expect(compiled).toEqual(oracle);
    }
  });
});
