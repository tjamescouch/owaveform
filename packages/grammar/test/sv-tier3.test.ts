import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

describe('SystemVerilog Tier 3: grammar', () => {
  it('parses multi-dimensional packed arrays across declarations, ports, typedefs, parameters, and subroutines', () => {
    const src = `
      module m #(
        parameter logic [1:0][7:0] P = 16'h1234
      ) (
        input  logic [3:0][7:0] in_words,
        output logic [1:0][15:0] out_halfs
      );
        typedef logic [7:0] byte_v_t;
        typedef byte_v_t [3:0] quad_t;
        byte_v_t [1:0] pair;
        bit [1:0][2:0][3:0] cube;
        function automatic logic [1:0][7:0] swap2(input logic [1:0][7:0] x);
          return {x[0], x[1]};
        endfunction
        assign out_halfs[1] = {in_words[3], in_words[2]};
        assign out_halfs[0] = swap2(P);
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].name).toBe('m');
    expect(
      ast.modules[0].ports[0].type === 'ansi' && ast.modules[0].ports[0].packedDims?.length,
    ).toBe(2);
  });

  it('parses struct packed and union packed with nested members, inline enums, and refuses unpacked struct/union', () => {
    const src = `
      module m(
        input  struct packed { logic [3:0] op; logic [3:0] arg; } cmd,
        output logic [7:0] raw_out
      );
        typedef struct packed {
          enum logic [1:0] { MODE_A = 2'd0, MODE_B = 2'd1 } mode;
          logic [1:0][3:0] nibs;
          byte signed delta;
        } inner_t;

        typedef union packed {
          logic [17:0] raw;
          inner_t view;
        } packet_u;

        packet_u pkt;
        initial begin
          pkt.view.mode = MODE_B;
          pkt.view.nibs[1][3:2] = 2'b10;
          pkt.view.delta += 8'sd3;
          pkt.view.nibs[0]++;
        end
        assign raw_out = {cmd.op, cmd.arg};
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].items.length).toBeGreaterThan(0);

    expect(() => parse('module bad; typedef struct { logic [7:0] a; } s_t; endmodule')).toThrow(
      /unpacked struct is not supported/i,
    );
    expect(() => parse('module bad; union { logic [7:0] a; logic [7:0] b; } u; endmodule')).toThrow(
      /unpacked union is not supported/i,
    );
  });

  it('parses positional/replicated assignment patterns, unpacked array initializers, and SV [N] unpacked size dims', () => {
    const src = `
      module m;
        int rom [4] = '{10, 20, 30, 40};
        logic [3:0][7:0] w = '{4{8'hA5}};
        int grid [2][3] = '{'{1, 2, 3}, '{4, 5, 6}};
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].items.length).toBe(3);
  });

  it('preserves Verilog-2001 contextual identifiers for struct, union, and packed (F121/F128)', () => {
    const src = `
      module v2001_ctx(
        input wire struct,
        input wire union,
        output reg packed
      );
        always @(*) packed = struct ^ union;
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].ports.map((p) => p.name)).toEqual(['struct', 'union', 'packed']);
  });
});
