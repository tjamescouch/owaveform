// Stage 4.5: multiplies on MULT18X18D blocks (D20). The block model and the
// limb decomposition are judged against the RTL product in our kernel and
// in Icarus, over every signedness pair, mixed widths, and products that
// need several blocks; operands include both ends of each range.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  synthesize,
  optimize,
  techmap,
  emitMappedVerilog,
  emitMappedJson,
  MAPPED_PRIMITIVES,
  type MappedNetlist,
  type TechmapOptions,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

const map = (dut: string, opts?: TechmapOptions): MappedNetlist =>
  techmap(optimize(synthesize(elaborate(parse(dut)))), opts);
const mappedSrc = (m: MappedNetlist): string => emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES;

interface Case {
  wa: number;
  sa: boolean;
  wb: number;
  sb: boolean;
  wp: number;
  blocks: number;
}
const s = (signed: boolean): string => (signed ? 'signed ' : '');
const dutOf = (c: Case): string => `module m(
  input ${s(c.sa)}[${c.wa - 1}:0] a, input ${s(c.sb)}[${c.wb - 1}:0] b,
  output ${s(c.sa && c.sb)}[${c.wp - 1}:0] p);
  assign p = a * b;
endmodule`;

/** both ends, zero, one, all-ones, and a fixed pseudo-random spread */
function operands(width: number, salt: number): number[] {
  const mask = width === 32 ? 0xffffffff : 2 ** width - 1;
  const out = [0, 1, mask, 2 ** (width - 1), 2 ** (width - 1) - 1];
  let x = 0x9e3779b9 ^ salt;
  while (out.length < 12) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out.push((x >>> 0) & mask);
  }
  return out.map((v) => v >>> 0);
}

function tbOf(c: Case): string {
  const lines: string[] = [];
  for (const a of operands(c.wa, 1))
    for (const b of operands(c.wb, 2))
      lines.push(
        `a = ${c.wa}'h${a.toString(16)}; b = ${c.wb}'h${b.toString(16)}; #1 $display("%h", p);`,
      );
  return `
module tb;
  reg [${c.wa - 1}:0] a; reg [${c.wb - 1}:0] b; wire [${c.wp - 1}:0] p;
  m u(.a(a), .b(b), .p(p));
  initial begin
    ${lines.join('\n    ')}
    $finish;
  end
endmodule`;
}

const cases: Case[] = [];
for (const [sa, sb] of [
  [false, false],
  [true, true],
  [true, false],
  [false, true],
] as const) {
  cases.push({ wa: 8, sa, wb: 8, sb, wp: 16, blocks: 1 });
  cases.push({ wa: 16, sa, wb: 16, sb, wp: 32, blocks: 1 });
  cases.push({ wa: 18, sa, wb: 14, sb, wp: 32, blocks: 1 });
  cases.push({ wa: 18, sa, wb: 18, sb, wp: 32, blocks: 1 });
}
// the context sign-extends only when both operands are signed, so these
// hold at any signedness: narrower product, then limbs on one side, both
cases.push({ wa: 17, sa: true, wb: 9, sb: true, wp: 12, blocks: 1 });
for (const both of [false, true]) {
  cases.push({ wa: 24, sa: both, wb: 8, sb: both, wp: 32, blocks: 2 });
  cases.push({ wa: 19, sa: both, wb: 12, sb: both, wp: 31, blocks: 2 });
  cases.push({ wa: 32, sa: both, wb: 32, sb: both, wp: 32, blocks: 3 });
  cases.push({ wa: 20, sa: both, wb: 20, sb: both, wp: 32, blocks: 3 });
}

