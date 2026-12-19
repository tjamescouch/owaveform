/*
 * Random programs past 32 bits (D22). gen.ts compares VCD traces, which carry
 * the low 32 bits of a signal; here the testbench prints every signal in
 * binary at every step instead, so all bits of both planes are compared.
 *
 * Widths run from 1 to 130 with mixed signedness, so most operand groups
 * straddle 32 or 64 bits. Two documented deviations are steered around, not
 * hidden: divisors are forced nonzero, and function arguments and memory
 * words are kept free of x (function bodies and memories are 2-state).
 * Literals are sized: Icarus evaluates a sum or product holding an UNSIZED
 * decimal one or more bits wider than the standard's context.
 */
import { mulberry32 } from './gen.js';

const WIDTHS = [1, 7, 8, 16, 24, 31, 32, 33, 40, 48, 63, 64, 65, 96, 130];

interface Sig {
  name: string;
  width: number;
  signed: boolean;
}

export function generateWide(seed: number): string {
  const rnd = mulberry32(seed || 1);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(a: readonly T[]): T => a[int(a.length)];
  const bits = (w: number, xs = 0): string =>
    Array.from({ length: w }, () => (rnd() < xs ? 'x' : pick(['0', '1']))).join('');
  const sig = (name: string): Sig => ({ name, width: pick(WIDTHS), signed: rnd() < 0.5 });
  const decl = (kind: string, s: Sig): string =>
    `${kind} ${s.signed ? 'signed ' : ''}[${s.width - 1}:0] ${s.name}`;

  const ins = Array.from({ length: 4 }, (_, i) => sig(`i${i}`));
  const regs = Array.from({ length: 3 }, (_, i) => sig(`r${i}`));
  const mem = { ...sig('m'), width: pick(WIDTHS.filter((w) => w > 32)) };
  const fn = { in: pick(WIDTHS), out: pick(WIDTHS.filter((w) => w > 32)) };

  const literal = (): string => {
    const w = pick(WIDTHS);
    const k = rnd();
    if (k < 0.2) return `${w}'d${int(2 ** Math.min(w, 31))}`;
    return `${w}'${rnd() < 0.5 ? 's' : ''}b${bits(w, rnd() < 0.1 ? 0.2 : 0)}`;
  };
  const select = (s: Sig): string => {
    const k = rnd();
    if (k < 0.3) return `${s.name}[${pick(ins).name}]`; // often out of range: x
    if (k < 0.5) return `${s.name}[i0 ${pick(['+:', '-:'])} ${1 + int(Math.min(40, s.width))}]`;
    const lo = int(s.width);
    return `${s.name}[${lo + int(s.width - lo)}:${lo}]`;
  };

  const expr = (depth: number, avail: Sig[]): string => {
    if (depth <= 0) {
      const k = rnd();
      if (k < 0.2) return literal();
      const s = pick(avail);
      if (k < 0.4 && s.width > 1) return select(s);
      if (k < 0.45) return `m[i3 & 3]`;
      return s.name;
    }
    const e = (): string => expr(depth - 1 - int(2), avail);
    switch (int(11)) {
      case 0:
      case 1:
        return `(${e()} ${pick(['+', '-', '*'])} ${e()})`;
      case 2:
        return `(${e()} ${pick(['&', '|', '^', '~^'])} ${e()})`;
      case 3:
        return `(${pick(['~', '-'])}${e()})`;
      case 4:
        return `(${pick(['!', '&', '|', '^', '~&', '~|', '~^'])}${e()})`;
      case 5:
        return `(${e()} ${pick(['==', '!=', '<', '>', '<=', '>=', '===', '!=='])} ${e()})`;
      case 6:
        return `(${e()} ${pick(['<<', '>>', '>>>'])} ${rnd() < 0.5 ? int(140) : pick(ins).name})`;
      case 7:
        return `(${e()} ? ${e()} : ${e()})`;
      case 8:
        return `{${pick(avail).name}, ${pick(avail).name}${rnd() < 0.3 ? `, {${1 + int(3)}{${pick(avail).name}}}` : ''}}`;
      case 9:
        return `(${e()} ${pick(['/', '%'])} ${rnd() < 0.3 ? '-' : ''}${pick([20, 40, 70])}'sd${1 + int(99999)})`;
      default:
        return `(${e()} ${pick(['&&', '||'])} ${e()})`;
    }
  };

  const out: string[] = ['module tb;', '  integer k;'];
  for (const s of ins) out.push(`  ${decl('reg', s)};`);
  for (const s of regs) out.push(`  ${decl('reg', s)};`);
  out.push(`  ${decl('reg', mem)} [0:3];`);
  out.push(
    `  function [${fn.out - 1}:0] f;`,
    `    input [${fn.in - 1}:0] a;`,
    `    begin f = {a, a} + ${fn.out}'d${int(99999)}; if (a > ${int(200)}) f[${fn.out - 1}:${fn.out - 9}] = a; end`,
    `  endfunction`,
  );
  const avail = [...ins, ...regs];
  const wires: Sig[] = [];
  for (let i = 0; i < 14; i++) {
    const w = sig(`w${i}`);
    out.push(`  ${decl('wire', w)} = ${expr(1 + int(4), avail)};`);
    wires.push(w);
    avail.push(w);
  }
  const fr: Sig = { name: 'fr', width: fn.out, signed: false };
  out.push(`  ${decl('wire', fr)} = f(^i1 === 1'bx ? 0 : i1);`);
  wires.push(fr);

  const all = [...ins, ...regs, ...wires];
  const r0 = regs[0];
  const item = (): string => `${33 + int(40)}'b${bits(1 + int(3))}`;
  const z = `${regs[1].width}'b${'?'.repeat(regs[1].width - 1)}1`;
  out.push(
    '  initial begin',
    ...[0, 1, 2, 3].map((i) => `    m[${i}] = ${mem.width}'b${bits(mem.width)};`),
    `    for (k = 0; k < 10; k = k + 1) begin`,
    `      case (k)`,
    ...Array.from({ length: 10 }, (_, k) => {
      // the first step leaves the inputs at x; later ones carry a few x bits
      const sets = ins.map(
        (s) => `${s.name} = ${s.width}'b${bits(s.width, rnd() < 0.15 ? 0.1 : 0)};`,
      );
      return `        ${k}: begin ${k === 0 ? '' : sets.join(' ')} end`;
    }),
    `      endcase`,
    `      #1;`,
    `      ${r0.name} <= ${expr(2, all)};`,
    `      ${r0.name}[i0 +: ${1 + int(r0.width)}] = ${expr(1, all)};`,
    `      if (${expr(1, all)}) ${regs[1].name} <= ${expr(2, all)}; else ${regs[1].name} = ${regs[2].name};`,
    // {r} and not r: Icarus 12 sign-extends a signed selector against unsigned
    // items (13 does not); wide-arith.test.ts pins that rule by itself
    `      casez ({${regs[1].name}}) ${item()}: ${regs[2].name} = ${expr(1, all)}; ${z}: ${regs[2].name} = ~${regs[2].name}; default: ${regs[2].name} <= ${expr(2, all)}; endcase`,
    `      if (^${regs[2].name} !== 1'bx) m[k & 3] = ${regs[2].name};`,
    `      #1 $display("${all.map((s) => `${s.name}=%b`).join(' ')}", ${all.map((s) => s.name).join(', ')});`,
    `      $display("%0d %h %d m=%h", ${wires[0].name}, ${wires[1].name}, ${wires[2].name}, m[k & 3]);`,
    '    end',
    '    $finish;',
    '  end',
    'endmodule',
  );
  return out.join('\n');
}
