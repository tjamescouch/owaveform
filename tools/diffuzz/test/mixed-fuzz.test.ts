import { describe, expect, it } from 'vitest';
import { generateMixed } from '../src/gen-mixed.js';
import { runIcarusLines, runOursLines } from '../src/gen-params.js';
import { assertIcarusVersion, hasIcarus, runMixedCase } from '../src/run.js';

describe('Icarus oracle version guard (G0.1)', () => {
  it('accepts pinned Icarus 13.0 and rejects other versions naming 13.0', () => {
    expect(assertIcarusVersion('Icarus Verilog version 13.0 (stable) (v13_0)\n')).toBe('13.0');
    expect(() => assertIcarusVersion('Icarus Verilog version 12.0 (stable) ()\n')).toThrow(/13\.0/);
  });
});

describe.skipIf(!hasIcarus())(
  'mixed runtime-signal + large-constant fuzzer gate (D24, Phase 3)',
  () => {
    it('reads unsized signed based literal with MSB set as 255 (Icarus 13.0 / LRM, G0.1)', () => {
      const src = `
      module tb;
        localparam P1 = $signed(2147483648 + 'shff);
        localparam P2 = $signed(2147483648 + 'sh0ff);
        initial begin
          $display("lits=%0d %0d", 'shff, 'sh0ff);
          $display("params=%h %h", P1, P2);
          $finish;
        end
      endmodule
    `;
      const want = runIcarusLines(src);
      expect(want).toEqual(['lits=255 255', 'params=0800000ff 0800000ff']);
      expect(runOursLines(src, false)).toEqual(want);
      expect(runOursLines(src, true)).toEqual(want);
    });

    it('matches Icarus on directed runtime-signal + large-constant edge cases (both compiled and interpreted)', () => {
      const src = `
      module tb;
        reg [7:0] u8 = 8'd10;
        reg signed [7:0] s8 = -8'sd10;
        reg [26:0] u27 = 27'd0;
        localparam OFF = -2000000000;
        localparam BIG = 3000000000;
        localparam signed P3 = $signed(1073741823 - 2000000000);

        wire [63:0] w1 = ((u8 + 3000000000) << 35) >> 35;
        wire [31:0] w2 = ((u8 + 3000000000) << 35) >> 35;
        wire [63:0] w3 = u8 + OFF;
        wire [63:0] w4 = u8 * 1000000000;
        wire [63:0] w5 = $signed((u8 + 3000000000) << 5);
        wire c1 = (u8 + 3000000000) == 3000000010;
        wire c2 = (s8 + 3000000000) == 2999999990;
        wire c3 = ((P3 << 20) >= 32'hd601c3f2);
        wire c4 = ((u8 + 4294967296) <<< 7) ? 1'b1 : 1'b0;

        initial begin
          #1;
          $display("w=%h %h %h %0d %0d", w1, w2, w3, w4, w5);
          $display("c=%0d %0d %0d %0d", c1, c2, c3, c4);
          $display("r=%0d %0d", u27 - (~&(s8 + 'h1_0000_0000)), u27 - (~&(u8 + 'h1_0000_0000)));
          $finish;
        end
      endmodule
    `;
      const want = runIcarusLines(src);
      expect(runOursLines(src, false)).toEqual(want);
      expect(runOursLines(src, true)).toEqual(want);
    });

    it('matches Icarus across 100 fuzzed mixed runtime-signal + large-constant designs', () => {
      for (let i = 0; i < 100; i++) {
        const seed = (90_001 + i * 2654435761) >>> 0;
        const diff = runMixedCase(seed);
        if (diff) {
          throw new Error(
            `mixed signal + large-const fuzzer mismatch on seed ${seed}:\n${diff}\n${generateMixed(seed)}`,
          );
        }
      }
    });
  },
);
