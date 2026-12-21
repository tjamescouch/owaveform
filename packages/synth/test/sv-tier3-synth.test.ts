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

describe('SystemVerilog Tier 3: synthesis round-trip & techmap equivalence', () => {
  it('synthesizes and techmaps packed structs, packed unions, multi-dim packed arrays, dynamic packed indexing, assignment patterns, and ROM array initializers', () => {
    const dut = `
      module sv_tier3_dut(
        input  logic              clk,
        input  logic              rst,
        input  logic [3:0][7:0]   lanes,
        input  logic [1:0]        sel,
        input  byte signed        bias,
        output logic [15:0]       out_raw,
        output logic [7:0]        rom_val
      );
        typedef struct packed {
          logic [7:0] picked;
          byte signed acc;
        } state_t;

        typedef union packed {
          logic [15:0] raw;
          state_t st;
        } state_u;

        localparam state_t INIT_ST = '{8'h00, 8'sd0};
        logic [7:0] rom [0:3] = '{8'hA1, 8'hB2, 8'hC3, 8'hD4};

        state_t cur_st;
        state_u next_u;
        logic [7:0] rom_q;

        always_ff @(posedge clk) begin
          rom_q <= rom[sel];
        end

        assign next_u.st.picked = lanes[sel] ^ rom_q;
        assign next_u.st.acc = cur_st.acc + bias;

        always_ff @(posedge clk or posedge rst) begin
          if (rst) cur_st <= INIT_ST;
          else cur_st <= next_u.st;
        end

        assign out_raw = cur_st;
        assign rom_val = rom_q;
      endmodule
    `;

    const tb = `
      module tb;
        logic clk = 0;
        logic rst = 1;
        logic [3:0][7:0] lanes;
        logic [1:0] sel;
        byte signed bias;
        logic [15:0] out_raw;
        logic [7:0] rom_val;

        sv_tier3_dut uut (.*);

        initial begin
          lanes = '{8'h11, 8'h22, 8'h33, 8'h44};
          sel = 2'd0;
          bias = 8'sd0;
          #1 clk = 1; #1 clk = 0;
          rst = 0;
          for (int k = 0; k < 24; k++) begin
            sel = k[1:0];
            lanes[k[1:0]] = (8'h15 * (k[7:0] + 8'd1));
            bias = (k & 1) ? -8'sd3 : 8'sd7;
            #1 clk = 1; #1 clk = 0;
            $display("%0d: out=%04x rom=%02x", k, out_raw, rom_val);
          end
          $finish;
        end
      endmodule
    `;

    const design = elaborate(parse(dut), 'sv_tier3_dut');
    const raw = synthesize(design);
    const opt = optimize(raw);
    const mapped = techmap(opt);

    const refOut = simulate(elaborate(parse(dut + '\n' + tb), 'tb')).output;
    expect(refOut.length).toBe(24);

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
