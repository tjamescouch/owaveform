// Stage 4.5: memories on DP16KD block RAM (D21). The RTL is the reference
// in our kernel; Icarus referees the mapped network. The block model
// returns wrong bits when a read meets a write, so the forwarding that
// makes such reads right is under test wherever addresses collide.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  synthesize,
  optimize,
  techmap,
  emitMappedVerilog,
  emitMappedJson,
  bramInit,
  MAPPED_PRIMITIVES,
  type MappedBram,
  type MappedNetlist,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

const map = (dut: string): MappedNetlist => techmap(optimize(synthesize(elaborate(parse(dut)))));
const mappedSrc = (m: MappedNetlist): string => emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES;

/** kernel RTL == kernel mapped == Icarus mapped; returns the transcript */
function agree(dut: string, tb: string, m = map(dut)): string[] {
  const o = { maxTime: 100_000 };
  const ref = simulate(elaborate(parse(dut + '\n' + tb)), o);
  const sim = simulate(elaborate(parse(mappedSrc(m) + '\n' + tb)), o);
  expect(ref.finished).toBe(true);
  expect(sim.output).toEqual(ref.output);
  expect(sim.warnings).toEqual([]);
  if (hasIcarus()) expect(runIcarus(mappedSrc(m) + '\n' + tb)).toEqual(ref.output);
  return ref.output;
}

/** random traffic on a small address range, so reads and writes collide */
const traffic = (aw: number, w: number, span: number, steps = 400): string => `
module tb;
  reg clk, we, re; reg [${aw - 1}:0] wa, ra; reg [${w - 1}:0] d; wire [${w - 1}:0] q;
  reg [31:0] s; integer i;
  m u(.clk(clk), .we(we), .re(re), .wa(wa), .ra(ra), .d(d), .q(q));
  initial begin
    clk = 0; we = 0; re = 1; wa = 0; ra = 0; d = 0; s = 32'd2463534242;
    // fill the range first: an unwritten word is x in Icarus
    for (i = 0; i < ${span}; i = i + 1) begin
      we = 1; wa = i; d = i * 32'd2654435761; #1 clk = 1; #1 clk = 0;
    end
    for (i = 0; i < ${steps}; i = i + 1) begin
      #1 clk = 1; #1 clk = 0;
      if (i > 1) $display("%0d %h", i, q);
      s = s ^ (s << 13); s = s ^ (s >> 17); s = s ^ (s << 5);
      we = s[0]; re = s[1] | s[2]; wa = s[15:8] % ${span}; ra = s[23:16] % ${span};
      d = s * 32'd2654435761;
    end
    $finish;
  end
endmodule`;

const ram = (w: number, size: number, read: string, aw = 11): string => `
module m(input clk, input we, input re, input [${aw - 1}:0] wa, input [${aw - 1}:0] ra,
  input [${w - 1}:0] d, output reg [${w - 1}:0] q);
  reg [${w - 1}:0] mem [0:${size - 1}];
  always @(posedge clk) begin
    if (we) mem[wa] <= d;
    ${read}
  end
endmodule`;

