// Phase 1 unit and differential tests for the single Constant type and
// evaluator (`packages/kernel/src/constant.ts`), covering:
// - the 8 foundational width/mode assertions,
// - all 7 "wrong today" cases from the remediation plan,
// - all 26 constant width/sign review findings (F9, F13, F14, F15, F18, F20,
//   F21, F22, F35, F37, F38, F42, F47, F49, F52, F66, F75, F113, F120, F124,
//   F125, F126, F127, F132, F157, F159),
// - explicit division/modulo-by-zero, x/z/fill literals, parameter selects,
//   and loud refusal on unknown nodes/operators (never silent null fallback).
import { describe, expect, it } from 'vitest';
import { parse, type Expr, type ParamDecl } from '@owaveform/grammar';
import {
  constBitString,
  constDecimalString,
  constSignedValue,
  evalConstant,
  EXPAND,
  LOSSLESS,
  SIZED,
  sizeConst,
  storeParam,
  substConstExpr,
  UNSIZED,
  UPSIZE,
  type Constant,
  type ParamEntry,
} from '../src/constant.js';
import { hasIcarus, runIcarus } from './icarus.js';

function parseExpr(exprSrc: string): Expr {
  const mod = parse(`module m; localparam P = ${exprSrc}; endmodule`).modules[0];
  return (mod.items[0] as ParamDecl).params[0].value;
}

interface DeclSpec {
  name: string;
  expr: string;
  width?: number | null;
  lo?: number;
  lsb?: number | null;
  signed?: boolean;
}

function evalChain(decls: DeclSpec[]): Map<string, ParamEntry> {
  const env = new Map<string, ParamEntry>();
  for (const d of decls) {
    const ast = parseExpr(d.expr);
    const c = storeParam(ast, env, {
      rangeWidth: d.width ?? null,
      declSigned: d.signed ?? false,
    });
    const lsb = d.lsb !== undefined ? d.lsb : (d.lo ?? 0);
    env.set(d.name, { c, lsb });
  }
  return env;
}

function evalChainToStrings(decls: DeclSpec[]): string[] {
  const env = evalChain(decls);
  return decls.map((d) => {
    const c = env.get(d.name)!.c;
    return `${d.name}=${constBitString(c)}/${constDecimalString(c)}`;
  });
}

function renderIcarusChain(decls: DeclSpec[]): string {
  const lines = ['module tb;'];
  for (const d of decls) {
    const sgn = d.signed ? 'signed ' : '';
    let rng = '';
    if (d.width != null) {
      if (d.lsb === null) {
        rng = `[0:${d.width - 1}] `;
      } else {
        const lo = d.lo ?? 0;
        rng = `[${lo + d.width - 1}:${lo}] `;
      }
    }
    lines.push(`  localparam ${sgn}${rng}${d.name} = ${d.expr};`);
  }
  lines.push('  initial begin');
  for (const d of decls) {
    lines.push(`    $display("${d.name}=%b/%0d", ${d.name}, ${d.name});`);
  }
  lines.push('    $finish;', '  end', 'endmodule');
  return lines.join('\n');
}

