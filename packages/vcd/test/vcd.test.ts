import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VcdParser, parseVcd, writeVcd } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));

const QUIRKY = `$date  today $end
$version   handwritten \r\n $end
$timescale
   10ps
$end
$scope module top $end
$var wire 1 ! clk $end
$var wire 8 " bus [7:0] $end
$var reg 1 %& weird $end
$scope module u0 $end
$var wire 1 ! clk_alias $end
$var real 64 r temp $end
$var wire 48 W wide [47:0] $end
$upscope $end
$upscope $end
$enddefinitions $end
#0
$dumpvars
0!
bx0z1 "
1%&
r1.25 r
b101010101010101010101010101010101010101010101010 W
$end
#5
1!
b1010 "
#5
0%&
#12
0!
bZ "
r2.5 r
#20
`;

describe('VCD reader', () => {
  it('parses header metadata and vars with scopes', () => {
    const doc = parseVcd(QUIRKY);
    expect(doc.date).toBe('today');
    expect(doc.timescale).toEqual({ value: 10, unit: 'ps' });
    expect(doc.vars.map((v) => v.path)).toEqual([
      'top.clk',
      'top.bus',
      'top.weird',
      'top.u0.clk_alias',
      'top.u0.temp',
      'top.u0.wide',
    ]);
    expect(doc.vars[1].width).toBe(8);
    expect(doc.endTime).toBe(20);
  });

  it('builds change lists, preserving x/z in the xmask and flagging sawXZ', () => {
    const doc = parseVcd(QUIRKY);
    // bus: x0z1 left-extends to xxxxx0z1 at t0; defined 0b1010 at t5;
    // Z left-extends to all-z at t12
    expect(doc.changes.get('top.bus')).toEqual([
      [0, 1, 0xfa],
      [5, 10],
      [12, 0, 0xff],
    ]);
    expect(doc.sawXZ.has('top.bus')).toBe(true);
    expect(doc.changes.get('top.clk')).toEqual([
      [0, 0],
      [5, 1],
      [12, 0],
    ]);
    expect(doc.sawXZ.has('top.clk')).toBe(false);
  });

  it('fans changes out to alias ids and multi-char ids', () => {
    const doc = parseVcd(QUIRKY);
    expect(doc.changes.get('top.u0.clk_alias')).toEqual(doc.changes.get('top.clk'));
    expect(doc.changes.get('top.weird')).toEqual([
      [0, 1],
      [5, 0],
    ]);
  });

  it('preserves full >32-bit vectors (low32 + wideVal) and flags only >4096-bit vectors as truncated', () => {
    const doc = parseVcd(QUIRKY);
    expect(doc.truncated.has('top.u0.wide')).toBe(false);
    const entry = doc.changes.get('top.u0.wide')![0];
    expect(entry[1]).toBe(0b10101010101010101010101010101010 >>> 0);
    expect(entry[3]).toBe('0xaaaaaaaaaaaa');
    expect(() => JSON.stringify(Object.fromEntries(doc.changes))).not.toThrow();

    const huge = parseVcd(
      `$scope module top $end\n$var wire 5000 H huge [4999:0] $end\n$upscope $end\n$enddefinitions $end\n#0\nb1 H\n`,
    );
    expect(huge.truncated.has('top.huge')).toBe(true);
  });

  it('round-trips 64-bit vectors with upper-word transitions and x bits through writeVcd -> parseVcd', () => {
    const signals = [{ name: 'acc', width: 64 }];
    const expectedParsed = [
      [0, 0xcafebabe, 0, '0xdeadbeefcafebabe'],
      [5, 0xcafebabe, 0, '0x1234567cafebabe'],
      [10, 0, 0, '0x0', '0xffff000000000000'],
    ];
    const changes = new Map([
      [
        'acc',
        [
          [0, 0xcafebabe, 0, 0xdeadbeef_cafebaben],
          [5, 0xcafebabe, 0, 0x01234567_cafebaben],
          [10, 0, 0, 0x00000000_00000000n, 0xffff0000_00000000n],
        ] as [number, number, number?, (string | bigint)?, (string | bigint)?][],
      ],
    ]);
    const text = writeVcd({ signals, changes, endTime: 15 });
    const doc = parseVcd(text);
    expect(doc.truncated.size).toBe(0);
    expect(doc.sawXZ.has('top.acc')).toBe(true);
    expect(doc.changes.get('top.acc')).toEqual(expectedParsed);
    // Re-emitting from JSON-round-tripped hex strings produces identical VCD
    const jsonRoundTrip = JSON.parse(JSON.stringify(doc.changes.get('top.acc')));
    expect(writeVcd({ signals, changes: new Map([['acc', jsonRoundTrip]]), endTime: 15 })).toBe(
      text,
    );
  });

  it('skips real-valued vars without desync', () => {
    const doc = parseVcd(QUIRKY);
    expect(doc.changes.has('top.u0.temp')).toBe(false);
  });

  it('produces identical results streamed in tiny chunks', () => {
    const whole = parseVcd(QUIRKY);
    const p = new VcdParser();
    for (let i = 0; i < QUIRKY.length; i += 7) p.push(QUIRKY.slice(i, i + 7));
    const doc = p.end();
    expect([...doc.changes.entries()]).toEqual([...whole.changes.entries()]);
    expect(doc.endTime).toBe(whole.endTime);
    expect(doc.vars).toEqual(whole.vars);
  });

  it('handles id codes that look like directives ($, $$)', () => {
    const doc = parseVcd(
      `$scope module t $end
$var reg 8 $ a [7:0] $end
$var wire 1 $$ b $end
$upscope $end
$enddefinitions $end
#0
b101 $
1$$
#4
b110 $
0$$
`,
    );
    expect(doc.changes.get('t.a')).toEqual([
      [0, 5],
      [4, 6],
    ]);
    expect(doc.changes.get('t.b')).toEqual([
      [0, 1],
      [4, 0],
    ]);
  });

  it('clamps non-monotonic timestamps with a warning', () => {
    const doc = parseVcd(
      `$scope module t $end\n$var wire 1 ! a $end\n$upscope $end\n$enddefinitions $end\n#5\n1!\n#3\n0!\n`,
    );
    // both changes land at the clamped time and coalesce to the final value
    expect(doc.changes.get('t.a')).toEqual([[5, 0]]);
    expect(doc.warnings.some((w) => w.includes('non-monotonic'))).toBe(true);
  });

  it('parses a real Icarus Verilog dump (aliases, mid-body comments)', () => {
    const text = readFileSync(join(here, 'fixtures-icarus-counter.vcd'), 'utf8');
    const doc = parseVcd(text);
    expect(doc.version).toContain('Icarus');
    const q = doc.changes.get('tb.dut.q')!;
    expect(q).toBeDefined();
    // aliases share one change list
    expect(doc.changes.get('tb.q')).toEqual(q);
    // counter increments by 1 per posedge after reset release at t=4
    const after = q.filter(([t]) => t > 4);
    for (let i = 1; i < after.length; i++) expect(after[i][1]).toBe(after[i - 1][1] + 1);
    // tick asserts exactly when q[3:0]==15
    const tick = doc.changes.get('tb.dut.tick')!;
    const valueAt = (list: [number, number][], t: number) => {
      let v = 0;
      for (const [ct, cv] of list) {
        if (ct > t) break;
        v = cv;
      }
      return v;
    };
    for (const [t] of q) expect(valueAt(tick, t)).toBe((valueAt(q, t) & 0xf) === 15 ? 1 : 0);
  });
});

