/*
 * Random programs past 32 bits (D22). gen.ts compares VCD traces, which carry
 * the low 32 bits of a signal; here the testbench prints every signal in
 * binary at every step instead, so all bits of both planes are compared.
 *
 * Widths run from 1 to 130 with mixed signedness, so most operand groups
 * straddle 32 or 64 bits. Two documented deviations are steered around, not
 * hidden: divisors are forced nonzero, and function arguments and memory
 * words are kept free of x (function bodies and memories are 2-state).
 * Vectors may start at any index ([12:5], [5:-2]), functions select from their
 * arguments and result, and each statement that reads a net settles first:
 * a continuous assign updates after the process suspends, or before, as the
 * simulator likes (LRM 11.4).
 * Literals are sized: Icarus evaluates a sum or product holding an UNSIZED
 * decimal one or more bits wider than the standard's context.
 */
import { mulberry32 } from './gen.js';

const WIDTHS = [1, 7, 8, 16, 24, 31, 32, 33, 40, 48, 63, 64, 65, 96, 130];

interface Sig {
  name: string;
  width: number;
  signed: boolean;
  /** declared lowest index */
  lo: number;
}

export function generateWide(seed: number): string {
  const rnd = mulberry32(seed || 1);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(a: readonly T[]): T => a[int(a.length)];
  const bits = (w: number, xs = 0): string =>
    Array.from({ length: w }, () => (rnd() < xs ? 'x' : pick(['0', '1']))).join('');
  const lowest = (): number => (rnd() < 0.6 ? 0 : pick([1, 3, 5, 31, 32, -2]));
  const sig = (name: string): Sig => ({
    name,
    width: pick(WIDTHS),
    signed: rnd() < 0.5,
    lo: lowest(),
  });
  const range = (s: { width: number; lo: number }): string => `[${s.lo + s.width - 1}:${s.lo}]`;
  const decl = (kind: string, s: Sig): string =>
    `${kind} ${s.signed ? 'signed ' : ''}${range(s)} ${s.name}`;
  /** a part-select that stays inside the vector */
  const part = (s: { name: string; width: number; lo: number }): string => {
    const at = int(s.width);
    return `${s.name}[${s.lo + at + int(s.width - at)}:${s.lo + at}]`;
  };

  const ins = Array.from({ length: 4 }, (_, i) => sig(`i${i}`));
  const regs = Array.from({ length: 3 }, (_, i) => sig(`r${i}`));
  const mem = { ...sig('m'), width: pick(WIDTHS.filter((w) => w > 32)) };
  const fa: Sig = { name: 'a', width: pick(WIDTHS), signed: false, lo: lowest() };
  const ff: Sig = { name: 'f', width: pick(WIDTHS), signed: false, lo: lowest() };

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
    return part(s);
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
  // function bodies are 2-state, so every select in this one is in range
  const bit = (s: Sig): string =>
    s.lo >= 0 && rnd() < 0.5
      ? `${s.name}[a % ${s.width} + ${s.lo}]`
      : `${s.name}[${s.lo + int(s.width)}]`;
  out.push(
    `  function ${range(ff)} f;`,
    `    input ${range(fa)} a;`,
    `    begin`,
    `      f = {a, a} + ${ff.width}'d${int(2 ** Math.min(ff.width, 16))};`,
    `      ${part(ff)} = ${part(fa)};`,
    `      if (${bit(fa)}) ${bit(ff)} = ${bit(fa)};`,
    `      case (${part(fa)}) ${1 + int(3)}, ${part(ff)}: ${part(ff)} = {${part(fa)}, ${part(ff)}}; default: f = f ^ ${part(fa)}; endcase`,
    `      if (a > ${int(200)}) ${part(ff)} = a;`,
    `    end`,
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
  const fr: Sig = { name: 'fr', width: ff.width, signed: false, lo: 0 };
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
    `      #1 if (${expr(1, all)}) ${regs[1].name} <= ${expr(2, all)}; else ${regs[1].name} = ${regs[2].name};`,
    // {r} and not r: Icarus 12 sign-extends a signed selector against unsigned
    // items (13 does not); wide-arith.test.ts pins that rule by itself
    `      #1 casez ({${regs[1].name}}) ${item()}: ${regs[2].name} = ${expr(1, all)}; ${z}: ${regs[2].name} = ~${regs[2].name}; default: ${regs[2].name} <= ${expr(2, all)}; endcase`,
    `      #1 if (^${regs[2].name} !== 1'bx) m[k & 3] = ${regs[2].name};`,
    `      #1 $display("${all.map((s) => `${s.name}=%b`).join(' ')}", ${all.map((s) => s.name).join(', ')});`,
    `      $display("%0d %h %d m=%h", ${wires[0].name}, ${wires[1].name}, ${wires[2].name}, m[k & 3]);`,
    '    end',
    '    $finish;',
    '  end',
    'endmodule',
  );
  return out.join('\n');
}