describe('DP16KD mapping', () => {
  for (const [w, size, unit, blocks] of [
    [8, 16, 18, 1],
    [18, 1024, 18, 1],
    [32, 512, 18, 2],
    [32, 2048, 9, 4],
    [7, 1500, 9, 1],
  ] as const) {
    for (const [how, read] of [
      ['always', 'q <= mem[ra];'],
      ['with an enable', 'if (re) q <= mem[ra];'],
      ['from two addresses', 'if (re) q <= mem[ra]; else if (we) q <= mem[wa];'],
    ]) {
      it(`${size} x ${w}, read ${how}: the old word on a collision`, () => {
        const dut = ram(w, size, read);
        const m = map(dut);
        expect(m.brams.map((b) => b.unit)).toEqual(Array(blocks).fill(unit));
        expect(agree(dut, traffic(11, w, 5), m).length).toBe(398);
      });
    }
  }

  it('without the forwarding, the same traffic fails', () => {
    const dut = ram(8, 16, 'q <= mem[ra];');
    const m = map(dut);
    // the hit flop picks the waiting write; never hitting leaves the block
    const direct = { ...m, luts: m.luts.map((l) => ({ ...l, ins: [...l.ins] })) };
    const outs = new Set(m.portBits.get('q'));
    for (const l of direct.luts) if (outs.has(l.out)) l.ins[2] = 0;
    const tb = traffic(11, 8, 5);
    const good = agree(dut, tb, m);
    const bad = simulate(elaborate(parse(mappedSrc(direct) + tb)), { maxTime: 100_000 }).output;
    expect(bad.length).toBe(good.length);
    expect(bad).not.toEqual(good);
  });

  it('an address past the array reads 0 and writes nothing', () => {
    const dut = ram(8, 10, 'q <= mem[ra];', 5);
    const tb = `module tb; reg clk, we; reg [4:0] wa, ra; reg [7:0] d; wire [7:0] q; integer i;
      m u(.clk(clk), .we(we), .re(1'b1), .wa(wa), .ra(ra), .d(d), .q(q));
      initial begin clk = 0;
        for (i = 0; i < 32; i = i + 1) begin
          we = 1; wa = i; ra = 0; d = 8'd100 + i; #1 clk = 1; #1 clk = 0; end
        we = 0;
        for (i = 0; i < 32; i = i + 1) begin
          ra = i; #1 clk = 1; #1 $display("%0d", q); clk = 0; end
        $finish; end endmodule`;
    expect(agree(dut, tb)).toEqual(
      Array.from({ length: 32 }, (_, i) => String(i < 10 ? 100 + i : 0)),
    );
  });

  it('a ROM keeps its contents, sign and base, and costs no logic', () => {
    const dut = `module m(input clk, input [2:0] a, output reg signed [31:0] q);
      reg signed [19:0] rom [0:7];
      always @(posedge clk) q <= rom[a];
      initial begin rom[0] = -20'sd1; rom[1] = 20'sd2; rom[3] = -20'sd524288;
        rom[7] = 20'sd524287; end
    endmodule`;
    const tb = `module tb; reg clk; reg [2:0] a; wire signed [31:0] q; integer i;
      m u(.clk(clk), .a(a), .q(q));
      initial begin clk = 0;
        for (i = 0; i < 8; i = i + 1) begin a = i; #1 clk = 1; #1 $display("%0d", q); clk = 0; end
        $finish; end endmodule`;
    expect(agree(dut, tb)).toEqual(['-1', '2', '0', '-524288', '0', '0', '0', '524287']);
    const m = map(dut);
    expect(m.brams.length).toBe(2);
    expect(m.ffs.length).toBe(0);
    // rom[4:7] with a base: the same words through a shifted address
    const based = dut.replace('[0:7]', '[4:11]').replace('rom[a]', 'rom[a + 4]');
    const shifted = based.replace(/rom\[(\d)\] =/g, (_, k) => `rom[${Number(k) + 4}] =`);
    expect(agree(shifted, tb)).toEqual(agree(dut, tb));
  });

  it('a write in an async-reset process waits for the reset to clear', () => {
    const dut = `module m(input clk, input rst_n, input [3:0] a, output reg [7:0] q,
        output reg [7:0] n);
      reg [7:0] mem [0:15];
      always @(posedge clk or negedge rst_n)
        if (!rst_n) n <= 0; else begin n <= n + 1; mem[a] <= n + 8'd7; end
      always @(posedge clk) q <= mem[a];
    endmodule`;
    const tb = `module tb; reg clk, rst_n; reg [3:0] a; wire [7:0] q, n; integer i;
      m u(.clk(clk), .rst_n(rst_n), .a(a), .q(q), .n(n));
      initial begin clk = 0; rst_n = 0; a = 0; #1 rst_n = 1;
        for (i = 0; i < 60; i = i + 1) begin
          a = i % 3; rst_n = (i % 11 != 10); #1 clk = 1; #1;
          if (i > 4) $display("%0d %0d", q, n); clk = 0; end
        $finish; end endmodule`;
    agree(dut, tb);
  });

  describe('refusals name the memory and the reason', () => {
    const body = (decl: string, stmts: string): string => `module m(input clk, input clk2,
      input rst, input we, input [3:0] a, input [3:0] b, input [7:0] d, output reg [7:0] q);
      reg [7:0] mem [0:15]; reg [7:0] other [0:15]; ${decl} ${stmts} endmodule`;
    const at = 'always @(posedge clk)';
    const cases: [string, string, RegExp][] = [
      [
        'an asynchronous read into logic',
        body('', `${at} q <= mem[a] + 8'd1;`),
        /'mem' is read asynchronously.*would add a cycle/,
      ],
      [
        'an asynchronous read as another address',
        body('', `${at} q <= mem[other[a]];`),
        /'other' is read asynchronously/,
      ],
      [
        'a reset on the read register',
        body('', `${at} if (rst) q <= 0; else q <= mem[a];`),
        /'q' reads memory 'mem' on some clocks and loads another value/,
      ],
      [
        'an async reset on the read register',
        body('', `always @(posedge clk or posedge rst) if (rst) q <= 0; else q <= mem[a];`),
        /asynchronous reset/,
      ],
      [
        'two write statements',
        body('', `${at} begin mem[a] <= d; if (we) mem[b] <= d; q <= mem[a]; end`),
        /2 write statements/,
      ],
      [
        'two clocks',
        body('', `${at} q <= mem[a]; always @(posedge clk2) if (we) mem[b] <= d;`),
        /posedge clk but it is written on posedge clk2/,
      ],
      [
        'two memories in one register',
        body('', `${at} if (we) q <= mem[a]; else q <= other[a];`),
        /also memory/,
      ],
      ['too many words', ram(8, 4096, 'q <= mem[ra];', 12), /4096 words.*at most 2048/],
    ];
    for (const [name, dut, why] of cases) it(name, () => expect(() => map(dut)).toThrow(why));
    it('a continuous read into an output port', () => {
      const dut = `module m(input clk, input [3:0] a, output [7:0] y);
        reg [7:0] mem [0:15]; assign y = mem[a];
        always @(posedge clk) mem[a] <= a; endmodule`;
      expect(() => map(dut)).toThrow(/'mem' is read asynchronously/);
    });
  });

  it('contents and pins match what yosys emits for the same ROM', () => {
    // yosys 0.x synth_ecp5 on a 1024x16 ROM holding 0001, 8002, 4100:
    // INITVAL_00 ends in three 20-bit fields
    const r = { unit: 18, init: [0x0001, 0x8002, 0x4100] } as unknown as MappedBram;
    expect(bramInit(r).INITVAL_00.slice(-60)).toBe(
      '00000100000100000000' + '00001000000000000010' + '00000000000000000001',
    );
    const nine = { unit: 9, init: [0x001, 0x1ff, 0x002] } as unknown as MappedBram;
    expect(bramInit(nine).INITVAL_00.slice(-40)).toBe(
      '00000000000000000010' + '00111111111000000001',
    );
    const m = map(ram(18, 1024, 'if (re) q <= mem[ra];', 10));
    const c = JSON.parse(emitMappedJson(m)).modules.m.cells.ram0;
    const b = m.brams[0];
    expect(c.type).toBe('DP16KD');
    expect([0, 1, 2, 3].map((i) => c.connections[`ADA${i}`][0])).toEqual(['1', '1', '0', '0']);
    b.wa.forEach((id, i) => expect(c.connections[`ADA${i + 4}`]).toEqual([id]));
    b.ra.forEach((id, i) => expect(c.connections[`ADB${i + 4}`]).toEqual([id]));
    b.di.forEach((id, i) => expect(c.connections[`DIA${i}`]).toEqual([id]));
    b.do.forEach((id, i) => expect(c.connections[`DOB${i}`]).toEqual([id]));
    expect(c.connections.WEA).toEqual([b.we]);
    expect(c.connections.CEB).toEqual([b.re]);
    expect(Object.keys(c.parameters).filter((k) => k.startsWith('INITVAL_')).length).toBe(64);
  });

  it.runIf(process.env.NEXTPNR_ECP5)(
    'nextpnr-ecp5 places and routes the blocks',
    () => {
      const m = map(ram(8, 1500, 'q <= mem[ra];'));
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-pnr-'));
      try {
        writeFileSync(join(dir, 'm.json'), emitMappedJson(m));
        const args =
          '--25k --package CABGA256 --lpf-allow-unconstrained --json m.json --textcfg m.cfg';
        execFileSync(process.env.NEXTPNR_ECP5!, args.split(' '), { cwd: dir, stdio: 'pipe' });
        expect(readFileSync(join(dir, 'm.cfg'), 'utf8')).toMatch(/EBR\d+\.MODE DP16KD/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
