import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runVcdCli } from '../src/cli.js';
import {
  analyzeVcdTiming,
  assembleInt32Words,
  checkVcdAssertions,
  decodeHandshake,
  decodeUart,
  decodeUlpi,
  diffVcd,
  format4StateBits,
  format4StateHex,
  formatVcdAssertionReport,
  formatVcdDiffReport,
  formatVcdTimingReport,
  parse4StatePattern,
  parseVcd,
  sampleVcd4State,
  writeVcd,
  type Vcd4StateChange,
} from '../src/index.js';

describe('4-state (0/1/x/z) VCD bitvectors & writer round-trip', () => {
  it('separates x and z planes, preserves x <-> z transitions, and parses negative-LSB ranges', () => {
    const vcd = `$timescale 1ns $end
$scope module top $end
$var wire 8 ! data [5:-2] $end
$var wire 1 " oe $end
$upscope $end
$enddefinitions $end
#0
bx0z1 !
x"
#5
bzzzzzzzz !
z"
#10
bxxxxxxxx !
0"
#15
b10100101 !
1"
#20
`;
    const doc = parseVcd(vcd);
    expect(doc.vars[0].name).toBe('data');
    expect(doc.vars[0].msb).toBe(5);
    expect(doc.vars[0].lsb).toBe(-2);
    expect(doc.sawXZ.has('top.data')).toBe(true);
    expect(doc.sawZ.has('top.data')).toBe(true);

    expect(format4StateBits(sampleVcd4State(doc, 'top.data', 0))).toBe('xxxxx0z1');
    expect(format4StateHex(sampleVcd4State(doc, 'top.data', 0))).toBe('0xxX');
    expect(format4StateBits(sampleVcd4State(doc, 'top.data', 5))).toBe('zzzzzzzz');
    expect(format4StateHex(sampleVcd4State(doc, 'top.data', 5))).toBe('0xzz');
    expect(format4StateBits(sampleVcd4State(doc, 'top.data', 10))).toBe('xxxxxxxx');
    expect(format4StateHex(sampleVcd4State(doc, 'top.data', 10))).toBe('0xxx');
    expect(format4StateBits(sampleVcd4State(doc, 'top.data', 15))).toBe('10100101');
    expect(format4StateHex(sampleVcd4State(doc, 'top.data', 15))).toBe('0xa5');

    // Round-trip true 4-state (`z` vs `x`) through writeVcd
    const fourState = new Map<string, Vcd4StateChange[]>([
      ['data', doc.fourState.get('top.data')!],
      ['oe', doc.fourState.get('top.oe')!],
    ]);
    const dumped = writeVcd({
      signals: [
        { name: 'data', width: 8, lsb: -2 },
        { name: 'oe', width: 1 },
      ],
      changes: new Map(),
      fourState,
      endTime: 20,
    });
    expect(dumped).toContain('data [5:-2]');
    expect(dumped).toContain('bzzzzzzzz !');
    expect(dumped).toContain('z"');
    const reparsed = parseVcd(dumped);
    expect(format4StateBits(sampleVcd4State(reparsed, 'top.data', 5))).toBe('zzzzzzzz');
    expect(format4StateBits(sampleVcd4State(reparsed, 'top.data', 10))).toBe('xxxxxxxx');
  });

  it('parses 4-state Verilog literals and wildcard patterns across widths', () => {
    const p1 = parse4StatePattern("8'b10xz_01??");
    expect(p1.width).toBe(8);
    expect(p1.value).toBe(0b1000_0100n);
    expect(p1.xmask).toBe(0b0010_0000n);
    expect(p1.zmask).toBe(0b0001_0000n);
    expect(p1.qmask).toBe(0b0000_0011n);

    const pFillZ = parse4StatePattern("'z", 16);
    expect(pFillZ.zmask).toBe(0xffffn);
    const pHex = parse4StatePattern("16'hA5z?", 16);
    expect(pHex.value).toBe(0xa500n);
    expect(pHex.zmask).toBe(0x00f0n);
    expect(pHex.qmask).toBe(0x000fn);
  });
});