describe('Phase 1 constant mode and width assertions', () => {
  const WIDTH_CASES: {
    label: string;
    decls: DeclSpec[];
    target: string;
    want: { width: number; signed: boolean; sized: boolean; dec: string };
  }[] = [
    {
      label: '1. small plain decimal stays 32-bit signed and sized (< 2^30)',
      decls: [{ name: 'P', expr: '5' }],
      target: 'P',
      want: { width: 32, signed: true, sized: true, dec: '5' },
    },
    {
      label: '2. 2^30 enters LOSSLESS: 32-bit signed, unsized (expands downstream)',
      decls: [{ name: 'P', expr: '1073741824' }],
      target: 'P',
      want: { width: 32, signed: true, sized: false, dec: '1073741824' },
    },
    {
      label: '3. decimal in [2^31, 2^32) keeps zero sign bit at 33 bits, unsized',
      decls: [{ name: 'P', expr: '3000000000' }],
      target: 'P',
      want: { width: 33, signed: true, sized: false, dec: '3000000000' },
    },
    {
      label: '4. sized >32-bit hex literal keeps exact declared width and unsignedness',
      decls: [{ name: 'P', expr: "40'h1d79e1d9f5" }],
      target: 'P',
      want: { width: 40, signed: false, sized: true, dec: '126598896117' },
    },
    {
      label: '5. left shift of unsized literal in EXPAND grows by shift count (32 + 35 = 67)',
      decls: [{ name: 'P', expr: '1 << 35' }],
      target: 'P',
      want: { width: 67, signed: true, sized: true, dec: '34359738368' },
    },
    {
      label: '6. product of sized 32-bit parameters in EXPAND sums widths (32 + 32 = 64)',
      decls: [
        { name: 'A', expr: '100000' },
        { name: 'P', expr: 'A * A' },
      ],
      target: 'P',
      want: { width: 64, signed: true, sized: true, dec: '10000000000' },
    },
    {
      label: '7. unranged sum of 8-bit parameters keeps carry bit (9 bits) while ranged cuts to 8',
      decls: [
        { name: 'A', expr: '200', width: 8 },
        { name: 'B', expr: '100', width: 8 },
        { name: 'C', expr: 'A + B' },
      ],
      target: 'C',
      want: { width: 9, signed: false, sized: true, dec: '300' },
    },
    {
      label: '8. LOSSLESS intermediate trims back to minimal >=32 bits on storage',
      decls: [
        { name: 'F', expr: '3000000000' },
        { name: 'H', expr: 'F / 2' },
      ],
      target: 'H',
      want: { width: 32, signed: true, sized: false, dec: '1500000000' },
    },
  ];

  for (const tc of WIDTH_CASES) {
    it(tc.label, () => {
      const env = evalChain(tc.decls);
      const c = env.get(tc.target)!.c;
      expect({
        width: c.width,
        signed: c.signed,
        sized: c.sized,
        dec: constDecimalString(c),
      }).toEqual(tc.want);
      if (hasIcarus()) {
        expect(evalChainToStrings(tc.decls)).toEqual(runIcarus(renderIcarusChain(tc.decls)));
      }
    });
  }

  it('exposes monotonic mode ordering SIZED < UNSIZED < EXPAND < LOSSLESS < UPSIZE', () => {
    expect(SIZED).toBeLessThan(UNSIZED);
    expect(UNSIZED).toBeLessThan(EXPAND);
    expect(EXPAND).toBeLessThan(LOSSLESS);
    expect(LOSSLESS).toBeLessThan(UPSIZE);
    expect(sizeConst(parseExpr("8'd5"), SIZED).mode).toBe(SIZED);
    expect(sizeConst(parseExpr('5'), SIZED).mode).toBe(UNSIZED);
    expect(sizeConst(parseExpr('5 + 5'), EXPAND).mode).toBe(EXPAND);
    expect(sizeConst(parseExpr('3000000000'), SIZED).mode).toBe(LOSSLESS);
    expect(sizeConst(parseExpr("3000000000 + 8'd1"), SIZED).mode).toBe(UPSIZE);
  });
});

