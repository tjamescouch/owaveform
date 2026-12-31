// casez/casex don't-care matching against Icarus 13.0 (IEEE 1364 §9.5.1).
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function both(src: string, gen = '-g2012'): void {
  const compiled = runOurs(src, false);
  const interpreted = runOurs(src, true);
  expect(interpreted).toEqual(compiled);
  if (hasIcarus()) expect(compiled).toEqual(runIcarus(src, gen));
}

describe('casez/casex subject and item don-t-cares', () => {
  it('treats z bits in a casez subject as don-t-cares, including selects', () => {
    both(`module top;
  reg [3:0] v;
  wire [3:0] w;
  reg [7:0] s;
  assign w = 4'b10z1;
  initial begin
    v = 4'b10z1;
    casez (v) 4'b1001: $display("v hit"); default: $display("v miss"); endcase
    casez (w) 4'b1001: $display("w hit"); default: $display("w miss"); endcase
    casex (v) 4'b1001: $display("casex v hit"); default: $display("casex v miss"); endcase
    s = 8'bzzzz_1001;
    casez (s[3:0]) 4'b1001: $display("sel hit"); default: $display("sel miss"); endcase
    casez (s[7:4]) 4'b0000: $display("hiz hit"); default: $display("hiz miss"); endcase
    $finish;
  end
endmodule
`);
  });

  it('treats x bits in a casex subject as don-t-cares, but not under casez', () => {
    both(`module top;
  reg [3:0] v;
  initial begin
    v = 4'b10x1;
    casex (v) 4'b1001: $display("casex hit"); default: $display("casex miss"); endcase
    casez (v) 4'b1001: $display("casez hit"); default: $display("casez miss"); endcase
    $finish;
  end
endmodule
`);
  });

  it('sign-extends a signed case item don-t-care mask', () => {
    both(`module top;
  reg signed [7:0] s;
  initial begin
    s = 8'sb0000_0000;
    casez (s) 4'sbz000: $display("hit0"); default: $display("miss0"); endcase
    s = 8'sb1111_0000;
    casez (s) 4'sbz000: $display("hitF"); default: $display("missF"); endcase
    s = 8'sb0000_1000;
    casez (s) 4'sbz000: $display("hit8"); default: $display("miss8"); endcase
    s = 8'sb1111_0000;
    casex (s) 4'sbx000: $display("casex hit"); default: $display("casex miss"); endcase
    casez (s) 4'sb?000: $display("q hit"); default: $display("q miss"); endcase
    $finish;
  end
endmodule
`);
  });

  it('matches wide signed casez subjects and items', () => {
    both(`module top;
  reg signed [39:0] s;
  initial begin
    s = 40'sh00_0000_0000;
    casez (s) 4'sbz000: $display("hit0"); default: $display("miss0"); endcase
    s = 40'shFF_FFFF_FFF0;
    casez (s) 4'sbz000: $display("hitF"); default: $display("missF"); endcase
    s = 40'sbz000_0000_00;
    casez (s) 40'sh00_0000_0000: $display("subj hit"); default: $display("subj miss"); endcase
    $finish;
  end
endmodule
`);
  });

  it('applies casex subject don-t-cares inside functions', () => {
    both(`module top;
  function hitx(input [3:0] v);
    casex (v) 4'b1001: hitx = 1; default: hitx = 0; endcase
  endfunction
  function hits(input signed [7:0] s);
    casez (s) 4'sbz000: hits = 1; default: hits = 0; endcase
  endfunction
  initial begin
    $display("%0d %0d %0d", hitx(4'b10x1), hits(8'sb00000000), hits(8'sb11110000));
    $finish;
  end
endmodule
`);
  });
});
