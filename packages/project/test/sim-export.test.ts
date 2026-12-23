// A simulation result can be written out: as a VCD, because it now carries
// every signal's width, and as JSON, because its Maps no longer stringify as
// `{}` (field notes, 2026-12-22).
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { parseVcd, writeVcd } from '@owaveform/vcd';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

const SRC = `module tb;
  reg clk = 0;
  reg [3:0] q = 0;
  reg signed [7:0] s = -3;
  reg [15:8] hi = 8'hA5;
  wire [8:0] wide = {q, 5'd1};
  always #1 clk = ~clk;
  always @(posedge clk) begin q <= q + 3; s <= s - 1; end
  initial begin
    repeat (6) begin #2 $display("%0d %0d %0d %0d", $time, q, s, wide); end
    $finish;
  end
endmodule`;

const run = () => simulate(elaborate(parse(SRC)), { maxTime: 1000 });

/** The value of a signal at time t, from a change list. */
function at(changes: [number, number, ...unknown[]][], t: number): number {
  let v = 0;
  for (const c of changes) if (c[0] <= t) v = c[1];
  return v;
}

describe('a simulation result can be written out', () => {
  it('names every signal with its width, lowest index and sign', () => {
    const byName = new Map(run().signals.map((s) => [s.name, s]));
    expect(byName.get('clk')).toEqual({ name: 'clk', width: 1, signed: false });
    expect(byName.get('q')).toEqual({ name: 'q', width: 4, signed: false });
    expect(byName.get('s')).toEqual({ name: 's', width: 8, signed: true });
    expect(byName.get('hi')).toEqual({ name: 'hi', width: 8, lsb: 8, signed: false });
    expect(byName.get('wide')).toEqual({ name: 'wide', width: 9, signed: false });
  });

  it('goes to writeVcd as it is, and the VCD says what the run printed', () => {
    const sim = run();
    const vcd = parseVcd(
      writeVcd({ signals: sim.signals, changes: sim.changes, endTime: sim.endTime }),
    );
    const widths = new Map(vcd.vars.map((v) => [v.path, v.width]));
    // the writer puts everything under one scope, `top`
    expect(widths.get('top.q')).toBe(4);
    expect(widths.get('top.s')).toBe(8);
    expect(widths.get('top.wide')).toBe(9);
    expect(sim.output).toHaveLength(6);
    const fromVcd = sim.output.map((_, i) => {
      const t = 2 * (i + 1);
      const v = (name: string) => at(vcd.changes.get('top.' + name)!, t);
      const s = v('s') >= 128 ? v('s') - 256 : v('s');
      return `${t} ${v('q')} ${s} ${v('wide')}`;
    });
    expect(fromVcd).toEqual(sim.output);
  });

  it('stringifies with its traces and changes in it', () => {
    const sim = run();
    const back = JSON.parse(JSON.stringify(sim));
    expect(back.changes.q).toEqual(sim.changes.get('q'));
    expect(back.trace.q).toEqual(sim.trace.get('q'));
    expect(back.signals).toEqual(sim.signals);
    expect(back.output).toEqual(sim.output);
    expect(back.endTime).toBe(sim.endTime);
    // the Maps themselves are still Maps, and toJSON is not listed as data
    expect(sim.changes).toBeInstanceOf(Map);
    expect(Object.keys(sim)).not.toContain('toJSON');
  });
});

describe.skipIf(!hasIcarus())('the run the VCD was held to matches Icarus', () => {
  it('prints the same', () => {
    expect(runIcarus(SRC)).toEqual(run().output);
  });
});