describe('Phase 1 remediation plan — all 7 "wrong today" cases', () => {
  it("row 1: localparam P = 40'h1d79e1d9f5 -> 126598896117", () => {
    const decls: DeclSpec[] = [{ name: 'P', expr: "40'h1d79e1d9f5" }];
    const c = evalChain(decls).get('P')!.c;
    expect(constDecimalString(c)).toBe('126598896117');
    if (hasIcarus()) expect(evalChainToStrings(decls)).toEqual(runIcarus(renderIcarusChain(decls)));
  });

  it('row 2: localparam P = 1<<35 -> 34359738368', () => {
    const decls: DeclSpec[] = [{ name: 'P', expr: '1<<35' }];
    const c = evalChain(decls).get('P')!.c;
    expect(constDecimalString(c)).toBe('34359738368');
    if (hasIcarus()) expect(evalChainToStrings(decls)).toEqual(runIcarus(renderIcarusChain(decls)));
  });

  it('row 3: MHZ = 1000000; HZ = 5000*MHZ; HZ/1000 -> 5000000', () => {
    const decls: DeclSpec[] = [
      { name: 'MHZ', expr: '1000000' },
      { name: 'HZ', expr: '5000*MHZ' },
      { name: 'KHZ', expr: 'HZ/1000' },
    ];
    const c = evalChain(decls).get('KHZ')!.c;
    expect(constDecimalString(c)).toBe('5000000');
    if (hasIcarus()) expect(evalChainToStrings(decls)).toEqual(runIcarus(renderIcarusChain(decls)));
  });

  it('row 4: A = 100000; P = A*A -> 10000000000', () => {
    const decls: DeclSpec[] = [
      { name: 'A', expr: '100000' },
      { name: 'P', expr: 'A*A' },
    ];
    const c = evalChain(decls).get('P')!.c;
    expect(constDecimalString(c)).toBe('10000000000');
    if (hasIcarus()) expect(evalChainToStrings(decls)).toEqual(runIcarus(renderIcarusChain(decls)));
  });

  it("row 5: P = 40'h100000000 is non-zero as a generate condition", () => {
    const env = evalChain([{ name: 'P', expr: "40'h100000000" }]);
    const cond = evalConstant(parseExpr('P'), env, SIZED);
    expect(cond.bits !== 0n).toBe(true);
    expect(cond.bits).toBe(0x100000000n);
  });

  it('row 6 (F157): F = 3000000000; H = F/2; H*2 -> 3000000000', () => {
    const decls: DeclSpec[] = [
      { name: 'F', expr: '3000000000' },
      { name: 'H', expr: 'F/2' },
      { name: 'T', expr: 'H*2' },
    ];
    const c = evalChain(decls).get('T')!.c;
    expect(constDecimalString(c)).toBe('3000000000');
    if (hasIcarus()) expect(evalChainToStrings(decls)).toEqual(runIcarus(renderIcarusChain(decls)));
  });

  it("row 7 (F159): localparam signed [39:0] T = $signed(40'hff00000000) -> -4294967296", () => {
    const decls: DeclSpec[] = [
      { name: 'T', expr: "$signed(40'hff00000000)", width: 40, signed: true },
    ];
    const c = evalChain(decls).get('T')!.c;
    expect(constDecimalString(c)).toBe('-4294967296');
    if (hasIcarus()) expect(evalChainToStrings(decls)).toEqual(runIcarus(renderIcarusChain(decls)));
  });
});

