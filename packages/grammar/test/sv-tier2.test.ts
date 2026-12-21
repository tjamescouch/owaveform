import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

describe('SystemVerilog Tier 2: grammar', () => {
  it('parses wildcard equality, compound assignments, ++/--, and inline typed for-loop declarations', () => {
    const src = `
      module m;
        typedef logic [3:0] nib_t;
        logic [7:0] a, b;
        wire eqw = (a ==? 8'b101?_??01) && (b !=? 8'hxz);
        initial begin
          a += 8'd5;
          a -= 8'd1;
          a *= 8'd2;
          a /= 8'd3;
          a %= 8'd7;
          a &= 8'hff;
          a |= 8'h01;
          a ^= 8'h10;
          a <<= 1;
          a >>= 1;
          a <<<= 2;
          a >>>= 1;
          a++;
          ++a;
          b--;
          --b;
          for (int i = 0; i < 4; i++) a += i[7:0];
          for (logic [3:0] k = 0; k < 4; ++k) b += {4'd0, k};
          for (nib_t n = 4'd1; n < 4'd5; n += 4'd1) a ^= {4'd0, n};
        end
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].name).toBe('m');
  });

  it('parses do-while, forever, break, continue, return, void cast calls, inline @/wait controls, and null statements', () => {
    const src = `
      module tb;
        logic clk = 0, ready = 0;
        int cnt = 0;
        function void bump(input int step = 1, input int scale = 2);
          int delta;
          delta = step * scale;
          if (delta == 0) return;
          cnt += delta;
        endfunction
        task wait_cycles(input int n = 2);
          repeat (n) @(posedge clk);
          if (n > 5) return;
        endtask
        initial begin
          ;
          forever begin
            #5 clk = ~clk;
            if (cnt > 20) break;
          end
        end
        initial begin
          do begin
            @(posedge clk);
            bump();
            void'(bump(2));
            if (cnt == 3) continue;
          end while (cnt < 6);
          ready = 1;
          wait (ready && cnt >= 6);
          wait_cycles();
          $finish;
        end
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].items.length).toBeGreaterThan(0);
  });

  it('parses omitted subroutine arguments and .port / .* port connection shorthands', () => {
    const src = `
      module child(input logic a, input logic b, output logic y, output logic z);
        assign y = a & b;
        assign z = a ^ b;
      endmodule
      module top;
        logic a = 1, b = 0, y, z_alt;
        function int f(input int x = 1, input int w = 2, input int k = 3);
          return x + w + k;
        endfunction
        child u0 (.a, .b, .y(y), .z());
        child u1 (.*, .z(z_alt));
        int r = f(, 20, );
      endmodule
    `;
    const ast = parse(src);
    const top = ast.modules[1];
    const u0 = top.items.find((it) => it.type === 'inst' && it.inst === 'u0');
    const u1 = top.items.find((it) => it.type === 'inst' && it.inst === 'u1');
    expect(u0 && u0.type === 'inst' && u0.conns[0]).toMatchObject({ name: 'a', implicit: true });
    expect(u1 && u1.type === 'inst' && u1.conns[0]).toMatchObject({ name: '*', wildcard: true });
  });

  it('preserves Verilog-2001 contextual identifiers for void, return, break, continue, and do (F121/F128)', () => {
    const src = `
      module v2001_ctx(
        input wire do,
        input wire void,
        input wire break,
        input wire continue,
        output reg return
      );
        always @(*) return = (do & void) ^ (break | continue);
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].ports.map((p) => p.name)).toEqual([
      'do',
      'void',
      'break',
      'continue',
      'return',
    ]);
  });
});