describe('MULT18X18D mapping', () => {
  for (const c of cases) {
    const name = `${s(c.sa)}${c.wa} x ${s(c.sb)}${c.wb} -> ${c.wp}`;
    it(`${name}: ${c.blocks} block(s), every product right`, () => {
      const dut = dutOf(c);
      const tb = tbOf(c);
      const m = map(dut);
      expect(m.muls.length).toBe(c.blocks);
      const ref = simulate(elaborate(parse(dut + tb)), {}).output;
      expect(ref.length).toBe(144);
      const sim = simulate(elaborate(parse(mappedSrc(m) + tb)), {});
      expect(sim.output).toEqual(ref);
      expect(sim.warnings).toEqual([]);
      if (hasIcarus()) {
        expect(runIcarus(dut + tb)).toEqual(ref);
        expect(runIcarus(mappedSrc(m) + tb)).toEqual(ref);
      }
    });
  }

  // The kernel evaluates at 32 bits, so a 36-bit product is out of its
  // reach; the block model is held to the full width in Icarus alone.
  it.runIf(hasIcarus())('the block model is an exact 18x18 multiplier over all 36 bits', () => {
    for (const [sa, sb] of [
      [0, 0],
      [1, 1],
      [1, 0],
      [0, 1],
    ]) {
      const ext = (n: string, sg: number): string => `{{18{${sg ? `${n}[17]` : "1'b0"}}}, ${n}}`;
      const tb = `
module tb;
        reg [17:0] a, b; wire [17:0] pl, ph; integer i, bad;
        wire [35:0] want = ${ext('a', sa)} * ${ext('b', sb)};
        OWF_MULT18 #(.SIGNEDA(${sa}), .SIGNEDB(${sb})) u(.A(a), .B(b), .PL(pl), .PH(ph));
        initial begin
          bad = 0;
          for (i = 0; i < 20000; i = i + 1) begin
            a = (i % 7 == 0) ? 18'h20000 : (i % 11 == 0) ? 18'h3ffff : $random;
            b = (i % 5 == 0) ? 18'h20000 : (i % 13 == 0) ? 18'h1ffff : $random;
            #1 if ({ph, pl} !== want) bad = bad + 1;
          end
          $display("bad=%0d", bad); $finish;
        end
      endmodule`;
      expect(runIcarus(MAPPED_PRIMITIVES + tb), `signed ${sa}${sb}`).toEqual(['bad=0']);
    }
  });

  it('small products and sparse constants stay in LUTs; equal products share', () => {
    const one = (expr: string): number =>
      map(`module m(input signed [15:0] a, input signed [15:0] b, output signed [31:0] p);
        assign p = ${expr}; endmodule`).muls.length;
    expect(one('a[3:0] * b[3:0]')).toBe(0);
    expect(one("a * 16'sd5")).toBe(0);
    expect(one("a * 16'sd21845")).toBe(1); // eight set bits
    expect(one('(a * b) ^ ((a * b) >>> 3)')).toBe(1);
  });

  it('dsp: false keeps the whole product in LUTs, and still agrees', () => {
    const c: Case = { wa: 16, sa: true, wb: 16, sb: true, wp: 32, blocks: 0 };
    const m = map(dutOf(c), { dsp: false });
    expect(m.muls.length).toBe(0);
    const ref = simulate(elaborate(parse(dutOf(c) + tbOf(c))), {}).output;
    expect(simulate(elaborate(parse(mappedSrc(m) + tbOf(c))), {}).output).toEqual(ref);
  });

  // D20's threshold counts the rows of the trimmed operands, so the array in
  // LUTs has to be built from those rows and not from 32 sign copies (F147)
  it('a signed product in LUTs costs the partial products it was counted at', () => {
    const luts = (dut: string): number => {
      const m = map(dut);
      expect(m.muls.length).toBe(0);
      return m.luts.length;
    };
    const times = (w: number, expr: string): string =>
      `module m(input signed [${w - 1}:0] a, output signed [31:0] p); assign p = ${expr}; endmodule`;
    expect(luts(times(16, 'a * (-3)'))).toBeLessThan(64);
    expect(luts(times(22, 'a * (-3)'))).toBeLessThan(80);
    const c = { wa: 16, sa: true, wb: 3, sb: true, wp: 32, blocks: 0 };
    expect(luts(dutOf(c))).toBeLessThan(150);
    expect(luts(dutOf({ ...c, wa: 3, wb: 16 }))).toBeLessThan(150);
  });

  for (const [wa, wb, wp] of [
    [16, 3, 32],
    [3, 16, 32],
    [1, 12, 20],
    [7, 8, 32],
    [7, 8, 9],
    [5, 5, 10],
  ])
    for (const both of [true, false]) {
      const c: Case = { wa, sa: both, wb, sb: both, wp, blocks: 0 };
      it(`${s(both)}${wa} x ${wb} -> ${wp} in LUTs: every product right`, () => {
        const m = map(dutOf(c));
        expect(m.muls.length).toBe(0);
        const ref = simulate(elaborate(parse(dutOf(c) + tbOf(c))), {}).output;
        expect(simulate(elaborate(parse(mappedSrc(m) + tbOf(c))), {}).output).toEqual(ref);
        if (hasIcarus()) {
          expect(runIcarus(dutOf(c) + tbOf(c))).toEqual(ref);
          expect(runIcarus(mappedSrc(m) + tbOf(c))).toEqual(ref);
        }
      });
    }

  it('products by negative and sparse constants agree', () => {
    const ks = [-1, -2, -3, -7, -128, 5, 6, 0];
    const each = ks.map(
      (k) =>
        `module m(input signed [21:0] a, output signed [31:0] p); assign p = a * (${k}); endmodule`,
    );
    for (const d of each) {
      const tb = tbOf({ wa: 22, sa: true, wb: 1, sb: false, wp: 32, blocks: 0 }).replace(
        '.b(b), ',
        '',
      );
      const ref = simulate(elaborate(parse(d + tb)), {}).output;
      const m = map(d);
      expect(m.muls.length).toBe(0);
      expect(simulate(elaborate(parse(mappedSrc(m) + tb)), {}).output).toEqual(ref);
      if (hasIcarus()) expect(runIcarus(d + tb)).toEqual(ref);
    }
  });

  it('the JSON backend carries the same blocks pin for pin', () => {
    const m = map(dutOf({ wa: 24, sa: true, wb: 12, sb: true, wp: 32, blocks: 2 }));
    expect(m.muls.length).toBe(2);
    expect(m.muls.map((u) => u.signedA)).toEqual([false, true]);
    const cells = JSON.parse(emitMappedJson(m)).modules.m.cells;
    const jb = (id: number): number | string => (id < 2 ? String(id) : id);
    m.muls.forEach((u, k) => {
      const c = cells['mul' + k];
      expect(c.type).toBe('MULT18X18D');
      u.a.forEach((id, i) => expect(c.connections[`A${i}`]).toEqual([jb(id)]));
      u.b.forEach((id, i) => expect(c.connections[`B${i}`]).toEqual([jb(id)]));
      u.p.forEach((id, i) => expect(c.connections[`P${i}`]).toEqual([jb(id)]));
      expect(u.p.length).toBe(36);
      expect(c.connections.SIGNEDA).toEqual([u.signedA ? '1' : '0']);
      expect(c.connections.SIGNEDB).toEqual([u.signedB ? '1' : '0']);
      for (const r of ['INPUTA', 'INPUTB', 'PIPELINE', 'OUTPUT'])
        expect(c.parameters[`REG_${r}_CLK`]).toBe('NONE');
    });
  });

  // NEXTPNR_ECP5=yowasp-nextpnr-ecp5 pnpm test -- the place-and-route tool
  // is not a dependency, so this runs only where it is named
  it.runIf(process.env.NEXTPNR_ECP5)(
    'nextpnr-ecp5 places and routes the blocks',
    () => {
      const m = map(`module m(input clk, input signed [15:0] a, input signed [15:0] b,
      output reg signed [31:0] acc);
      always @(posedge clk) acc <= acc + a * b; endmodule`);
      expect(m.muls.length).toBe(1);
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-pnr-'));
      try {
        writeFileSync(join(dir, 'm.json'), emitMappedJson(m));
        const args =
          '--25k --package CABGA256 --lpf-allow-unconstrained --json m.json --textcfg m.cfg';
        execFileSync(process.env.NEXTPNR_ECP5!, args.split(' '), { cwd: dir, stdio: 'pipe' });
        expect(readFileSync(join(dir, 'm.cfg'), 'utf8')).toMatch(/MULT18_\d+\.MODE MULT18X18D/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
