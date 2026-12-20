/*
 * Single-operator-definition agreement tests (D24, Phase 4).
 *
 * Verifies:
 * 1. Grammar completeness: every unary and binary operator accepted by
 *    `packages/grammar/verilog.pegjs` appears in `ALL_UNARY_OPS` /
 *    `ALL_BINARY_OPS` in `ops.ts` (and vice versa).
 * 2. Exhaustive 1–4 bit agreement (2-state across `evalConstant`, `evalExpr`,
 *    `eval4`, `evalBig`, and `compileExpr`, and 1–3 bit exhaustive 4-state
 *    across `eval4` and `evalBig`) against `ops.ts`.
 * 3. Boundary + random agreement at 31, 32, and 33 bits (signed and unsigned,
 *    2-state and 4-state) across all evaluators against `ops.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Expr, Num } from '@owaveform/grammar';
import { compileExpr } from '../src/compile.js';
import { bigIntToWords, evalConstant } from '../src/constant.js';
import { eval4, evalExpr, parity, type EvalCtx } from '../src/eval.js';
import {
  ALL_BINARY_OPS,
  ALL_UNARY_OPS,
  ARITH_BIT_BIN_OPS,
  CMP_BIN_OPS,
  CONTEXT_UNARY_OPS,
  LOGICAL_BIN_OPS,
  REDUCTION_UNARY_OPS,
  SHIFT_BIN_OPS,
  evalArithBit2,
  evalArithBit4,
  evalCmp2,
  evalCmp4,
  evalLogical2,
  evalLogical4,
  evalPow2,
  evalPow4,
  evalShift2,
  evalShift4,
  evalUnary2,
  evalUnary4,
  maskB,
  type VXB,
} from '../src/ops.js';
import type { Design, Signal, SignalTable } from '../src/types.js';
import { evalBig } from '../src/wide.js';

const here = dirname(fileURLToPath(import.meta.url));

function makeSignal(name: string, width: number, signed: boolean): Signal {
  const words = Math.ceil(width / 32);
  return {
    name,
    width,
    widthSet: true,
    dir: null,
    kind: 'reg',
    signed,
    value: 0,
    zmask: 0,
    xmask: 0,
    twoState: false,
    wide: width > 32 ? new Uint32Array(words) : null,
    wideX: width > 32 ? new Uint32Array(words) : null,
    listeners: [],
  };
}

function setSignal(sig: Signal, v: bigint, x: bigint): void {
  const m = maskB(sig.width);
  const vm = v & m & ~x;
  const xm = x & m;
  sig.value = Number(vm & 0xffffffffn) >>> 0;
  sig.xmask = Number(xm & 0xffffffffn) >>> 0;
  if (sig.wide && sig.wideX) {
    let cv = vm;
    let cx = xm;
    for (let i = 0; i < sig.wide.length; i++) {
      sig.wide[i] = Number(cv & 0xffffffffn) >>> 0;
      sig.wideX[i] = Number(cx & 0xffffffffn) >>> 0;
      cv >>= 32n;
      cx >>= 32n;
    }
  }
}

function makeNum(width: number, signed: boolean, v: bigint, x = 0n): Num {
  const m = maskB(width);
  const vm = v & m & ~x;
  const xm = x & m;
  return {
    type: 'num',
    width,
    value: Number(vm & 0xffffffffn) >>> 0,
    ...(signed ? { signed: true } : {}),
    ...(xm !== 0n ? { xmask: Number(xm & 0xffffffffn) >>> 0 } : {}),
    ...(width > 32 ? { wideWords: bigIntToWords(vm, width) } : {}),
    ...(width > 32 && xm !== 0n ? { wideX: bigIntToWords(xm, width) } : {}),
  };
}

function makeEnv(sigs: Signal[]): { design: Design; ctx: EvalCtx; S: SignalTable } {
  const signals = new Map<string, Signal>();
  const S: SignalTable = Object.create(null);
  for (const s of sigs) {
    signals.set(s.name, s);
    S[s.name] = s;
  }
  const design: Design = {
    name: 't',
    aliases: new Map(),
    signals,
    memories: new Map(),
    order: sigs.map((s) => s.name),
    assigns: [],
    inits: [],
    processes: [],
    functions: new Map(),
  };
  const ctx: EvalCtx = {
    S,
    M: Object.create(null),
    K: { time: 0, fn: Object.create(null), par: parity } as EvalCtx['K'] & { par: typeof parity },
    design,
  };
  return { design, ctx, S };
}

/** Force `evalBig`'s own BigInt operator branch even when W <= 32 by embedding
 * a harmless 33-bit false condition `(33'd0 == 33'd1)` so `hasWide` is true. */