describe('diffVcd — cycle-accurate & timestamp differential equivalence', () => {
  const makeClockedVcd = (opts: {
    scope: string;
    halfPeriod: number;
    timescale: string;
    mutatedAtCycle2?: string;
    powerUpZero?: boolean;
    gateDelay?: number;
  }): string => {
    const hp = opts.halfPeriod;
    const gd = opts.gateDelay ?? 0;
    const initQ = opts.powerUpZero ? 'b00000000' : 'bxxxxxxxx';
    const c2Val = opts.mutatedAtCycle2 ?? 'b00000010';
    return `$timescale ${opts.timescale} $end
$scope module ${opts.scope} $end
$var wire 1 ! clk $end
$var wire 8 " q [7:0] $end
$var wire 4 # bus [3:0] $end
$upscope $end
$enddefinitions $end
#0
0!
${initQ} "
bzzzz #
#${hp}
1!
${gd ? `#${hp + gd}` : ''}
b00000000 "
b1010 #
#${2 * hp}
0!
#${3 * hp}
1!
${gd ? `#${3 * hp + gd}` : ''}
b00000001 "
b0101 #
#${4 * hp}
0!
#${5 * hp}
1!
${gd ? `#${5 * hp + gd}` : ''}
${c2Val} "
bzzzz #
#${6 * hp}
0!
`;
  };

  it('matches cycle-for-cycle across different scopes, timescales, and clock periods', () => {
    const lhs = makeClockedVcd({ scope: 'top', halfPeriod: 1, timescale: '1s' });
    const rhs = makeClockedVcd({ scope: 'tb', halfPeriod: 50, timescale: '100ps' });
    const rep = diffVcd(lhs, rhs, { clock: 'clk' });
    expect(rep.ok).toBe(true);
    expect(rep.pointsCompared).toBe(3);
    expect(rep.totalMismatches).toBe(0);
    expect(rep.pairedSignals.map((p) => p.name)).toEqual(['clk', 'q', 'bus']);
  });

  it('pinpoints exact 0/1/x/z bit diffs, distinguishes x vs z in exact-4state, and honors refinement & before-next-edge', () => {
    const lhs = makeClockedVcd({ scope: 'top', halfPeriod: 5, timescale: '1ns' });
    const rhsXz = makeClockedVcd({
      scope: 'tb',
      halfPeriod: 5,
      timescale: '1ns',
      mutatedAtCycle2: 'b00xz0011',
    });

    const repExact = diffVcd(lhs, rhsXz, { clock: 'clk', semantics: 'exact-4state' });
    expect(repExact.ok).toBe(false);
    expect(repExact.totalMismatches).toBe(1);
    const m = repExact.mismatches[0];
    expect(m.signal).toBe('q');
    expect(m.cycle).toBe(2);
    expect(m.lhsBits).toBe('00000010');
    expect(m.rhsBits).toBe('00xz0011');
    expect(m.diffCaret).toBe('..^^...^');
    expect(m.differingBits).toEqual([
      { bit: 5, lhs: '0', rhs: 'x' },
      { bit: 4, lhs: '0', rhs: 'z' },
      { bit: 0, lhs: '0', rhs: '1' },
    ]);
    expect(formatVcdDiffReport(repExact)).toContain('..^^...^');

    // Gate-delayed VCD with GSR power-up 0 vs zero-delay RTL VCD with power-up X:
    // matches under `samplePhase: 'before-next-edge'` + `semantics: 'refinement'`!
    const gateVcd = makeClockedVcd({
      scope: 'mapped',
      halfPeriod: 1000,
      timescale: '1ps',
      powerUpZero: true,
      gateDelay: 340,
    });
    const repGate = diffVcd(lhs, gateVcd, {
      clock: 'clk',
      samplePhase: 'before-next-edge',
      semantics: 'refinement',
    });
    expect(repGate.ok).toBe(true);
    expect(repGate.totalMismatches).toBe(0);
  });

  it('aligns continuous timestamps across different $timescale units when alignTimescale is enabled', () => {
    const nsVcd = `$timescale 1ns $end\n$scope module a $end\n$var wire 4 ! y [3:0] $end\n$upscope $end\n$enddefinitions $end\n#0\nb0001 !\n#3\nb1100 !\n#6\n`;
    const psVcd = `$timescale 100ps $end\n$scope module b $end\n$var wire 4 ! y [3:0] $end\n$upscope $end\n$enddefinitions $end\n#0\nb0001 !\n#30\nb1100 !\n#60\n`;
    expect(diffVcd(nsVcd, psVcd, { alignTimescale: true }).ok).toBe(true);
  });
});

