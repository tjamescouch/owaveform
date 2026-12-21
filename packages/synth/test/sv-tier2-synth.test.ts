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
  SynthError,
  techmap,
} from '../src/index.js';

describe('SystemVerilog Tier 2: synthesis round-trip & techmap equivalence', () => {
  it('synthesizes and techmaps wildcard equality (==? / !=?) and .port / .* port connections', () => {
    const dut = `
      module decode_leaf(
        input  logic [7:0] opcode,
        input  byte        tag2s,
        output logic [2:0] cls,
        output logic       tag_hit
      );
        wire is_load  = (opcode ==? 8'b000?_??11);
        wire is_store = (opcode ==? 8'b010?_??11);
        wire not_nop  = (opcode !=? 8'b0001_0011);
        wire all_wild = (opcode ==? 8'b????_????);
        assign cls = {is_load, is_store, not_nop & all_wild};
        assign tag_hit = (opcode ==? tag2s);
      endmodule

      module sv_tier2_top(
        input  logic [7:0] opcode,
        input  byte        tag2s,
        output logic [2:0] cls,
        output logic       tag_hit
      );
        decode_leaf u_dec (.*);
      endmodule
    `;

    const tb = `
      module tb;
        logic [7:0] opcode;
        byte tag2s;
        logic [2:0] cls;
        logic tag_hit;
        sv_tier2_top uut (.opcode, .tag2s, .cls, .tag_hit);
        initial begin
          for (int k = 0; k < 40; k++) begin
            opcode = (k * 19 + 3) & 8'hff;
            tag2s = byte'((k % 5 == 0) ? opcode : (opcode ^ 8'h01));
            #1 $display("%0d: cls=%b hit=%b", k, cls, tag_hit);
          end
          $finish;
        end
      endmodule
    `;

    const design = elaborate(parse(dut), 'sv_tier2_top');
    const raw = synthesize(design);
    const opt = optimize(raw);
    const mapped = techmap(opt);

    const refOut = simulate(elaborate(parse(dut + '\n' + tb), 'tb')).output;
    expect(refOut.length).toBe(40);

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

  it('refuses wildcard equality with a dynamic 4-state RHS in synthesis', () => {
    const bad = `
      module bad_wild(input logic [3:0] a, input logic [3:0] b, output logic y);
        assign y = (a ==? b);
      endmodule
    `;
    expect(() => synthesize(elaborate(parse(bad), 'bad_wild'))).toThrow(SynthError);
  });
});
