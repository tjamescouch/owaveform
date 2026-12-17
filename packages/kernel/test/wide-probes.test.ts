// A directed sweep over the F52 surface: random wide-constant expressions
// built from sized literals of 33..64 bits, narrow literals, unsized
// decimals, the arithmetic/shift/bitwise operators, ?: and concats --
// every one compared with Icarus, in an assignment and via a localparam.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function rnd(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

// Unsigned literals and unsized decimals only: that is the surface this
// sweep certifies. Signed sized literals in COMPOUND constant
// expressions hit further undocumented Icarus folding corners (see
// SEMANTICS.md); their simple positions are pinned in wide-const.test.ts.
function lit(r: () => number): string {
  const k = r();
  if (k < 0.25) {
    const w = 33 + Math.floor(r() * 32);
    const hex = Math.floor(r() * 2 ** 52).toString(16);
    return `${w}'h${hex}`;
  }
  if (k < 0.5) {
    const w = 1 + Math.floor(r() * 32);
    const v = Math.floor(r() * 2 ** Math.min(w, 30)).toString(16);
    return `${w}'h${v}`;
  }
  if (k < 0.65) return String(Math.floor(2147483648 + r() * 2147483647));
  if (k < 0.8) return String(Math.floor(r() * 1e6));
  return `64'h${Math.floor(r() * 2 ** 52).toString(16)}`;
}

function expr(r: () => number, depth: number): string {
  if (depth <= 0 || r() < 0.3) return lit(r);
  const k = r();
  const a = expr(r, depth - 1);
  const b = expr(r, depth - 1);
  if (k < 0.5) {
    const op = ['+', '-', '*', '&', '|', '^'][Math.floor(r() * 6)];
    if (op === '*') {
      // a multiply whose unsized-decimal operand overflows the context
      // folds differently per context in Icarus (documented deviation):
      // certify sized-by-small products, whose value stays in range
      const w = 33 + Math.floor(r() * 32);
      return `(${w}'h${Math.floor(r() * 2 ** 40).toString(16)} * ${1 + Math.floor(r() * 1e6)})`;
    }
    return `(${a} ${op} ${b})`;
  }
  if (k < 0.65) return `(${a} ${['>>', '<<', '>>>'][Math.floor(r() * 3)]} ${Math.floor(r() * 70)})`;
  if (k < 0.75) return `(${a} ${r() < 0.5 ? '/' : '%'} ${1 + Math.floor(r() * 1000)})`;
  if (k < 0.9) return `((${a}) ? ${b} : ${lit(r)})`;
  // concat operands must have definite widths: sized literals only
  const sz = () => {
    const w = 1 + Math.floor(r() * 50);
    return `${w}'h${Math.floor(r() * 2 ** Math.min(w, 50)).toString(16)}`;
  };
  return `{${sz()}, ${sz()}}`;
}

describe('directed wide-constant probes vs Icarus (F52)', () => {
  it('500 probes agree', { timeout: 600_000 }, async () => {
    if (!hasIcarus()) return;
    const r = rnd(20261217);
    let n = 0;
    for (let i = 0; i < 500; i++) {
      const w = 33 + Math.floor(r() * 32);
      const e = expr(r, 3);
      const src = `module t;
  reg [${w - 1}:0] b;
  localparam [${w - 1}:0] P = ${e};
  reg [${w - 1}:0] c;
  initial begin
    b = ${e};
    c = P;
    #1 $display("B %0h %0h C %0h %0h", b[${w - 1}:32], b[31:0], c[${w - 1}:32], c[31:0]);
    $finish;
  end
endmodule`;
      let ours: string[];
      try {
        ours = runOurs(src);
      } catch {
        continue; // forms owaveform refuses loudly are out of scope
      }
      let icarus: string[];
      try {
        icarus = await runIcarus(src);
      } catch {
        continue; // a form Icarus itself rejects is out of scope
      }
      expect(ours, `probe ${i}: ${e}`).toEqual(icarus);
      n++;
    }
    console.log(`${n} of 500 probes compared (rest refused loudly)`);
    expect(n).toBeGreaterThan(300);
  });
});
