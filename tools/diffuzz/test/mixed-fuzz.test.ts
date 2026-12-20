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

    it('matches Icarus on $display shift-mode and constant-condition ternary edge cases (G0.2)', () => {
      const src = `
      module tb;
        localparam signed P0 = (1099511627775 + 1099511627775);
        localparam P1 = (1 - 'd5000000000);
        localparam [35:0] Q1 = ((-1) - 255);
        localparam P2 = 1;
        reg signed [23:0] w8 = 24'sd3;
        reg [23:0] w11;
        reg [47:0] r0 = 48'd1;
        reg [32:0] r0w = 33'd0;
        reg signed [23:0] r1 = 24'sd7;
        reg [63:0] w1 = 64'd5;
        reg [63:0] i0 = 64'd9;
        reg [7:0] w2 = 8'd5;
        initial begin
          // UPSIZE preserved across shifts without inflating inner width
          $display("u1=%b", ((~^(w11 + 3000000000)) >>> 0));
          $display("u2=%b", ((~^(w11 + 3000000000)) << 0));
          $display("u3=%b", (r0w * ((!(Q1 + 3000000000)) <<< 14)));
          // Right-shift does not carry LOSSLESS upward into outer EXPAND
          $display("r1=%b", (w8 + ((2147483647 >>> 26) + 1000000)));
          $display("r2=%b", (w8 + ((3000000000 >>> 26) + 1000000)));
          $display("r3=%b", (w8 + ((126598896117 >>> 2) + 1000000)));
          $display("r4=%b", (w8 + ((w8 >>> 2) + 2147483647)));
          $display("r5=%b", (w8 + (2147483647 >>> 26)));
          // Constant-condition ternaries: SIZED keeps full width/sign, LOSSLESS folds & trims
          $display("t1=%d|%b", (P2 ? 8'sh53 : r1), (P2 ? 8'sh53 : r1));
          $display("t2=%d|%b", (1'b1 ? 8'shff : w8), (1'b1 ? 8'shff : w8));
          $display("t3=%d|%b", (1'b1 ? 8'shff : w11), (1'b1 ? 8'shff : w11));
          $display("t4=%d|%b", (1'b1 ? 8'sh53 : (w1 + 3000000000)), (1'b1 ? 8'sh53 : (w1 + 3000000000)));
          $display("t5=%d|%b", ((40'hc5b6a25a0c ? 40'sh0aef4d7805 : r0) * 126598896117), ((40'hc5b6a25a0c ? 40'sh0aef4d7805 : r0) * 126598896117));
          $display("t6=%d|%b", (1'b1 ? $signed('hffff_ffff) : (i0[42:14] * 40'shdb26d72d29)), (1'b1 ? $signed('hffff_ffff) : (i0[42:14] * 40'shdb26d72d29)));
          $display("t7=%d|%b", (126598896117 ? 3000000000 : w1), (126598896117 ? 3000000000 : w1));
          $display("t8=%d|%b", (16'sh6038 ? P0 : (P1 * w2[6:1])), (16'sh6038 ? P0 : (P1 * w2[6:1])));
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
