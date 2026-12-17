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
import { elaborate, simulate } from '@owaveform/kernel';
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
