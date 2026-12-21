import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

describe('SystemVerilog Tier 4 grammar: package, import, and :: scope resolution', () => {
  it('parses package declarations with end-labels, imports, typedefs, enums, structs, functions, tasks, and variables', () => {
    const ast = parse(`
      package base_pkg;
        parameter int WIDTH = 8;
        typedef logic [WIDTH-1:0] word_t;
      endpackage : base_pkg

      package alu_pkg;
        import base_pkg::*;
        typedef enum logic [1:0] { OP_ADD = 2'd0, OP_XOR = 2'd1 } op_t;
        typedef struct packed {
          op_t op;
          base_pkg::word_t a;
          word_t b;
        } req_t;
        int counter = 3;

        function automatic base_pkg::word_t run_req(input req_t r);
          return (r.op == OP_ADD) ? (r.a + r.b) : (r.a ^ r.b);
        endfunction : run_req

        task bump(input int d = 1);
          counter += d;
        endtask : bump
      endpackage : alu_pkg

      import base_pkg::WIDTH;

      module dut
        import alu_pkg::*, base_pkg::word_t;
        #(parameter int W = base_pkg::WIDTH, parameter type T = base_pkg::word_t)
        (input alu_pkg::req_t req, output T y);
        import alu_pkg::run_req;
        localparam int BITS = $bits(alu_pkg::req_t);
        always_comb begin : blk
          import base_pkg::*;
          alu_pkg::req_t tmp;
          tmp = alu_pkg::req_t'(req);
          y = T'(alu_pkg::run_req(tmp)) + W'(BITS - BITS);
        end
      endmodule : dut
    `);

    expect(ast.packages?.map((p) => p.name)).toEqual(['base_pkg', 'alu_pkg']);
    expect(ast.packages?.[0].endLabel).toBe('base_pkg');
    expect(ast.imports).toHaveLength(1);
    expect(ast.imports?.[0].items).toEqual([{ pkg: 'base_pkg', name: 'WIDTH' }]);
    expect(ast.modules).toHaveLength(1);
    expect(ast.modules[0].imports?.[0].items).toEqual([
      { pkg: 'alu_pkg', name: '*' },
      { pkg: 'base_pkg', name: 'word_t' },
    ]);
  });

  it('rejects mismatched endpackage labels', () => {
    expect(() =>
      parse(`
        package good_pkg;
          localparam int X = 1;
        endpackage : wrong_pkg
        module m; endmodule
      `),
    ).toThrow(/endpackage label 'wrong_pkg' does not match package 'good_pkg'/);
  });

  it('keeps package, endpackage, and import usable as Verilog-2001 identifiers', () => {
    const ast = parse(`
      module v2k(input package, input import, output reg endpackage);
        always @(*) begin
          endpackage = package ^ import;
        end
      endmodule
    `);
    expect(ast.modules[0].name).toBe('v2k');
    expect(ast.packages).toBeUndefined();
  });
});