describe('Phase 1 reproductions for all 26 constant width/sign findings', () => {
  const FINDING_CHAINS: {
    id: string;
    desc: string;
    decls: DeclSpec[];
    checks: Record<string, string>;
  }[] = [
    {
      id: 'F9',
      desc: 'plain decimal parameter is signed in division and comparison',
      decls: [
        { name: 'A', expr: '-7' },
        { name: 'B', expr: 'A / 2' },
        { name: 'LT', expr: '-1 < 4' },
      ],
      checks: { B: '-3', LT: '1' },
    },
    {
      id: 'F13',
      desc: 'ranged parameter without `signed` is unsigned',
      decls: [
        { name: 'N', expr: '4', width: 8 },
        { name: 'SEED', expr: '-1', width: 32 },
        { name: 'LT', expr: "-8'sd1 < N" },
        { name: 'MOD', expr: 'SEED % 10' },
      ],
      checks: { LT: '0', MOD: '5' },
    },
    {
      id: 'F15',
      desc: 'signed parameter arithmetic in range bounds and negative comparison',
      decls: [
        { name: 'A', expr: '-1' },
        { name: 'B', expr: '-6' },
        { name: 'NEG', expr: 'A < 0' },
        { name: 'HI', expr: 'B / -2' },
      ],
      checks: { NEG: '1', HI: '3' },
    },
    {
      id: 'F20',
      desc: 'narrow negated signed literal keeps sign in unranged and wraps in ranged',
      decls: [
        { name: 'N', expr: "-8'sd1" },
        { name: 'R', expr: "-4'sd3", width: 8 },
        { name: 'NEG', expr: 'N < 0' },
      ],
      checks: { N: '-1', R: '253', NEG: '1' },
    },
    {
      id: 'F21',
      desc: 'ranged parameter width is respected by concatenation and reduction &',
      decls: [
        { name: 'N', expr: '5', width: 8 },
        { name: 'F', expr: '15', width: 4 },
        { name: 'M', expr: '{N, N}', width: 16 },
        { name: 'ALL', expr: '&F' },
      ],
      checks: { M: '1285', ALL: '1' },
    },
    {
      id: 'F22',
      desc: 'ascending parameter range [0:7] is a valid 8-bit unsigned width',
      decls: [{ name: 'N', expr: '300', width: 8, lsb: null }],
      checks: { N: '44' },
    },
    {
      id: 'F35',
      desc: 'sized constants under ~, unary -, and << keep their declared width',
      decls: [
        { name: 'MASK', expr: "~8'h0F" },
        { name: 'K', expr: "-8'd1" },
        { name: 'W', expr: "4'd15 << 1" },
      ],
      checks: { MASK: '240', K: '255', W: '14' },
    },
    {
      id: 'F37',
      desc: 'ranged target widens ~, unary -, and << to the target range width',
      decls: [
        { name: 'A', expr: '200', width: 8 },
        { name: 'M', expr: 'A << 3', width: 12 },
        { name: 'INV', expr: '~A', width: 16 },
        { name: 'K', expr: "-8'd1", width: 12 },
      ],
      checks: { M: '1600', INV: '65335', K: '4095' },
    },
    {
      id: 'F38',
      desc: 'unranged sum keeps carry below ?:, bitwise |, and /',
      decls: [
        { name: 'A', expr: '200', width: 8 },
        { name: 'B', expr: '100', width: 8 },
        { name: 'C', expr: 'A ? A + B : B' },
        { name: 'D', expr: '(A + B) | A' },
        { name: 'E', expr: "(4'd15 + 4'd1) / 4'd2" },
        { name: 'F', expr: '(A + B) >> 1' },
      ],
      checks: { C: '300', D: '492', E: '8', F: '22' },
    },
    {
      id: 'F42',
      desc: 'ranged parameter evaluates at SIZED (no EXPAND carry) before /',
      decls: [
        { name: 'A', expr: '200', width: 8 },
        { name: 'B', expr: '100', width: 8 },
        { name: 'P', expr: "(A + B) / 8'd2", width: 8 },
        { name: 'Q', expr: "(4'd15 + 4'd1) / 4'd2", width: 4 },
      ],
      checks: { P: '22', Q: '0' },
    },
    {
      id: 'F47',
      desc: '64-bit literals, concatenations, /, %, and ^~ keep every word',
      decls: [
        { name: 'P', expr: "64'h0000000100000002", width: 64 },
        { name: 'DIV', expr: "64'h123456789abcdef0 / 64'h10", width: 64 },
        { name: 'MOD', expr: "64'h100000007 % 64'h100000000", width: 64 },
        { name: 'BIG', expr: '5000000000', width: 64 },
      ],
      checks: {
        P: '4294967298',
        DIV: '81985529216486895',
        MOD: '7',
        BIG: '5000000000',
      },
    },
    {
      id: 'F49',
      desc: 'narrow signed literal sign-extends into wide target; mixed signed/unsigned zero-extends',
      decls: [
        { name: 'SEXT', expr: "8'shff", width: 64 },
        { name: 'ZEXT', expr: "32'shffffffff + 64'h0", width: 64 },
        { name: 'WRAP_SHR', expr: "(64'hffffffffffffffff + 64'd1) >> 1", width: 64 },
      ],
      checks: {
        SEXT: '18446744073709551615',
        ZEXT: '4294967295',
        WRAP_SHR: '0',
      },
    },
    {
      id: 'F52',
      desc: '33..63-bit sized literals and self-determined ternary/shift subtrees',
      decls: [
        { name: 'CAT', expr: "{24'h5, 40'h0}", width: 64 },
        { name: 'REP', expr: "{2{33'h1}}", width: 64 },
        { name: 'COND', expr: "(4'd15 + 4'd1) ? 64'd1 : 64'd2", width: 64 },
        { name: 'SH', expr: "64'd1 << (4'd15 + 4'd1)", width: 64 },
      ],
      checks: {
        CAT: '5497558138880',
        REP: '8589934593',
        COND: '2',
        SH: '1',
      },
    },
    {
      id: 'F66',
      desc: 'unsized decimal >= 2^63 parses via BigInt with zero rounding and stays positive',
      decls: [
        { name: 'B', expr: '9223372036854775808', width: 96 },
        { name: 'C', expr: '9223372036854775808 / 2', width: 64 },
        { name: 'EXACT', expr: '9223372036854775809', width: 96 },
      ],
      checks: {
        B: '9223372036854775808',
        C: '4611686018427387904',
        EXACT: '9223372036854775809',
      },
    },
    {
      id: 'F75',
      desc: 'unsized decimal >= 2^31 is signed with a zero sign bit',
      decls: [
        { name: 'MIN', expr: '-2147483648' },
        { name: 'CMP', expr: "32'sd5 > -2147483648" },
        { name: 'REM', expr: '-5 % 3000000000' },
        { name: 'ASHR', expr: 'MIN >>> 4' },
      ],
      checks: {
        MIN: '-2147483648',
        CMP: '1',
        REM: '-5',
        ASHR: '-134217728',
      },
    },
    {
      id: 'F113',
      desc: 'expressions with 2^31+ decimals evaluate and compare at full width',
      decls: [
        { name: 'P', expr: '3000000000' },
        { name: 'GT', expr: 'P > 0' },
        { name: 'NE', expr: "32'shb2d05e00 == 3000000000" },
      ],
      checks: { P: '3000000000', GT: '1', NE: '0' },
    },
    {
      id: 'F120',
      desc: 'fixed-width enum-style base type preserves width, sign, and wraparound',
      decls: [
        { name: 'E0', expr: '-1', width: 4, signed: true },
        { name: 'E1', expr: 'E0 + 1', width: 4, signed: true },
        { name: 'B0', expr: '3', width: 1, signed: false },
      ],
      checks: { E0: '-1', E1: '0', B0: '1' },
    },
    {
      id: 'F124',
      desc: 'division by a 2^31+ decimal evaluates on BigInt',
      decls: [{ name: 'Q', expr: "32'd4000000000 / 3000000000", width: 32 }],
      checks: { Q: '1' },
    },
    {
      id: 'F125',
      desc: 'localparams derived from a 2^31+ parameter retain full width and precision',
      decls: [
        { name: 'FREQ', expr: '3000000000' },
        { name: 'BAUD', expr: '1000000' },
        { name: 'DIV', expr: 'FREQ / BAUD' },
        { name: 'H', expr: 'FREQ + 5' },
      ],
      checks: { DIV: '3000', H: '3000000005' },
    },
    {
      id: 'F126',
      desc: 'numValueBits / sizeConst expose >31-bit unsized decimals cleanly for synth refusal',
      decls: [{ name: 'BIG', expr: '3000000000' }],
      checks: { BIG: '3000000000' },
    },
    {
      id: 'F127',
      desc: '&&, !, reductions, ===, and negation on 2^31+ decimals match full width',
      decls: [
        { name: 'AND1', expr: '&4294967295' },
        { name: 'OR1', expr: '|4294967296' },
        { name: 'XOR1', expr: '^4294967296' },
        { name: 'LAND', expr: '4294967296 && 1' },
        { name: 'CEQ', expr: "32'shb2d05e00 === 3000000000" },
      ],
      checks: { AND1: '0', OR1: '1', XOR1: '1', LAND: '1', CEQ: '0' },
    },
    {
      id: 'F132',
      desc: 'negative values derived from a 2^31+ parameter stay signed and sign-extend',
      decls: [
        { name: 'FREQ', expr: '3000000000' },
        { name: 'OFF', expr: '1000000000 - FREQ' },
        { name: 'Y', expr: 'FREQ - FREQ - 1' },
        { name: 'LO', expr: '-(FREQ / 1000000)' },
        { name: 'N', expr: '-FREQ' },
        { name: 'S', expr: '-FREQ', width: 40, signed: true },
        { name: 'SD', expr: 'S + 1' },
      ],
      checks: {
        OFF: '-2000000000',
        Y: '-1',
        LO: '-3000',
        N: '-3000000000',
        S: '-3000000000',
        SD: '-2999999999',
      },
    },
    {
      id: 'F157',
      desc: '1.5e9 (> 2^30) derived from 3e9 / 2 stays unsized so H * 2 recovers 3e9',
      decls: [
        { name: 'F', expr: '3000000000' },
        { name: 'H', expr: 'F / 2' },
        { name: 'P', expr: 'H * 2' },
      ],
      checks: { H: '1500000000', P: '3000000000' },
    },
    {
      id: 'F159',
      desc: '$signed and $unsigned evaluate on >32-bit constants without null fallback',
      decls: [
        { name: 'T', expr: "$signed(40'hff00000000)", width: 40, signed: true },
        { name: 'U', expr: "$unsigned(-40'sd4294967296)" },
      ],
      checks: { T: '-4294967296', U: '1095216660480' },
    },
  ];

  for (const fc of FINDING_CHAINS) {
    it(`${fc.id}: ${fc.desc}`, () => {
      const env = evalChain(fc.decls);
      for (const [k, want] of Object.entries(fc.checks)) {
        expect(constDecimalString(env.get(k)!.c)).toBe(want);
      }
      if (hasIcarus()) {
        expect(evalChainToStrings(fc.decls)).toEqual(runIcarus(renderIcarusChain(fc.decls)));
      }
    });
  }

  it('F14 & F18 & F37 (overrides): substConstExpr in parent + storeParam in child matches child declaration context', () => {
    const parentEnv = evalChain([
      { name: 'A', expr: '200', width: 8 },
      { name: 'B', expr: '100', width: 8 },
      { name: 'N4', expr: '4', width: 4 },
      { name: 'N5', expr: '5', width: 4 },
    ]);

    // F14: unsigned override onto unranged signed default becomes unsigned; signed override becomes signed
    const ovUnsigned = storeParam(substConstExpr(parseExpr("8'd4"), parentEnv));
    const ovSigned = storeParam(substConstExpr(parseExpr('4'), parentEnv));
    expect(ovUnsigned.signed).toBe(false);
    expect(ovSigned.signed).toBe(true);

    // F18: `.N(A + B)` and `.W(N4 * N5)` on unranged child parameter get EXPAND width (300 and 20)
    const ovSum = storeParam(substConstExpr(parseExpr('A + B'), parentEnv));
    const ovProd = storeParam(substConstExpr(parseExpr('N4 * N5'), parentEnv));
    expect(constDecimalString(ovSum)).toBe('300');
    expect(constDecimalString(ovProd)).toBe('20');

    // F37 & F42: `.M(A << 3)`, `.INV(~A)`, `.P((A + B) / 8'd2)` on RANGED child parameter use child's range!
    const ovShift = storeParam(substConstExpr(parseExpr('A << 3'), parentEnv), new Map(), {
      rangeWidth: 12,
    });
    const ovInv = storeParam(substConstExpr(parseExpr('~A'), parentEnv), new Map(), {
      rangeWidth: 16,
    });
    const ovRangedDiv = storeParam(
      substConstExpr(parseExpr("(A + B) / 8'd2"), parentEnv),
      new Map(),
      { rangeWidth: 8 },
    );
    expect(constDecimalString(ovShift)).toBe('1600');
    expect(constDecimalString(ovInv)).toBe('65335');
    expect(constDecimalString(ovRangedDiv)).toBe('22');
  });
});