describe('checkVcdAssertions — SVA-style temporal properties & witness diagnostics', () => {
  const TRACE = `$timescale 1ns $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 1 " rst $end
$var wire 1 # start $end
$var wire 1 $ done $end
$var wire 8 % data [7:0] $end
$var wire 4 & oh [3:0] $end
$upscope $end
$enddefinitions $end
#0
0!
1"
0#
0$
bxxxxxxxx %
b0001 &
#5
1!
#10
0!
0"
b01001000 %
#15
1!
#20
0!
1#
b0010 &
#25
1!
#30
0!
0#
b0100 &
#35
1!
#40
0!
b1000 &
#45
1!
#50
0!
1$
b0001 &
#55
1!
#60
0!
0$
#65
1!
`;

  it('verifies one-cycle pulses, bounded ##[M:N] latency, until stability, $onehot, wildcard ==?, and cover rules', () => {
    const rep = checkVcdAssertions(
      TRACE,
      [
        'no_x_data: !$isunknown(data)',
        'onehot_fsm: $onehot(oh)',
        'start_one_pulse: $rose(start) |-> ##1 !start',
        'done_within_4: $rose(start) |-> ##[1:4] $rose(done)',
        'data_held_until_done: $rose(start) |-> $stable(data) until $rose(done)',
        "data_wildcard: data ==? 8'b0100_????",
        'never_both: never (start && done)',
        'cover_done: cover $rose(done)',
      ],
      { clock: 'clk', reset: 'rst == 1' },
    );
    expect(rep.ok).toBe(true);
    expect(rep.results.every((r) => r.passed)).toBe(true);
    expect(rep.results.find((r) => r.name === 'done_within_4')?.passCount).toBe(1);
  });

  it('reports exact trigger/fail cycles and signal witnesses when a temporal property fails', () => {
    const rep = checkVcdAssertions(
      TRACE,
      ['too_tight_latency: $rose(start) |-> ##[1:2] $rose(done)'],
      { clock: 'clk', reset: 'rst == 1' },
    );
    expect(rep.ok).toBe(false);
    const f = rep.results[0].failures[0];
    expect(f.triggerCycle).toBe(2); // #25
    expect(f.failCycle).toBe(4); // #45 (2 cycles after #25, done hasn't risen yet — rises at cycle 5 #55!)
    expect(f.witness.start.atTrigger).toContain('1');
    expect(f.witness.done.atFail).toContain('0');
    expect(formatVcdAssertionReport(rep)).toContain('FAIL');
  });
});

