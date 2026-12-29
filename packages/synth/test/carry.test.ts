// D33: adders and comparators on CCU2C carry chains. Each design runs mapped
// against its source, in the kernel and in Icarus.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  analyzeTiming,
  carryCells,
  emitMappedJson,
  emitMappedVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  simulateTimedMapped,
  synthesize,
  techmap,
  type TechmapOptions,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

const map = (dut: string, opts: TechmapOptions = {}) =>
  techmap(optimize(synthesize(elaborate(parse(dut)))), opts);

const dut = (body: string, sign = '') =>
  `module m(input ${sign} [8:0] a, input ${sign} [8:0] b, input c, output [11:0] y);
  ${body}
endmodule`;

const tb = `
module tb;
  reg [8:0] a, b; reg c; wire [11:0] y; integer i;
  m dut(.a(a), .b(b), .c(c), .y(y));
  initial begin
    for (i = 0; i < 700; i = i + 1) begin
      a = (i * 197) ^ (i >> 3); b = (i % 5 == 0) ? a : (i % 7 == 0) ? ~a : (i * 311) >> 2; c = i;
      #1 $display("%b", y);
    end
    $finish;
  end
endmodule`;

const cases: { name: string; body: string; sign?: string; cells: number; luts?: number }[] = [
  { name: 'a sum with its carry out', body: 'assign y = a + b;', cells: 5, luts: 0 },
  {
    name: 'a difference: the inverters go inside',
    body: 'assign y[8:0] = a - b; assign y[11:9] = 0;',
    cells: 5,
    luts: 0,
  },
  {
    name: 'a sum of a gated operand: the ANDs go inside',
    body: 'assign y = a + (b & {9{c}});',
    cells: 5,
    luts: 0,
  },
  {
    name: 'the gated operand on the left',
    body: 'assign y = (a & {9{c}}) + b;',
    cells: 5,
    luts: 0,
  },
  {
    name: 'signed operands, extended once',
    body: 'assign y = a + b;',
    sign: 'signed',
    cells: 5,
    luts: 0,
  },
  { name: 'a + a', body: 'assign y = a + a;', cells: 5 },
  { name: 'unsigned comparisons', body: 'assign y = {a < b, a > b, a <= b, a >= b};', cells: 10 },
  {
    name: 'signed comparisons',
    body: 'assign y = {a < b, a > b, a <= b, a >= b};',
    sign: 'signed',
    cells: 10,
  },
  {
    name: 'a comparison with a constant stays in LUTs',
    body: "assign y = {a < 9'd77, b >= 9'd300};",
    cells: 0,
  },
  {
    name: 'a run broken by known bits',
    body: "assign y = {a[8:4], 1'b0, a[3:0]} + {b[8:4], 1'b0, b[3:0]};",
    cells: 6,
  },
  { name: 'four bits stay in LUTs', body: "assign y = {8'd0, a[3:0] + b[3:0]};", cells: 0 },
  { name: 'a negation', body: 'assign y = -a;', cells: 6 },
];

describe('techmap: carry chains', () => {
  for (const c of cases)
    it(c.name, () => {
      const src = dut(c.body, c.sign);
      const ref = simulate(elaborate(parse(src + tb))).output;
      expect(ref.length).toBe(700);
      for (const opts of [{}, { keepNames: false }, { carry: false }]) {
        const m = map(src, opts);
        if (opts.carry === false) expect(m.carries).toEqual([]);
        else {
          expect(carryCells(m.carries)).toBe(c.cells);
          if (c.luts !== undefined) expect(m.luts.length).toBe(c.luts);
        }
        const mapped = emitMappedVerilog(m) + MAPPED_PRIMITIVES + tb;
        expect(simulate(elaborate(parse(mapped))).output).toEqual(ref);
        if (hasIcarus()) expect(runIcarus(mapped)).toEqual(ref);
      }
    });

  it('hands nextpnr CCU2C cells whose carries run from block to block', () => {
    const json = JSON.parse(emitMappedJson(map(dut('assign y = a + b;'))));
    const cells = Object.values(json.modules.m.cells) as {
      type: string;
      parameters: Record<string, unknown>;
      connections: Record<string, unknown[]>;
    }[];
    const chain = cells.filter((x) => x.type === 'CCU2C');
    expect(chain.length).toBe(5);
    expect(chain[0].connections.CIN).toEqual(['0']);
    for (let i = 1; i < 5; i++)
      expect(chain[i].connections.CIN).toEqual(chain[i - 1].connections.COUT);
    expect(chain[0].parameters).toMatchObject({ INJECT1_0: 'NO', INJECT1_1: 'NO', INIT0: 0x66aa });
  });
});

describe('carry chains in the timing views', () => {
  const adder = (w: number) =>
    `module m(input [${w - 1}:0] a, input [${w - 1}:0] b, output [${w - 1}:0] y); assign y = a + b; endmodule`;

  it('a chain is one logic level, and each further bit costs only the carry', () => {
    const at = (w: number) => analyzeTiming(map(adder(w)));
    const [short, long] = [at(16), at(32)];
    expect(short.resources).toMatchObject({ luts: 0, carries: 8, maxLogicLevels: 1 });
    const { carryBitPs, carryStartPs, carryEndPs, wireBasePs } = short.model;
    expect(long.criticalPath!.dataArrivalPs - short.criticalPath!.dataArrivalPs).toBe(
      16 * carryBitPs,
    );
    expect(short.criticalPath!.dataArrivalPs).toBe(
      wireBasePs + carryStartPs + 14 * carryBitPs + carryEndPs + wireBasePs,
    );
  });

  it('the simulated sum settles to the right value, when static timing says and no later', () => {
    const m = map(adder(16));
    const worst = analyzeTiming(m).criticalPath!.dataArrivalPs;
    const steps = [
      [0xffff, 0],
      [0xffff, 1], // the carry crosses all sixteen bits
      [0x1234, 0x0fff],
      [0x8000, 0x7fff],
      [0x8000, 0x8001],
    ];
    const point = (k: number) => steps.map((s, i) => ({ timePs: i * 5000, value: s[k] }));
    const r = simulateTimedMapped(m, {
      stimulus: { a: point(0), b: point(1) },
      maxTimePs: 5000 * steps.length,
    });
    const y = r.changes.get('y')!;
    let latest = 0;
    steps.forEach(([a, b], i) => {
      const seen = y.filter(([t]) => t < (i + 1) * 5000);
      expect(seen[seen.length - 1][1]).toBe((a + b) & 0xffff);
      if (i > 0) latest = Math.max(latest, seen[seen.length - 1][0] - i * 5000);
    });
    // to the picosecond: static timing also routes the input to its first pin
    expect(latest).toBe(worst - r.model.wireBasePs);
  });
});
