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

describe('SystemVerilog Tier 1: synthesis round-trip & techmap equivalence', () => {
  it('synthesizes and techmaps SV integer types, typed/type parameters, static casts, $bits, and constant/runtime $clog2', () => {
    const dut = `
      module sv_datapath #(
        parameter int W = 8,
        parameter byte unsigned BIAS = 250,
        parameter type T = logic signed [11:0]
      ) (
        input  logic [W-1:0] a,
        input  byte          b,
        output T             y,
        output logic [5:0]   lg
      );
        localparam int ADDR_W = $clog2(W * 4);
        localparam int TB     = $bits(T);
        assign y  = T'(signed'(a)) + T'(b) + T'(6'(BIAS)) + T'(ADDR_W + TB);
        assign lg = 6'($clog2(a));
      endmodule : sv_datapath
    `;

    const tb = `
      module tb;
        logic [7:0] a;
        byte b;
        logic signed [11:0] y;
        logic [5:0] lg;
        sv_datapath uut (.a(a), .b(b), .y(y), .lg(lg));
        integer k;
        initial begin
          for (k = 0; k < 32; k = k + 1) begin
            a = (k * 9) & 8'hff;
            b = byte'(k * 7 - 50);
            #1 $display("%0d: y=%0d lg=%0d", k, y, lg);
          end
          $finish;
        end
      endmodule
    `;

    const design = elaborate(parse(dut), 'sv_datapath');
    const raw = synthesize(design);
    const opt = optimize(raw);
    const mapped = techmap(opt);

    const refOut = simulate(elaborate(parse(dut + '\n' + tb), 'tb')).output;
    expect(refOut.length).toBe(32);

    const rawSrc = emitVerilog(raw) + '\n' + tb;
    const optSrc = emitVerilog(opt) + '\n' + tb;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + tb;

    expect(simulate(elaborate(parse(rawSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(optSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(mapSrc), 'tb')).output).toEqual(refOut);

    if (hasIcarus()) {
      expect(runIcarus(dut + '\n' + tb, '-g2012')).toEqual(refOut);
      expect(runIcarus(optSrc, '-g2012')).toEqual(refOut);
      expect(runIcarus(mapSrc, '-g2012')).toEqual(refOut);
    }
  });
});