function forceWideOperand(idName: string, width: number, signed: boolean): Expr {
  const zeroCmp: Expr = {
    type: 'bin',
    op: '==',
    l: makeNum(33, false, 0n),
    r: makeNum(33, false, 1n),
  };
  const zeroLit = makeNum(width, signed, 0n);
  return {
    type: 'cond',
    c: zeroCmp,
    t: zeroLit,
    f: { type: 'id', name: idName },
  };
}

/** Enumerate all 3^W four-state vectors (v, x) at width W. */
function all4StateVectors(W: number): VXB[] {
  const out: VXB[] = [];
  const total = 3 ** W;
  for (let code = 0; code < total; code++) {
    let cur = code;
    let v = 0n;
    let x = 0n;
    for (let bit = 0; bit < W; bit++) {
      const d = cur % 3;
      cur = Math.floor(cur / 3);
      if (d === 1) v |= 1n << BigInt(bit);
      else if (d === 2) x |= 1n << BigInt(bit);
    }
    out.push({ v, x });
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sample2StateValues(W: number, rnd: () => number, count: number): bigint[] {
  const m = maskB(W);
  const half = 1n << BigInt(W - 1);
  const vals = new Set<bigint>([
    0n,
    1n & m,
    2n & m,
    (half - 1n) & m,
    half & m,
    (half + 1n) & m,
    (m - 1n) & m,
    m,
  ]);
  while (vals.size < count) {
    let v = 0n;
    let rem = W;
    while (rem > 0) {
      const take = Math.min(rem, 16);
      v = (v << BigInt(take)) | BigInt(Math.floor(rnd() * (1 << take)));
      rem -= take;
    }
    vals.add(v & m);
  }
  return [...vals];
}

function sample4StateValues(W: number, rnd: () => number, count: number): VXB[] {
  const m = maskB(W);
  const base = sample2StateValues(W, rnd, Math.ceil(count / 2)).map((v) => ({ v, x: 0n }));
  base.push({ v: 0n, x: m });
  while (base.length < count) {
    let v = 0n;
    let x = 0n;
    for (let b = 0; b < W; b++) {
      const r = rnd();
      if (r < 0.25) x |= 1n << BigInt(b);
      else if (r < 0.62) v |= 1n << BigInt(b);
    }
    base.push({ v: v & m & ~x, x: x & m });
  }
  return base;
}

describe('Phase 4: single BigInt operator table (ops.ts) and evaluator parity', () => {
  it('covers every unary and binary operator in packages/grammar/verilog.pegjs', () => {
    const pegPath = join(here, '..', '..', 'grammar', 'verilog.pegjs');
    const peg = readFileSync(pegPath, 'utf8');
    const exprSection = peg.slice(
      peg.indexOf('// ---- expressions, low to high precedence ----'),
      peg.indexOf('Primary\n'),
    );

    const binLines = exprSection
      .split('\n')
      .filter((l) =>
        /^(LogOr|LogAnd|BitOr|BitXor|BitAnd|Equality|Relational|Shift|Additive|Mult|Power)\b/.test(
          l,
        ),
      );
    const grammarBins = new Set<string>();
    for (const line of binLines) {
      const cleaned = line.replace(/!"[^"]+"/g, '');
      for (const m of cleaned.matchAll(/"([^"]+)"/g)) {
        grammarBins.add(m[1]);
      }
    }

    const unaryLine = exprSection.split('\n').find((l) => l.includes('op:$('))!;
    const unaryPattern = unaryLine.slice(unaryLine.indexOf('op:$('), unaryLine.indexOf(')') + 1);
    const grammarUnaries = new Set<string>();
    for (const m of unaryPattern.matchAll(/"([^"]+)"/g)) {
      grammarUnaries.add(m[1]);
    }

    expect([...grammarUnaries].sort()).toEqual([...ALL_UNARY_OPS].sort());
    expect([...grammarBins].sort()).toEqual([...ALL_BINARY_OPS].sort());
  });

  it('agrees exhaustively at 1–4 bits (2-state) across ops.ts, evalConstant, evalExpr, eval4, evalBig, and compileExpr', () => {
    for (const W of [1, 2, 3, 4]) {
      for (const signed of [false, true]) {
        const sigA = makeSignal('a', W, signed);
        const sigB = makeSignal('b', W, signed);
        const { design, ctx, S } = makeEnv([sigA, sigB]);
        const max = 1 << W;

        // Unary operators
        for (const op of ALL_UNARY_OPS) {
          const isRed = (REDUCTION_UNARY_OPS as readonly string[]).includes(op);
          const outW = isRed ? 1 : W;
          const outS = isRed ? false : signed;
          const narrowAst: Expr = { type: 'un', op, e: { type: 'id', name: 'a' } };
          const wideAst: Expr = { type: 'un', op, e: forceWideOperand('a', W, signed) };
          const compiled = compileExpr(narrowAst, design, outW, outS);

          for (let av = 0; av < max; av++) {
            const ab = BigInt(av);
            setSignal(sigA, ab, 0n);
            const ref = evalUnary2(op, ab, W);
            const cRes = evalConstant({ type: 'un', op, e: makeNum(W, signed, ab) }).bits;
            const e2 = BigInt(evalExpr(narrowAst, ctx, outW, outS) >>> 0);
            const e4 = eval4(narrowAst, ctx, outW, outS);
            const eb = evalBig(wideAst, ctx, outW, outS);
            const ec = BigInt(compiled(S, ctx.M, ctx.K) >>> 0);

            expect(cRes, `const un ${op} W=${W} s=${signed} a=${av}`).toBe(ref);
            expect(e2, `evalExpr un ${op} W=${W} s=${signed} a=${av}`).toBe(ref);
            expect(BigInt(e4.v >>> 0), `eval4.v un ${op} W=${W} s=${signed} a=${av}`).toBe(ref);
            expect(e4.x, `eval4.x un ${op} W=${W} s=${signed} a=${av}`).toBe(0);
            expect(eb.v, `evalBig.v un ${op} W=${W} s=${signed} a=${av}`).toBe(ref);
            expect(eb.x, `evalBig.x un ${op} W=${W} s=${signed} a=${av}`).toBe(0n);
            expect(ec, `compile un ${op} W=${W} s=${signed} a=${av}`).toBe(ref);
          }
        }

        // Binary operators
        for (const op of ALL_BINARY_OPS) {
          const isLog = (LOGICAL_BIN_OPS as readonly string[]).includes(op);
          const isCmp = (CMP_BIN_OPS as readonly string[]).includes(op);
          const isSh = (SHIFT_BIN_OPS as readonly string[]).includes(op);
          const outW = isLog || isCmp ? 1 : W;
          const outS = isLog || isCmp ? false : signed;

          const sigSh = makeSignal('sh', 4, false);
          const envBin = isSh ? makeEnv([sigA, sigSh]) : { design, ctx, S };
          const rhsName = isSh ? 'sh' : 'b';
          const rhsW = isSh ? 4 : W;
          const rhsS = isSh ? false : signed;

          const narrowAst: Expr = {
            type: 'bin',
            op,
            l: { type: 'id', name: 'a' },
            r: { type: 'id', name: rhsName },
          };
          const wideAst: Expr = {
            type: 'bin',
            op,
            l: forceWideOperand('a', W, signed),
            r: forceWideOperand(rhsName, rhsW, rhsS),
          };
          const compiled =
            op === '===' || op === '!==' ? null : compileExpr(narrowAst, envBin.design, outW, outS);

          const bLimit = isSh ? W + 2 : max;
          for (let av = 0; av < max; av++) {
            for (let bv = 0; bv < bLimit; bv++) {
              const ab = BigInt(av);
              const bb = BigInt(bv);
              setSignal(sigA, ab, 0n);
              if (isSh) setSignal(sigSh, bb, 0n);
              else setSignal(sigB, bb, 0n);

              const isPow = op === '**';
              const ref4 = isPow
                ? evalPow4({ v: ab, x: 0n }, { v: bb, x: 0n }, W, signed, rhsS, rhsW)
                : null;
              const ref = isLog
                ? evalLogical2(op as (typeof LOGICAL_BIN_OPS)[number], ab, bb)
                : isCmp
                  ? evalCmp2(op as (typeof CMP_BIN_OPS)[number], ab, bb, W, signed)
                  : isSh
                    ? evalShift2(op as (typeof SHIFT_BIN_OPS)[number], ab, bb, W, signed)
                    : isPow
                      ? evalPow2(ab, bb, W, signed, rhsS, rhsW)
                      : evalArithBit2(op as (typeof ARITH_BIT_BIN_OPS)[number], ab, bb, W, signed);

              const cRes = evalConstant({
                type: 'bin',
                op,
                l: makeNum(W, signed, ab),
                r: makeNum(rhsW, rhsS, bb),
              }).bits;
              const e2 = BigInt(evalExpr(narrowAst, envBin.ctx, outW, outS) >>> 0);
              const e4 = eval4(narrowAst, envBin.ctx, outW, outS);
              const eb = evalBig(wideAst, envBin.ctx, outW, outS);

              expect(cRes, `const bin ${op} W=${W} s=${signed} a=${av} b=${bv}`).toBe(ref);
              expect(e2, `evalExpr bin ${op} W=${W} s=${signed} a=${av} b=${bv}`).toBe(ref);
              expect(
                BigInt(e4.v >>> 0),
                `eval4.v bin ${op} W=${W} s=${signed} a=${av} b=${bv}`,
              ).toBe(ref4 ? ref4.v : ref);
              expect(
                BigInt(e4.x >>> 0),
                `eval4.x bin ${op} W=${W} s=${signed} a=${av} b=${bv}`,
              ).toBe(ref4 ? ref4.x : 0n);
              expect(eb.v, `evalBig.v bin ${op} W=${W} s=${signed} a=${av} b=${bv}`).toBe(
                ref4 ? ref4.v : ref,
              );
              expect(eb.x, `evalBig.x bin ${op} W=${W} s=${signed} a=${av} b=${bv}`).toBe(
                ref4 ? ref4.x : 0n,
              );
              if (compiled) {
                const ec = BigInt(compiled(envBin.S, envBin.ctx.M, envBin.ctx.K) >>> 0);
                expect(ec, `compile bin ${op} W=${W} s=${signed} a=${av} b=${bv}`).toBe(ref);
              }
            }
          }
        }
      }
    }
  });

  it('agrees exhaustively at 1–3 bits (4-state) across ops.ts, eval4, and evalBig', () => {
    for (const W of [1, 2, 3]) {
      const vecs = all4StateVectors(W);
      const shiftVecs = all4StateVectors(2);
      for (const signed of [false, true]) {
        const sigA = makeSignal('a', W, signed);
        const sigB = makeSignal('b', W, signed);
        const sigSh = makeSignal('sh', 2, false);
        const envAB = makeEnv([sigA, sigB]);
        const envSh = makeEnv([sigA, sigSh]);

        for (const op of ALL_UNARY_OPS) {
          const isRed = !(CONTEXT_UNARY_OPS as readonly string[]).includes(op);
          const outW = isRed ? 1 : W;
          const outS = isRed ? false : signed;
          const narrowAst: Expr = { type: 'un', op, e: { type: 'id', name: 'a' } };
          const wideAst: Expr = { type: 'un', op, e: forceWideOperand('a', W, signed) };

          for (const a of vecs) {
            setSignal(sigA, a.v, a.x);
            const ref = evalUnary4(op, a, W);
            const e4 = eval4(narrowAst, envAB.ctx, outW, outS);
            const eb = evalBig(wideAst, envAB.ctx, outW, outS);
            expect({ v: BigInt(e4.v >>> 0), x: BigInt(e4.x >>> 0) }).toEqual(ref);
            expect(eb).toEqual(ref);
          }
        }

        for (const op of ALL_BINARY_OPS) {
          const isLog = (LOGICAL_BIN_OPS as readonly string[]).includes(op);
          const isCmp = (CMP_BIN_OPS as readonly string[]).includes(op);
          const isSh = (SHIFT_BIN_OPS as readonly string[]).includes(op);
          const outW = isLog || isCmp ? 1 : W;
          const outS = isLog || isCmp ? false : signed;
          const env = isSh ? envSh : envAB;
          const rhsName = isSh ? 'sh' : 'b';
          const rhsW = isSh ? 2 : W;
          const rhsS = isSh ? false : signed;

          const narrowAst: Expr = {
            type: 'bin',
            op,
            l: { type: 'id', name: 'a' },
            r: { type: 'id', name: rhsName },
          };
          const wideAst: Expr = {
            type: 'bin',
            op,
            l: forceWideOperand('a', W, signed),
            r: forceWideOperand(rhsName, rhsW, rhsS),
          };

          const rVecs = isSh ? shiftVecs : vecs;
          for (const a of vecs) {
            setSignal(sigA, a.v, a.x);
            for (const b of rVecs) {
              if (isSh) setSignal(sigSh, b.v, b.x);
              else setSignal(sigB, b.v, b.x);

              const ref = isLog
                ? evalLogical4(op as (typeof LOGICAL_BIN_OPS)[number], a, () => b)
                : isCmp
                  ? evalCmp4(op as (typeof CMP_BIN_OPS)[number], a, b, W, signed)
                  : isSh
                    ? evalShift4(op as (typeof SHIFT_BIN_OPS)[number], a, b, W, signed)
                    : op === '**'
                      ? evalPow4(a, b, W, signed, rhsS, rhsW)
                      : evalArithBit4(op as (typeof ARITH_BIT_BIN_OPS)[number], a, b, W, signed);

              const e4 = eval4(narrowAst, env.ctx, outW, outS);
              const eb = evalBig(wideAst, env.ctx, outW, outS);
              expect(
                { v: BigInt(e4.v >>> 0), x: BigInt(e4.x >>> 0) },
                `eval4 4-state ${op} W=${W} s=${signed}`,
              ).toEqual(ref);
              expect(eb, `evalBig 4-state ${op} W=${W} s=${signed}`).toEqual(ref);
            }
          }
        }
      }
    }
  });

  it('agrees at boundary + random 31, 32, and 33-bit operands across all evaluators', () => {
    const rnd = mulberry32(0x0404_2026);
    for (const W of [31, 32, 33]) {
      const vals2 = sample2StateValues(W, rnd, 24);
      const vals4 = sample4StateValues(W, rnd, 16);
      const shiftCounts = [0n, 1n, 15n, 30n, 31n, 32n, 33n, 40n];

      for (const signed of [false, true]) {
        const sigA = makeSignal('a', W, signed);
        const sigB = makeSignal('b', W, signed);
        const sigSh = makeSignal('sh', 8, false);
        const envAB = makeEnv([sigA, sigB]);
        const envSh = makeEnv([sigA, sigSh]);

        // Unary 2-state & 4-state
        for (const op of ALL_UNARY_OPS) {
          const isRed = (REDUCTION_UNARY_OPS as readonly string[]).includes(op);
          const outW = isRed ? 1 : W;
          const outS = isRed ? false : signed;
          const ast: Expr = { type: 'un', op, e: { type: 'id', name: 'a' } };
          const wideAst: Expr =
            W > 32 ? ast : { type: 'un', op, e: forceWideOperand('a', W, signed) };
          const compiled = W <= 32 ? compileExpr(ast, envAB.design, outW, outS) : null;

          for (const ab of vals2) {
            setSignal(sigA, ab, 0n);
            const ref = evalUnary2(op, ab, W);
            const cRes = evalConstant({ type: 'un', op, e: makeNum(W, signed, ab) }).bits;
            expect(cRes).toBe(ref);
            expect(evalBig(wideAst, envAB.ctx, outW, outS)).toEqual({ v: ref, x: 0n });
            const e2 = BigInt(evalExpr(ast, envAB.ctx, outW, outS) >>> 0);
            expect(e2).toBe(ref & 0xffffffffn);
            if (compiled) {
              expect(BigInt(compiled(envAB.S, envAB.ctx.M, envAB.ctx.K) >>> 0)).toBe(ref);
            }
          }

          for (const a of vals4) {
            setSignal(sigA, a.v, a.x);
            const ref = evalUnary4(op, a, W);
            expect(evalBig(wideAst, envAB.ctx, outW, outS)).toEqual(ref);
            const e4 = eval4(ast, envAB.ctx, outW, outS);
            expect({ v: BigInt(e4.v >>> 0), x: BigInt(e4.x >>> 0) }).toEqual({
              v: ref.v & 0xffffffffn,
              x: ref.x & 0xffffffffn,
            });
          }
        }

        // Binary 2-state & 4-state
        for (const op of ALL_BINARY_OPS) {
          const isLog = (LOGICAL_BIN_OPS as readonly string[]).includes(op);
          const isCmp = (CMP_BIN_OPS as readonly string[]).includes(op);
          const isSh = (SHIFT_BIN_OPS as readonly string[]).includes(op);
          const outW = isLog || isCmp ? 1 : W;
          const outS = isLog || isCmp ? false : signed;
          const env = isSh ? envSh : envAB;
          const rhsName = isSh ? 'sh' : 'b';
          const rhsW = isSh ? 8 : W;
          const rhsS = isSh ? false : signed;

          const ast: Expr = {
            type: 'bin',
            op,
            l: { type: 'id', name: 'a' },
            r: { type: 'id', name: rhsName },
          };
          const wideAst: Expr =
            W > 32
              ? ast
              : {
                  type: 'bin',
                  op,
                  l: forceWideOperand('a', W, signed),
                  r: forceWideOperand(rhsName, rhsW, rhsS),
                };
          const compiled =
            W <= 32 && op !== '===' && op !== '!=='
              ? compileExpr(ast, env.design, outW, outS)
              : null;

          const rList2 = isSh ? shiftCounts : vals2;
          for (const ab of vals2) {
            setSignal(sigA, ab, 0n);
            for (const bb of rList2) {
              if (isSh) setSignal(sigSh, bb, 0n);
              else setSignal(sigB, bb, 0n);

              const isPow = op === '**';
              const ref4 = isPow
                ? evalPow4({ v: ab, x: 0n }, { v: bb, x: 0n }, W, signed, rhsS, rhsW)
                : null;
              const ref = isLog
                ? evalLogical2(op as (typeof LOGICAL_BIN_OPS)[number], ab, bb)
                : isCmp
                  ? evalCmp2(op as (typeof CMP_BIN_OPS)[number], ab, bb, W, signed)
                  : isSh
                    ? evalShift2(op as (typeof SHIFT_BIN_OPS)[number], ab, bb, W, signed)
                    : isPow
                      ? evalPow2(ab, bb, W, signed, rhsS, rhsW)
                      : evalArithBit2(op as (typeof ARITH_BIT_BIN_OPS)[number], ab, bb, W, signed);

              const cRes = evalConstant({
                type: 'bin',
                op,
                l: makeNum(W, signed, ab),
                r: makeNum(rhsW, rhsS, bb),
              }).bits;
              expect(cRes, `const ${op} W=${W} s=${signed}`).toBe(ref);
              expect(evalBig(wideAst, env.ctx, outW, outS), `evalBig ${op} W=${W}`).toEqual(
                ref4 ?? { v: ref, x: 0n },
              );
              const e2 = BigInt(evalExpr(ast, env.ctx, outW, outS) >>> 0);
              expect(e2, `evalExpr ${op} W=${W}`).toBe(ref & 0xffffffffn);
              if (compiled) {
                const ec = BigInt(compiled(env.S, env.ctx.M, env.ctx.K) >>> 0);
                expect(ec, `compile ${op} W=${W} s=${signed}`).toBe(ref);
              }
            }
          }

          const rList4: VXB[] = isSh
            ? [...shiftCounts.map((v) => ({ v, x: 0n })), { v: 0n, x: 1n }]
            : vals4;
          for (const a of vals4) {
            setSignal(sigA, a.v, a.x);
            for (const b of rList4) {
              if (isSh) setSignal(sigSh, b.v, b.x);
              else setSignal(sigB, b.v, b.x);

              const ref = isLog
                ? evalLogical4(op as (typeof LOGICAL_BIN_OPS)[number], a, () => b)
                : isCmp
                  ? evalCmp4(op as (typeof CMP_BIN_OPS)[number], a, b, W, signed)
                  : isSh
                    ? evalShift4(op as (typeof SHIFT_BIN_OPS)[number], a, b, W, signed)
                    : op === '**'
                      ? evalPow4(a, b, W, signed, rhsS, rhsW)
                      : evalArithBit4(op as (typeof ARITH_BIT_BIN_OPS)[number], a, b, W, signed);

              expect(evalBig(wideAst, env.ctx, outW, outS), `evalBig 4s ${op} W=${W}`).toEqual(ref);
              const e4 = eval4(ast, env.ctx, outW, outS);
              expect(
                { v: BigInt(e4.v >>> 0), x: BigInt(e4.x >>> 0) },
                `eval4 4s ${op} W=${W} s=${signed}`,
              ).toEqual({
                v: ref.v & 0xffffffffn,
                x: ref.x & 0xffffffffn,
              });
            }
          }
        }
      }
    }
  });
});