describe('analyzeVcdTiming — bit toggles, glitch pulses, bounces, and setup/hold violations', () => {
  it('counts Hamming bit toggles, narrow combinational pulses, and setup/hold/X-capture violations', () => {
    const vcd = `$timescale 1ps $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 1 " rst $end
$var wire 4 # d [3:0] $end
$var wire 1 $ comb $end
$upscope $end
$enddefinitions $end
#0
0!
1"
b0000 #
0$
#1000
1!
#1500
0!
0"
#1700
1$
#1780
0$
#1900
b1111 #
#2000
1!
#2050
b0011 #
#2500
0!
#3000
1!
`;
    const rep = analyzeVcdTiming(vcd, {
      clock: 'clk',
      reset: 'rst',
      setupTicks: 150,
      holdTicks: 80,
      minPulseTicks: 100,
      failOnGlitch: true,
    });
    expect(rep.ok).toBe(false);
    const dAct = rep.signals.find((s) => s.path === 'top.d')!;
    // 0000 -> 1111 (4 flips) -> 0011 (2 flips) = 6 bit toggles
    expect(dAct.bitToggles).toBe(6);
    expect(rep.summary.totalGlitches).toBe(1);
    expect(rep.glitches[0]).toMatchObject({
      kind: 'narrow-pulse',
      signal: 'top.comb',
      durationTicks: 80,
    });
    // #1900 is 100 ps before #2000 (< 150 ps setup); #2050 is 50 ps after #2000 (< 80 ps hold)
    expect(rep.summary.setupViolations).toBe(1);
    expect(rep.summary.holdViolations).toBe(1);
    expect(formatVcdTimingReport(rep)).toContain('GLITCH');
  });
});

describe('protocol decoders — UART 8N1, Valid/Ready AXI-Stream, and Cynthion USB-HS ULPI', () => {
  it('decodes 8N1 UART bytes + little-endian signed int32 words and rejects start-bit glitches', () => {
    // Build a 10-tick-per-bit UART stream transmitting 4 bytes of int32 -2513 (0xfffff62f -> 0x2f, 0xf6, 0xff, 0xff)
    const targetBytes = [0x2f, 0xf6, 0xff, 0xff];
    const T = 10;
    let time = 0;
    const lines = [
      '$timescale 1ns $end',
      '$scope module tb $end',
      '$var wire 1 ! tx $end',
      '$upscope $end',
      '$enddefinitions $end',
      '#0',
      '1!',
      // Inject a 2-tick false-start glitch at #5..#7
      '#5',
      '0!',
      '#7',
      '1!',
    ];
    time = 20;
    for (const byte of targetBytes) {
      // Start bit
      lines.push(`#${time}`, '0!');
      time += T;
      for (let b = 0; b < 8; b++) {
        const bit = (byte >>> b) & 1;
        lines.push(`#${time}`, `${bit}!`);
        time += T;
      }
      // Stop bit
      lines.push(`#${time}`, '1!');
      time += T;
    }
    lines.push(`#${time}`);
    const rep = decodeUart(lines.join('\n'), { line: 'tx', bitPeriodTicks: T });
    expect(rep.ok).toBe(true);
    expect(rep.falseStarts).toBe(1);
    expect(rep.bytes).toEqual(targetBytes);
    expect(rep.words32Signed).toEqual([-2513]);
    expect(assembleInt32Words(targetBytes)).toEqual([-2513]);
  });

  it('decodes AXI-Stream valid/ready packets under backpressure and flags stability violations', () => {
    const cleanAxis = `$timescale 1ns $end
$scope module axis $end
$var wire 1 ! clk $end
$var wire 1 " tvalid $end
$var wire 1 # tready $end
$var wire 8 $ tdata [7:0] $end
$var wire 1 % tlast $end
$upscope $end
$enddefinitions $end
#0
0!
1"
0#
b10100001 $
0%
#5
1!
#10
0!
1#
#15
1!
#20
0!
b10100010 $
1%
#25
1!
#30
0!
0"
0%
#35
1!
`;
    const okRep = decodeHandshake(cleanAxis, {
      clock: 'clk',
      valid: 'tvalid',
      ready: 'tready',
      data: 'tdata',
      last: 'tlast',
    });
    expect(okRep.ok).toBe(true);
    expect(okRep.totalStallCycles).toBe(1);
    expect(okRep.transfers.map((x) => Number(x.data))).toEqual([0xa1, 0xa2]);
    expect(okRep.packets).toHaveLength(1);
    expect(okRep.packets[0]).toHaveLength(2);

    // Mutate tdata while stalled (tvalid=1, tready=0) before #15 -> must report violation!
    const brokenAxis = cleanAxis.replace('#10\n0!\n1#', '#10\n0!\n0#\nb11111111 $');
    const badRep = decodeHandshake(brokenAxis, {
      clock: 'clk',
      valid: 'tvalid',
      ready: 'tready',
      data: 'tdata',
    });
    expect(badRep.ok).toBe(false);
    expect(badRep.violations.some((v) => v.kind === 'data-changed-under-stall')).toBe(true);
  });

  it('decodes Cynthion USB-HS ULPI TX packets, RX packets, and high-Z turnaround cycles', () => {
    const ulpiVcd = `$timescale 1ns $end
$scope module cynthion $end
$var wire 1 ! ulpi_clk $end
$var wire 8 " data [7:0] $end
$var wire 1 # dir $end
$var wire 1 $ nxt $end
$var wire 1 % stp $end
$upscope $end
$enddefinitions $end
#0
0!
0#
1$
0%
b01000011 "
#5
1!
#10
0!
b00010010 "
#15
1!
#20
0!
b00110100 "
#25
1!
#30
0!
0$
1%
b00000000 "
#35
1!
#40
0!
0%
1#
bzzzzzzzz "
#45
1!
#50
0!
1$
b11001010 "
#55
1!
#60
0!
0$
b00000000 "
#65
1!
`;
    const rep = decodeUlpi(ulpiVcd, {
      clock: 'ulpi_clk',
      data: 'data',
      dir: 'dir',
      nxt: 'nxt',
      stp: 'stp',
    });
    expect(rep.ok).toBe(true);
    expect(rep.turnaroundCycles).toBe(1);
    expect(rep.highZTurnarounds).toBe(1);
    const tx = rep.events.find((e) => e.kind === 'tx-packet');
    expect(tx).toMatchObject({ kind: 'tx-packet', pid: 0x3, payload: [0x12, 0x34] });
    const rx = rep.events.find((e) => e.kind === 'rx-packet');
    expect(rx).toMatchObject({ kind: 'rx-packet', payload: [0xca] });
  });
});