describe('VCD writer', () => {
  it('round-trips change lists through write -> parse', () => {
    const signals = [
      { name: 'clk', width: 1 },
      { name: 'count', width: 8 },
      { name: 'u0.q', width: 4 },
    ];
    const changes = new Map<string, [number, number][]>([
      [
        'clk',
        [
          [0, 0],
          [1, 1],
          [2, 0],
          [3, 1],
        ],
      ],
      [
        'count',
        [
          [0, 0],
          [1, 200],
          [3, 201],
        ],
      ],
      [
        'u0.q',
        [
          [1, 9],
          [3, 12],
        ],
      ],
    ]);
    const text = writeVcd({ signals, changes, endTime: 10, timescale: '1ns' });
    const doc = parseVcd(text);
    expect(doc.timescale).toEqual({ value: 1, unit: 'ns' });
    expect(doc.endTime).toBe(10);
    expect(doc.changes.get('top.clk')).toEqual(changes.get('clk'));
    expect(doc.changes.get('top.count')).toEqual(changes.get('count'));
    // signals with no t=0 entry get an explicit 0 baseline from $dumpvars
    expect(doc.changes.get('top.u0.q')).toEqual([[0, 0], ...changes.get('u0.q')!]);
  });

  it('writes the declared range of a vector that does not start at 0', () => {
    const signals = [
      { name: 'q', width: 8, lsb: 1 },
      { name: 'd', width: 8 },
    ];
    const text = writeVcd({ signals, changes: new Map(), endTime: 1 });
    expect(text).toMatch(/ q \[8:1\] \$end/);
    expect(text).toMatch(/ d \[7:0\] \$end/);
  });

  it('streams through onChunk identically', () => {
    const signals = [{ name: 'a', width: 1 }];
    const changes = new Map<string, [number, number][]>([
      [
        'a',
        [
          [0, 1],
          [4, 0],
        ],
      ],
    ]);
    const chunks: string[] = [];
    writeVcd({ signals, changes, endTime: 5, onChunk: (c) => chunks.push(c) });
    const whole = writeVcd({ signals, changes, endTime: 5 });
    expect(chunks.join('')).toBe(whole);
  });
});
