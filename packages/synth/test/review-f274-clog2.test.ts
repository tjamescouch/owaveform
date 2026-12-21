// Review fix F274: synthesis of `$clog2(arg)` must elaborate `arg` with its own
// signedness (`selfSigned(e.args[0], ctx)`) before comparing unsigned thresholds,
// so narrower signed operands sign-extend inside a wider signed expression just
// as they do in simulation and Icarus 13.0.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import {
  emitMappedVerilog,
  emitVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  synthesize,
  techmap,
} from '../src/index.js';

describe('review fix F274: synthesis of $clog2 on signed arguments', () => {
  it('agrees with simulation and Icarus 13.0 across synthesize, optimize, and techmap when $clog2 has signed operands', () => {
    const dut = `
      module dut(
        input  logic signed [7:0]  a,
        input  logic signed [15:0] b,
        input  logic signed [39:0] wide_s,
        output logic [5:0]         y_or,
        output logic [5:0]         y_a,
        output logic [6:0]         y_wide
      );
        assign y_or   = 6'($clog2(a | b));
        assign y_a    = 6'($clog2(a));
        assign y_wide = 7'($clog2(a + wide_s));
      endmodule
    `;

    const tb = `
      module tb;
        logic signed [7:0]  a;
        logic signed [15:0] b;
        logic signed [39:0] wide_s;
        logic [5:0] y_or, y_a;
        logic [6:0] y_wide;

        dut uut (
          .a(a),
          .b(b),
          .wide_s(wide_s),
          .y_or(y_or),
          .y_a(y_a),
          .y_wide(y_wide)
        );

        integer k;
        initial begin
          a = -8'sd1; b = 16'sd0; wide_s = 40'sd0;
          #1 $display("neg1: or=%0d a=%0d wide=%0d", y_or, y_a, y_wide);

          a = -8'sd128; b = 16'sd3; wide_s = 40'sd100;
          #1 $display("neg128: or=%0d a=%0d wide=%0d", y_or, y_a, y_wide);

          for (k = 0; k < 20; k = k + 1) begin
            a = $signed((k * 19 - 90) & 8'hff);
            b = $signed((k * 257 - 1500) & 16'hffff);
            wide_s = $signed(40'(k * 17 - 120));
            #1 $display("%0d: or=%0d a=%0d wide=%0d", k, y_or, y_a, y_wide);
          end
          $finish;
        end
      endmodule
    `;

    const design = elaborate(parse(dut), 'dut');
    const raw = synthesize(design);
    const opt = optimize(raw);
    const mapped = techmap(opt);

    const refCompiled = simulate(elaborate(parse(dut + '\n' + tb), 'tb')).output;
    const refInterp = simulate(elaborate(parse(dut + '\n' + tb), 'tb'), {
      interpret: true,
    }).output;
    expect(refInterp).toEqual(refCompiled);
    expect(refCompiled[0]).toBe('neg1: or=16 a=8 wide=40');

    const rawSrc = emitVerilog(raw) + '\n' + tb;
    const optSrc = emitVerilog(opt) + '\n' + tb;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + tb;

    expect(simulate(elaborate(parse(rawSrc), 'tb')).output).toEqual(refCompiled);
    expect(simulate(elaborate(parse(optSrc), 'tb')).output).toEqual(refCompiled);
    expect(simulate(elaborate(parse(mapSrc), 'tb')).output).toEqual(refCompiled);

    if (hasIcarus()) {
      expect(runIcarus(dut + '\n' + tb, '-g2012')).toEqual(refCompiled);
      expect(runIcarus(optSrc, '-g2012')).toEqual(refCompiled);
      expect(runIcarus(mapSrc, '-g2012')).toEqual(refCompiled);
    }
  });
});
