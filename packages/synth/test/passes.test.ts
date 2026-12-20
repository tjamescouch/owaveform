// ROADMAP stage 3: every pass must preserve behaviour exactly. Checked
// two ways: the round-trip fixtures (emitted Verilog before vs after each
// pass simulates identically under the unchanged testbench), and diffuzz
// designs (plain and signed modes) driven through synthesize -> optimize
// -> emit, with per-signal change traces compared against both the
// unoptimized netlist and the original RTL.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@owaveform/grammar';
import {
  ALL_BINARY_OPS,
  ALL_UNARY_OPS,
  ARITH_BIT_BIN_OPS,
  CMP_BIN_OPS,
  LOGICAL_BIN_OPS,
  REDUCTION_UNARY_OPS,
  SHIFT_BIN_OPS,
  elaborate,
  evalArithBit2,
  evalCmp2,
  evalLogical2,
  evalPow2,
  evalShift2,
  evalUnary2,
  simulate,
} from '@owaveform/kernel';
import type { Netlist } from '../src/index.js';
import {
  synthesize,
  emitVerilog,
  constFold,
  cse,
  dce,
  optimize,
  SynthError,
} from '../src/index.js';
import { generate } from '../../../tools/diffuzz/src/gen.js';
import { fixtures } from './fixtures.js';

const passes: [string, (nl: Netlist) => Netlist][] = [
  ['constFold', constFold],
  ['cse', cse],
  ['dce', dce],
  ['optimize', optimize],
];

describe('passes preserve fixture behaviour bit for bit', () => {
  for (const f of fixtures) {
    for (const [name, pass] of passes) {
      it(`${name}: ${f.name}`, () => {
        const o = { cycles: 400, ...f.opts };
        const nl = synthesize(elaborate(parse(f.dut)));
        const before = simulate(elaborate(parse(emitVerilog(nl) + '\n' + f.tb)), o);
        const after = simulate(elaborate(parse(emitVerilog(pass(nl)) + '\n' + f.tb)), o);
        expect(before.output.length).toBeGreaterThan(0);
        expect(after.output).toEqual(before.output);
      });
    }
  }
});

describe('constFold handles 32-bit signed operands (F7)', () => {
  it('-1 < 0 folds to 1', () => {
    const src = `module d(y, z, ge); output y, z, ge;
      assign y = -1 < 0;
      assign z = -32'sd7 / 32'sd2 == -32'sd3;
      assign ge = 32'sd0 >= -1;
    endmodule`;
    const nl = constFold(synthesize(elaborate(parse(src))));
    const tb = `module tb; wire y, z, ge; d dut(.y(y), .z(z), .ge(ge));
      initial begin #1 $display("Y %0d Z %0d GE %0d", y, z, ge); $finish; end endmodule`;
    const r = simulate(elaborate(parse(emitVerilog(nl) + tb)));
    expect(r.output).toEqual(['Y 1 Z 1 GE 1']);
    // and they really folded: no compare cells survive
    expect(nl.cells.filter((c) => c.kind === 'bin').length).toBe(0);
  });

  it('agrees with ops.ts across every synthesizable unary and binary operator at 3 and 32 bits', () => {
    for (const W of [3, 32]) {
      const vals =
        W === 3
          ? [0, 1, 2, 3, 4, 5, 6, 7]
          : [0, 1, 2, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff];
      for (const signed of [false, true]) {
        for (const op of ALL_UNARY_OPS) {
          const isRed = (REDUCTION_UNARY_OPS as readonly string[]).includes(op);
          const outW = isRed ? 1 : W;
          for (const a of vals) {
            const nl = constFold({
              name: 'u',
              ports: [],
              wires: [{ name: 'y', width: outW, signed: !isRed && signed, drive: 1 }],
              regs: [],
              externs: [],
              memories: [],
              nets: [
                { id: 0, width: W, signed },
                { id: 1, width: outW, signed: !isRed && signed },
              ],
              cells: [
                { kind: 'const', out: 0, value: a >>> 0, width: W, signed: false },
                { kind: 'un', op, a: 0, out: 1 },
              ],
              dffs: [],
              memWrites: [],
            });
            const folded = nl.cells.find((c) => c.out === 1);
            expect(folded?.kind).toBe('const');
            if (folded?.kind === 'const') {
              expect(BigInt(folded.value >>> 0)).toBe(evalUnary2(op, BigInt(a >>> 0), W));
            }
          }
        }
        for (const op of ALL_BINARY_OPS) {
          if (op === '===' || op === '!==') continue;
          const isLog = (LOGICAL_BIN_OPS as readonly string[]).includes(op);
          const isCmp = (CMP_BIN_OPS as readonly string[]).includes(op);
          const isSh = (SHIFT_BIN_OPS as readonly string[]).includes(op);
          const outW = isLog || isCmp ? 1 : W;
          const outS = isLog || isCmp ? false : signed;
          const bs = isSh ? [0, 1, W - 1, W, 33] : vals;
          for (const a of vals) {
            for (const b of bs) {
              const nl = constFold({
                name: 'b',
                ports: [],
                wires: [{ name: 'y', width: outW, signed: outS, drive: 2 }],
                regs: [],
                externs: [],
                memories: [],
                nets: [
                  { id: 0, width: W, signed },
                  { id: 1, width: isSh ? 8 : W, signed: isSh ? false : signed },
                  { id: 2, width: outW, signed: outS },
                ],
                cells: [
                  { kind: 'const', out: 0, value: a >>> 0, width: W, signed: false },
                  { kind: 'const', out: 1, value: b >>> 0, width: isSh ? 8 : W, signed: false },
                  { kind: 'bin', op, a: 0, b: 1, out: 2 },
                ],
                dffs: [],
                memWrites: [],
              });
              const folded = nl.cells.find((c) => c.out === 2);
              expect(folded?.kind, `constFold ${op} W=${W}`).toBe('const');
              if (folded?.kind === 'const') {
                const ab = BigInt(a >>> 0);
                const bb = BigInt(b >>> 0);
                const ref = isLog
                  ? evalLogical2(op as (typeof LOGICAL_BIN_OPS)[number], ab, bb)
                  : isCmp
                    ? evalCmp2(op as (typeof CMP_BIN_OPS)[number], ab, bb, W, signed)
                    : isSh
                      ? evalShift2(op as (typeof SHIFT_BIN_OPS)[number], ab, bb, W, signed)
                      : op === '**'
                        ? evalPow2(ab, bb, W, signed, signed, W)
                        : evalArithBit2(
                            op as (typeof ARITH_BIT_BIN_OPS)[number],
                            ab,
                            bb,
                            W,
                            signed,
                          );
                expect(BigInt(folded.value >>> 0)).toBe(ref);
              }
            }
          }
        }
      }
    }
  });
});

