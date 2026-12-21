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

describe('SystemVerilog Tier 4: synthesis round-trip with packages, imports, and ::', () => {
  it('synthesizes and techmaps RTL using package parameters, enums, packed structs, and explicit :: types', () => {
    const pkgAndDut = `
      package pipe_pkg;
        parameter int W = 8;
        typedef logic [W-1:0] data_t;
        typedef enum logic [1:0] {
          MODE_HOLD = 2'd0,
          MODE_ADD  = 2'd1,
          MODE_XOR  = 2'd2,
          MODE_SUB  = 2'd3
        } mode_t;

        typedef struct packed {
          mode_t mode;
          data_t operand;
        } step_t;

        localparam data_t INIT_ACC = 8'h12;
      endpackage : pipe_pkg

      module pkg_acc_dut
        import pipe_pkg::*;
      (
        input  logic            clk,
        input  logic            rst,
        input  pipe_pkg::step_t step_in,
        output pipe_pkg::data_t acc_out
      );
        data_t acc;
        data_t next_acc;

        assign next_acc =
          (step_in.mode == MODE_ADD) ? (acc + step_in.operand) :
          (step_in.mode == MODE_XOR) ? (acc ^ step_in.operand) :
          (step_in.mode == MODE_SUB) ? (acc - step_in.operand) :
          acc;

        always_ff @(posedge clk or posedge rst) begin
          if (rst) acc <= pipe_pkg::INIT_ACC;
          else acc <= next_acc;
        end

        assign acc_out = acc;
      endmodule
    `;

    const tb = `
      module tb;
        logic clk = 0;
        logic rst = 1;
        logic [9:0] step_in;
        logic [7:0] acc_out;

        pkg_acc_dut uut (
          .clk(clk),
          .rst(rst),
          .step_in(step_in),
          .acc_out(acc_out)
        );

        initial begin
          step_in = 10'd0;
          #1 clk = 1; #1 clk = 0;
          rst = 0;
          for (int i = 0; i < 16; i++) begin
            step_in = {i[1:0], (8'h07 * (i[7:0] + 8'd1))};
            #1 clk = 1; #1 clk = 0;
            $display("%0d: acc=%02x", i, acc_out);
          end
          $finish;
        end
      endmodule
    `;

    const design = elaborate(parse(pkgAndDut), 'pkg_acc_dut');
    const raw = synthesize(design);
    const opt = optimize(raw);
    const mapped = techmap(opt);

    const refOut = simulate(elaborate(parse(pkgAndDut + '\n' + tb), 'tb')).output;
    expect(refOut.length).toBe(16);

    const rawSrc = emitVerilog(raw) + '\n' + tb;
    const optSrc = emitVerilog(opt) + '\n' + tb;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + tb;

    expect(simulate(elaborate(parse(rawSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(optSrc), 'tb')).output).toEqual(refOut);
    expect(simulate(elaborate(parse(mapSrc), 'tb')).output).toEqual(refOut);

    if (hasIcarus()) {
      expect(runIcarus(pkgAndDut + '\n' + tb, '-g2012')).toEqual(refOut);
      expect(runIcarus(optSrc, '-g2012')).toEqual(refOut);
      expect(runIcarus(mapSrc, '-g2012')).toEqual(refOut);
    }
  });
});