describe('owaveform-vcd CLI subcommands (diff, assert, timing, uart, handshake, ulpi)', () => {
  it('executes CLI subcommands on VCD files and returns accurate exit codes and JSON reports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owaveform-vcd-cli-'));
    try {
      const aPath = join(dir, 'a.vcd');
      const bPath = join(dir, 'b.vcd');
      const vcdA = `$timescale 1ns $end\n$scope module top $end\n$var wire 1 ! clk $end\n$var wire 8 " q [7:0] $end\n$upscope $end\n$enddefinitions $end\n#0\n0!\nb00000001 "\n#5\n1!\n#10\n0!\nb00000010 "\n#15\n1!\n`;
      const vcdB = vcdA.replace('b00000010', 'b00000011');
      writeFileSync(aPath, vcdA, 'utf8');
      writeFileSync(bPath, vcdB, 'utf8');

      const outA: string[] = [];
      expect(
        runVcdCli(['diff', aPath, aPath, '--clock', 'clk', '--json'], {
          out: (l) => outA.push(l),
          err: () => {},
        }),
      ).toBe(0);
      expect(JSON.parse(outA.join('\n')).ok).toBe(true);

      const outDiffFail: string[] = [];
      expect(
        runVcdCli(['diff', aPath, bPath, '--clock', 'clk'], {
          out: (l) => outDiffFail.push(l),
          err: () => {},
        }),
      ).toBe(1);
      expect(outDiffFail.join('\n')).toContain('MISMATCH q');

      const outAssert: string[] = [];
      expect(
        runVcdCli(['assert', aPath, '--clock', 'clk', '--rule', 'monotone: q >= 1', '--json'], {
          out: (l) => outAssert.push(l),
          err: () => {},
        }),
      ).toBe(0);
      expect(JSON.parse(outAssert.join('\n')).ok).toBe(true);

      const outTiming: string[] = [];
      expect(
        runVcdCli(['timing', aPath, '--clock', 'clk', '--json'], {
          out: (l) => outTiming.push(l),
          err: () => {},
        }),
      ).toBe(0);
      expect(JSON.parse(outTiming.join('\n')).summary.totalBitToggles).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
