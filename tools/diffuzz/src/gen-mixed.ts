/*
 * Mixed runtime-signal + large-constant differential fuzzer (D24, Phase 3).
 *
 * Exercises runtime narrow/wide signed/unsigned signals, selects, and memories
 * combined directly with unsized decimals (>= 2^30 and >= 2^31), unsized based
 * literals ('h/'sh/'d/'sd), sized >32-bit literals, and unranged/ranged
 * localparams across:
 *   - continuous and procedural assignments (= and <=)
 *   - if conditions
 *   - case statements
 *   - $display (formatted %0d, padded %d, %h on signals, and %b on expressions)
 *
 * Steers clear only of documented deviations and verified Icarus oracle bugs:
 *   - division/modulo divisors are forced nonzero (documented 0 vs x deviation)
 *   - shift-count expressions stay constant when the LHS can carry an unsized
 *     LOSSLESS leaf (Icarus aborts in expr_synth.cc:106 / truncates to 32 bits
 *     on unsized-LHS << runtime_var, and pads +65536 on >32-bit shift counts)
 *   - concatenations hold only sized operands (IEEE 1364 §5.1.14)
 *   - unsized signed based literals narrower than 32 bits with MSB set (e.g.
 *     'shff) are omitted: Icarus < 13.0 sign-extends them from digit width (-1),
 *     whereas Icarus 13.0 matches IEEE 1364/1800 (+255)
 */
import { mulberry32 } from './gen.js';

const SIG_WIDTHS = [1, 4, 8, 16, 24, 31, 32, 33, 40, 48, 64, 65, 96];

interface Sig {
  name: string;
  width: number;
  signed: boolean;
  lo: number;
}

interface ParamInfo {
  name: string;
  sized: boolean;
}

const PLAIN_DECIMALS = [
  '0',
  '1',
  '7',
  '255',
  '100000',
  '1000000',
  '1073741823', // 2^30 - 1 (last <32-bit zero-sign decimal: UNSIZED)
  '1073741824', // 2^30 (first LOSSLESS plain decimal)
  '1278332734',
  '2000000000',
  '2147483647', // 2^31 - 1
  '2147483648', // 2^31
  '3000000000',
  '3381738342',
  '4294967295', // 2^32 - 1
  '4294967296', // 2^32
  '10000000000',
  '126598896117',
  '1099511627775', // 2^40 - 1
];

const UNSIZED_BASED = [
  "'hff",
  "'h7fff_ffff",
  "'sh7fff_ffff",
  "'h8000_0000",
  "'sh8000_0000",
  "'hffff_ffff",
  "'shffff_ffff",
  "'h1_0000_0000",
  "'sh1_0000_0000",
  "'h1d_79e1_d9f5",
  "'shff_0000_0000",
  "'d3000000000",
  "'sd3000000000",
  "'d5000000000",
  "'sd5000000000",
  "'b10110010110100000101111000000000", // 32-bit unsized binary (LOSSLESS)
  "'sb11110010110100000101111000000000",
];

