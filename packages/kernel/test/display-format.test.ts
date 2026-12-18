// Display formatting held to the oracle. An outside review found that the
// differential suite used %0d by convention and the fuzzer compares VCDs,
// so $display FORMATTING was never diffed against Icarus -- which hid a
// signedness bug (fully-x 32-bit %0d printed X, not x) and unpadded %b/%h.
// These cases close that blind spot: every conversion, padding included,
// must print byte-for-byte what Icarus prints.
import { describe, it, expect } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: Record<string, string> = {
  'fully-x 32-bit %0d prints lowercase x': `
    module tb;
      reg [31:0] u;
      reg [7:0] n;
      initial begin
        $display("u=%0d n=%0d", u, n);
        n[3] = 1'b0;
        $display("part=%0d", n);
        $finish;
      end
    endmodule
  `,

  '%b and %h pad to the operand width': `
    module tb;
      reg [3:0] a;
      reg [7:0] b;
      reg [11:0] c;
      initial begin
        a = 4'b0110; b = 8'h05; c = 12'h0a0;
        $display("[%b] [%h] [%h]", a, b, c);
        $display("[%0b] [%0h] [%0h]", a, b, c);
        $display("zero=[%b] [%h] [%0b] [%0h]", 4'b0000, 8'h00, 4'b0000, 8'h00);
        $finish;
      end
    endmodule
  `,

  'bare %d space-pads to the operand decimal width': `
    module tb;
      reg [7:0] u;
      reg signed [7:0] s;
      reg [31:0] w;
      initial begin
        u = 8'd7; s = -8'sd5; w = 32'd42;
        $display("[%d] [%d] [%d]", u, s, w);
        u = 8'd255; s = -8'sd128;
        $display("[%d] [%d]", u, s);
        $finish;
      end
    endmodule
  `,

  'explicit field width right-justifies': `
    module tb;
      reg [7:0] u;
      initial begin
        u = 8'd7;
        $display("[%3d] [%6d] [%1d]", u, u, u);
        $finish;
      end
    endmodule
  `,

  '%o %c %s print like Icarus': `
    module tb;
      reg [8:0] o9;
      reg [7:0] ch;
      reg [23:0] str;
      initial begin
        // "ok" as bytes: string literals are still a grammar gap
        o9 = 9'o644; ch = 8'd65; str = 24'h006f6b;
        $display("[%o] [%0o] [%c] [%s]", o9, o9, ch, str);
        $finish;
      end
    endmodule
  `,
};

describe.skipIf(!hasIcarus())('differential: $display formatting vs Icarus', () => {
  for (const [name, src] of Object.entries(CASES)) {
    it(name, () => {
      expect(runOurs(src)).toEqual(runIcarus(src));
    });
  }
});