describe('Phase 1 edge cases: div-by-zero, x/z/fill literals, selects, and loud errors', () => {
  it('division and modulo by zero return 0n without throwing', () => {
    const q = storeParam(parseExpr('12345 / 0'));
    const r = storeParam(parseExpr('5000000000 % (3 - 3)'));
    expect(q.bits).toBe(0n);
    expect(r.bits).toBe(0n);
  });

  it("handles fill literals ('0, '1, 'x, 'z) and 4-state === / !== on x/z constants", () => {
    const ones = storeParam(parseExpr("'1"), new Map(), { rangeWidth: 40 });
    const zeros = storeParam(parseExpr("'0"), new Map(), { rangeWidth: 40 });
    const xs = storeParam(parseExpr("'x"), new Map(), { rangeWidth: 8 });
    expect(ones.bits).toBe((1n << 40n) - 1n);
    expect(zeros.bits).toBe(0n);
    expect(xs.bits).toBe(0n); // 2-state constant folds unknown bits to 0

    expect(evalConstant(parseExpr("4'b10x0 === 4'b10x0")).bits).toBe(1n);
    expect(evalConstant(parseExpr("4'b10x0 === 4'b1000")).bits).toBe(0n);
    expect(evalConstant(parseExpr("4'b10z0 !== 4'b1000")).bits).toBe(1n);
    expect(evalConstant(parseExpr("'x === 8'hxx")).bits).toBe(1n);
  });

  it('supports bit, part, +: and -: selects on parameters with non-zero lsb and rejects ascending select', () => {
    const env = evalChain([{ name: 'P', expr: "16'habcd", width: 16, lo: 4 }]);
    expect(evalConstant(parseExpr('P[7:4]'), env).bits).toBe(0xdn);
    expect(evalConstant(parseExpr('P[12 +: 4]'), env).bits).toBe(0xbn);
    expect(evalConstant(parseExpr('P[19 -: 4]'), env).bits).toBe(0xan);
    expect(evalConstant(parseExpr('P[4]'), env).bits).toBe(1n);
    expect(constSignedValue({ bits: 0xfn, width: 4, signed: true })).toBe(-1n);

    const ascEnv = new Map<string, ParamEntry>([
      [
        'ASC',
        { c: { bits: 0x12n, width: 8, signed: false, sized: true } satisfies Constant, lsb: null },
      ],
    ]);
    expect(() => evalConstant(parseExpr('ASC[0]'), ascEnv)).toThrow(/ascending range/);
  });

  it('throws loudly by name on unknown identifiers, functions, system calls, or operators', () => {
    expect(() => evalConstant(parseExpr('MISSING'))).toThrow(
      /unknown constant identifier: MISSING/,
    );
    expect(() => evalConstant(parseExpr('fn(1)'))).toThrow(
      /constant function call is not supported: fn/,
    );
    expect(() => evalConstant(parseExpr('$time'))).toThrow(
      /unsupported constant system function: \$time/,
    );
    expect(() =>
      evalConstant({ type: 'bin', op: '**' as never, l: parseExpr('2'), r: parseExpr('3') }),
    ).toThrow(/unknown binary operator: \*\*/);
    expect(() => evalConstant({ type: 'un', op: '++' as never, e: parseExpr('1') })).toThrow(
      /unknown unary operator: \+\+/,
    );
  });
});