describe('passes actually shrink the netlists', () => {
  it('cse shares the repeated acc + prod in the FSM', () => {
    const fsm = fixtures.find((f) => f.name.includes('FSM'))!;
    const nl = synthesize(elaborate(parse(fsm.dut)));
    const opt = optimize(nl);
    expect(opt.cells.length).toBeLessThan(nl.cells.length);
  });

  it('constFold folds the shifted bias constant in the mlp layer', () => {
    const mlp = fixtures.find((f) => f.name.includes('mlp_infer'))!;
    const nl = constFold(synthesize(elaborate(parse(mlp.dut))));
    // (-32'sd10 <<< 8) is two const operands: the shift cell must be const now
    const folded = nl.cells.filter((c) => c.kind === 'const');
    const shifts = nl.cells.filter((c) => c.kind === 'bin' && c.op === '<<<');
    expect(shifts.length).toBe(0);
    expect(folded.length).toBeGreaterThan(0);
  });

  it('dce drops cells no output reads', () => {
    const nl = synthesize(
      elaborate(
        parse(`module t(a, y); input [7:0] a; output [7:0] y;
          wire [7:0] dead = a * 8'd3;
          assign y = a + 8'd1; endmodule`),
      ),
    );
    // `dead` is a named wire, so it survives -- but a netlist whose only
    // consumer was removed must lose the feeding cells
    const trimmed = dce({ ...nl, wires: nl.wires.filter((w) => w.name !== 'dead') });
    expect(trimmed.cells.length).toBeLessThan(nl.cells.length);
  });
});

// Fuzzed equivalence: diffuzz designs (the dut half), synthesized, then
// optimized; the change traces of every dut-scope signal must agree among
// original RTL, raw netlist, and optimized netlist at every time step.
const here = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(
  readFileSync(join(here, '..', '..', '..', 'tools', 'diffuzz', 'corpus.json'), 'utf8'),
) as { seeds: number[]; sseeds: number[] };

function dutAndTb(source: string): [string, string] {
  const cut = source.indexOf('endmodule') + 'endmodule'.length;
  return [source.slice(0, cut), source.slice(cut)];
}

describe('passes preserve diffuzz designs trace for trace', () => {
  const cases = [
    ...corpus.seeds.slice(0, 30).map((s) => ({ seed: s, signed: false })),
    ...corpus.sseeds.slice(0, 30).map((s) => ({ seed: s, signed: true })),
  ];
  it('plain and signed corpus prefixes', () => {
    let synthesized = 0;
    let skipped = 0;
    let removedCells = 0;
    for (const { seed, signed } of cases) {
      const g = generate(seed, { signed });
      const [dut, tb] = dutAndTb(g.source);
      let nl: Netlist;
      try {
        nl = synthesize(elaborate(parse(dut)));
      } catch (e) {
        if (e instanceof SynthError) {
          skipped++;
          continue;
        }
        throw e;
      }
      synthesized++;
      const opt = optimize(nl);
      removedCells += nl.cells.length - opt.cells.length;
      const o = { maxTime: g.endTime + 4 };
      const orig = simulate(elaborate(parse(g.source)), o);
      const raw = simulate(elaborate(parse(emitVerilog(nl) + tb)), o);
      const fast = simulate(elaborate(parse(emitVerilog(opt) + tb)), o);
      for (const sig of g.signals) {
        const a = orig.changes.get(sig) ?? [];
        const b = raw.changes.get(sig) ?? [];
        const c = fast.changes.get(sig) ?? [];
        expect(b, `seed ${seed} ${sig}: raw netlist vs original`).toEqual(a);
        expect(c, `seed ${seed} ${sig}: optimized netlist vs original`).toEqual(a);
      }
    }
    // the corpus must actually exercise the passes, not skip past them
    expect(synthesized).toBeGreaterThan(cases.length / 2);
    expect(removedCells).toBeGreaterThan(0);
  });
});