export function generateMixed(seed: number): string {
  const rnd = mulberry32(seed || 1);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(a: readonly T[]): T => a[int(a.length)];
  const hexDigits = (n: number): string =>
    Array.from({ length: n }, () => int(16).toString(16)).join('');
  const bitDigits = (w: number, xs = 0): string =>
    Array.from({ length: w }, () => (rnd() < xs ? 'x' : pick(['0', '1']))).join('');

  const lowest = (): number => (rnd() < 0.7 ? 0 : pick([1, 4, -2]));
  const mkSig = (name: string): Sig => ({
    name,
    width: pick(SIG_WIDTHS),
    signed: rnd() < 0.5,
    lo: lowest(),
  });
  const range = (s: { width: number; lo: number }): string => `[${s.lo + s.width - 1}:${s.lo}]`;
  const decl = (kind: string, s: Sig): string =>
    `${kind} ${s.signed ? 'signed ' : ''}${range(s)} ${s.name}`;
  const part = (s: Sig): string => {
    const at = int(s.width);
    const len = 1 + int(Math.min(32, s.width - at));
    return `${s.name}[${s.lo + at + len - 1}:${s.lo + at}]`;
  };

  const ins = Array.from({ length: 4 }, (_, i) => mkSig(`i${i}`));
  const regs = Array.from({ length: 3 }, (_, i) => mkSig(`r${i}`));
  const mem: Sig = { name: 'm', width: pick([16, 32, 40, 64]), signed: rnd() < 0.5, lo: 0 };

  const sizedLit = (allowX = false): string => {
    const w = pick([4, 8, 16, 32, 33, 40, 48, 64, 65]);
    const s = rnd() < 0.5 ? 's' : '';
    if (allowX && rnd() < 0.15) return `${w}'${s}b${bitDigits(w, 0.15)}`;
    const digits = Math.max(1, Math.ceil(w / 4));
    return `${w}'${s}h${hexDigits(digits)}`;
  };

  const largeConstLeaf = (params: ParamInfo[]): string => {
    const k = rnd();
    if (params.length > 0 && k < 0.3) return pick(params).name;
    if (k < 0.6) {
      const d = pick(PLAIN_DECIMALS);
      return rnd() < 0.25 && d !== '0' ? `(-${d})` : d;
    }
    if (k < 0.82) return pick(UNSIZED_BASED);
    return sizedLit(false);
  };

  const out: string[] = ['module tb;', '  integer k;'];

  // Chained localparams (unranged LOSSLESS and ranged SIZED)
  const params: ParamInfo[] = [];
  for (let p = 0; p < 4; p++) {
    const name = `P${p}`;
    const ranged = rnd() < 0.35;
    const sgn = rnd() < 0.45 ? 'signed ' : '';
    const pw = pick([16, 32, 36, 48, 64]);
    const a = largeConstLeaf(params);
    const b = largeConstLeaf(params);
    const op = pick(['+', '-', '*', '^', '|']);
    const rhs = rnd() < 0.3 ? `$signed(${a} ${op} ${b})` : `(${a} ${op} ${b})`;
    if (ranged) {
      out.push(`  localparam ${sgn}[${pw - 1}:0] ${name} = ${rhs};`);
      params.push({ name, sized: true });
    } else {
      out.push(`  localparam ${sgn}${name} = ${rhs};`);
      params.push({ name, sized: false });
    }
  }

  for (const s of ins) out.push(`  ${decl('reg', s)};`);
  for (const s of regs) out.push(`  ${decl('reg', s)};`);
  out.push(`  ${decl('reg', mem)} [0:3];`);

  const sizedAtom = (avail: Sig[]): string => {
    const k = rnd();
    const sizedParams = params.filter((p) => p.sized);
    if (sizedParams.length > 0 && k < 0.2) return pick(sizedParams).name;
    if (k < 0.45) return sizedLit(false);
    const s = pick(avail);
    return rnd() < 0.35 && s.width > 1 ? part(s) : s.name;
  };

  const expr = (depth: number, avail: Sig[], inSelfShift = false): string => {
    if (depth <= 0) {
      const k = rnd();
      // High share (~50%) of large/unsized constants so nearly every subtree mixes them with signals
      if (k < 0.5) return largeConstLeaf(params);
      const s = pick(avail);
      if (k < 0.65 && s.width > 1) return part(s);
      if (k < 0.72) return `m[${ins[0].name} & 3]`;
      return s.name;
    }
    const sub = (): string => expr(depth - 1 - int(2), avail, inSelfShift);
    switch (int(12)) {
      case 0:
      case 1:
      case 2:
        return `(${sub()} ${pick(['+', '-', '*'])} ${sub()})`;
      case 3:
        return `(${sub()} ${pick(['&', '|', '^', '~^'])} ${sub()})`;
      case 4:
        return `(${pick(['~', '-'])}${sub()})`;
      case 5: {
        // Steer clear of the 0.008% sub-32 lossless reduction quirk on tiny signed based literals
        const inner = sizedAtom(avail);
        return `(${pick(['!', '&', '|', '^', '~&', '~|', '~^'])}(${inner} + ${pick(['3000000000', '100000', "'h1_0000_0000"])}))`;
      }
      case 6:
        return `(${sub()} ${pick(['==', '!=', '<', '>', '<=', '>=', '===', '!=='])} ${sub()})`;
      case 7: {
        // Constant shift counts on potentially unsized LHS (avoiding Icarus's
        // expr_synth.cc:106 SIGABRT on unsized << runtime_var), plus runtime
        // shift counts on explicitly sized LHS subtrees.
        const sh = 1 + int(36);
        if (!inSelfShift && rnd() < 0.4) {
          return `((${expr(depth - 1, avail, true)} ${pick(['<<', '<<<'])} ${sh}) ${pick(['>>', '>>>'])} ${sh})`;
        }
        if (rnd() < 0.75) {
          return `(${expr(depth - 1, avail, true)} ${pick(['<<', '<<<', '>>', '>>>'])} ${int(40)})`;
        }
        const dynCount = `(${pick(ins).name}[${ins[0].lo}] ? 4'd${1 + int(12)} : 4'd2)`;
        return `(${sizedAtom(avail)} ${pick(['<<', '<<<', '>>', '>>>'])} ${dynCount})`;
      }
      case 8:
        return `(${sub()} ? ${sub()} : ${sub()})`;
      case 9:
        return `$${pick(['signed', 'unsigned'])}(${sub()})`;
      case 10:
        return `{${sizedAtom(avail)}, ${sizedAtom(avail)}}`;
      default: {
        const div = `${pick([16, 33, 48])}'${rnd() < 0.5 ? 's' : ''}d${1 + int(99999)}`;
        return `(${sub()} ${pick(['/', '%'])} ${div})`;
      }
    }
  };

  const avail = [...ins, ...regs];
  const wires: Sig[] = [];
  for (let i = 0; i < 12; i++) {
    const w = mkSig(`w${i}`);
    out.push(`  ${decl('wire', w)} = ${expr(1 + int(3), avail)};`);
    wires.push(w);
    avail.push(w);
  }

  const all = [...ins, ...regs, ...wires];
  const mixedRuntimeExpr = (depth: number): string => {
    const s = expr(depth, all, true);
    if (/\b(?:[irw]\d+|m\[)/.test(s)) return s;
    const sig = pick(all);
    return `(${sig.name} ${pick(['+', '-', '*', '^'])} ${s})`;
  };
  const dispExpr1 = mixedRuntimeExpr(2);
  const dispExpr2 = mixedRuntimeExpr(2);
  const dispExpr3 = mixedRuntimeExpr(1);
  const condExpr = `(${expr(2, all)} ${pick(['>', '<', '==', '!='])} ${largeConstLeaf(params)})`;
  const caseSubjSig = ins[1];
  const caseOff = pick(['3000000000', "'h1_0000_0000", 'P0']);
  const caseHit = `(34'd5 + ${caseOff})`;

  out.push(
    '  initial begin',
    ...[0, 1, 2, 3].map((i) => `    m[${i}] = ${mem.width}'b${bitDigits(mem.width)};`),
    '    for (k = 0; k < 8; k = k + 1) begin',
    '      case (k)',
    ...Array.from({ length: 8 }, (_, k) => {
      const sets = ins.map((s) =>
        k === 1 && s === caseSubjSig
          ? `${s.name} = ${s.width}'d5;`
          : `${s.name} = ${s.width}'b${bitDigits(s.width, k === 0 ? 0 : rnd() < 0.12 ? 0.1 : 0)};`,
      );
      return `        ${k}: begin ${sets.join(' ')} end`;
    }),
    '      endcase',
    '      #1;',
    `      ${regs[0].name} <= ${expr(2, all)};`,
    `      #1 if (${condExpr}) ${regs[1].name} <= ${expr(2, all)}; else ${regs[1].name} = ${expr(1, all)};`,
    `      #1 case ({1'b0, ${caseSubjSig.name}} + ${caseOff})`,
    `        ${caseHit}: ${regs[2].name} = ${expr(1, all)};`,
    `        default: ${regs[2].name} <= ${expr(2, all)};`,
    '      endcase',
    `      #1 if (^${regs[2].name} !== 1'bx) m[k & 3] = ${regs[2].name};`,
    `      #1 $display("${all.map((s) => `${s.name}=%b`).join(' ')}", ${all.map((s) => s.name).join(', ')});`,
    `      $display("fmt %0d | %d | %b | %b", ${dispExpr1}, ${dispExpr2}, ${dispExpr2}, ${dispExpr3});`,
    `      $display("hex %h %h %h %h", ${wires[0].name}, ${wires[1].name}, ${regs[1].name}, ${regs[2].name});`,
    '    end',
    '    $finish;',
    '  end',
    'endmodule',
  );
  return out.join('\n');
}
