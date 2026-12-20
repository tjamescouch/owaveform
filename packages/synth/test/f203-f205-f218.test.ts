import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import {
  analyzeTiming,
  emitMappedVerilog,
  emitVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  synthesize,
  SynthError,
  techmap,
} from '../src/index.js';

describe('Synthesis builder fixes: F203, F205, F218', () => {
  it('refuses taskcall, repeat, and while inside clocked edge processes by name (F203)', () => {
    const taskSrc = `
      module m_task(input clk, input d, output reg q);
        task set_q; input x; begin q <= x; end endtask
        always @(posedge clk) set_q(d);
      endmodule
    `;
    expect(() => synthesize(elaborate(parse(taskSrc)))).toThrow(SynthError);
    expect(() => synthesize(elaborate(parse(taskSrc)))).toThrow(/task call/i);

    const repeatSrc = `
      module m_rep(input clk, output reg [3:0] q);
        always @(posedge clk) repeat (2) q <= q + 4'd1;
      endmodule
    `;
    expect(() => synthesize(elaborate(parse(repeatSrc)))).toThrow(SynthError);
    expect(() => synthesize(elaborate(parse(repeatSrc)))).toThrow(/repeat loop/i);

    const whileSrc = `
      module m_while(input clk, input c, output reg q);
        always @(posedge clk) while (c) q <= 1'b1;
      endmodule
    `;
    expect(() => synthesize(elaborate(parse(whileSrc)))).toThrow(SynthError);
    expect(() => synthesize(elaborate(parse(whileSrc)))).toThrow(/while loop/i);
  });

  it('keeps the exponent of ** self-determined instead of truncating it to context width (F205)', () => {
    const dut = `
      module pow2(input [1:0] a, output [1:0] y);
        assign y = a ** 4;
      endmodule
    `;
    const tb = `
      module tb;
        reg [1:0] a;
        wire [1:0] y;
        pow2 u (.a(a), .y(y));
        integer i;
        initial begin
          for (i = 0; i < 4; i = i + 1) begin
            a = i[1:0];
            #1 $display("%0d -> %0d", a, y);
          end
          $finish;
        end
      endmodule
    `;
    const nl = synthesize(elaborate(parse(dut), 'pow2'));
    const opt = optimize(nl);
    const refOut = simulate(elaborate(parse(dut + tb), 'tb')).output;
    expect(refOut).toEqual(['0 -> 0', '1 -> 1', '2 -> 0', '3 -> 1']);

    const rawSrc = emitVerilog(nl) + '\n' + tb;
    const optSrc = emitVerilog(opt) + '\n' + tb;
    expect(simulate(elaborate(parse(rawSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(optSrc), 'tb')).output).toEqual(refOut);
    if (hasIcarus()) {
      expect(runIcarus(dut + tb)).toEqual(refOut);
      expect(runIcarus(rawSrc)).toEqual(refOut);
      expect(runIcarus(optSrc)).toEqual(refOut);
    }

    // Constant base + exponent also folds cleanly at narrow output width
    const folded = optimize(
      synthesize(
        elaborate(
          parse(`
            module pow_const(output [1:0] y);
              assign y = 2'd2 ** 4;
            endmodule
          `),
        ),
      ),
    );
    expect(
      simulate(
        elaborate(
          parse(
            emitVerilog(folded) +
              `\nmodule tb; wire [1:0] y; pow_const u(.y(y)); initial begin #1 $display("%0d", y); $finish; end endmodule`,
          ),
          'tb',
        ),
      ).output,
    ).toEqual(['0']);
  });

  it('synthesizes, techmaps, and matches Icarus 13.0 on generate-loop ripple carries and Gray-to-binary vectors (F218)', () => {
    const dut = `
      module fa(input a, input b, input ci, output s, output co);
        assign s = a ^ b ^ ci;
        assign co = (a & b) | (ci & (a ^ b));
      endmodule

      module ripple_and_gray(
        input [3:0] a,
        input [3:0] b,
        input [7:0] g,
        output [3:0] s,
        output co,
        output [7:0] bin
      );
        wire [4:0] c;
        assign c[0] = 1'b0;
        genvar i;
        generate
          for (i = 0; i < 4; i = i + 1) begin : stage
            fa f (.a(a[i]), .b(b[i]), .ci(c[i]), .s(s[i]), .co(c[i+1]));
          end
        endgenerate
        assign co = c[4];

        // Gray-to-binary cascade through a single vector
        assign bin = g ^ {1'b0, bin[7:1]};
      endmodule
    `;
    const tb = `
      module tb;
        reg [3:0] a, b;
        reg [7:0] g;
        wire [3:0] s;
        wire co;
        wire [7:0] bin;
        ripple_and_gray uut (.a(a), .b(b), .g(g), .s(s), .co(co), .bin(bin));
        integer k;
        initial begin
          for (k = 0; k < 256; k = k + 1) begin
            a = k[3:0];
            b = k[7:4];
            g = k[7:0] ^ (k[7:0] >> 1);
            #1 $display("%0d %0d %0d %0d", k, co, s, bin);
          end
          $finish;
        end
      endmodule
    `;

    const design = elaborate(parse(dut), 'ripple_and_gray');
    const raw = synthesize(design);
    const opt = optimize(raw);
    const mapped = techmap(opt);
    expect(analyzeTiming(mapped).resources.luts).toBeGreaterThan(0);

    const refOut = simulate(elaborate(parse(dut + tb), 'tb')).output;
    const rawSrc = emitVerilog(raw) + '\n' + tb;
    const optSrc = emitVerilog(opt) + '\n' + tb;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + tb;

    expect(simulate(elaborate(parse(rawSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(optSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(mapSrc), 'tb')).output).toEqual(refOut);
    if (hasIcarus()) {
      expect(runIcarus(dut + tb)).toEqual(refOut);
      expect(runIcarus(optSrc)).toEqual(refOut);
      expect(runIcarus(mapSrc)).toEqual(refOut);
    }

    // Genuine bit-level cycles are still caught loudly
    expect(() =>
      synthesize(
        elaborate(
          parse(`
            module real_bit_loop(input a, output [1:0] y);
              wire [1:0] c;
              assign c[0] = c[1] ^ a;
              assign c[1] = c[0];
              assign y = c;
            endmodule
          `),
        ),
      ),
    ).toThrow(/combinational loop detected through 'c'/);

    expect(() =>
      synthesize(
        elaborate(
          parse(`
            module rot_loop(input [3:0] g, output [3:0] b);
              assign b = g ^ {b[2:0], b[3]};
            endmodule
          `),
        ),
      ),
    ).toThrow(/combinational loop detected through 'b'/);
  });
});
