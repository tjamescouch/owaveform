// A function whose return type is one of the integer kinds: `function integer
// f(...)` in both port styles (Verilog-2001), and `int`/`byte`/... with or
// without `signed`/`unsigned` (SystemVerilog). `function integer f` used to
// be a syntax error: the return-type rule asked for white space twice.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; gen: string; src: string; expect: string[] }[] = [
  {
    name: 'function integer, ANSI ports',
    gen: '-g2001',
    src: `module t;
  function integer add2(input integer a);
    add2 = a + 2;
  endfunction
  initial begin $display("%0d %0d", add2(3), add2(-7)); $finish; end
endmodule`,
    expect: ['5 -5'],
  },
  {
    name: 'function integer, ports declared in the body',
    gen: '-g2001',
    src: `module t;
  function integer clog;
    input integer v;
    begin
      clog = 0;
      while ((1 << clog) < v) clog = clog + 1;
    end
  endfunction
  initial begin $display("%0d %0d %0d", clog(1), clog(16), clog(17)); $finish; end
endmodule`,
    expect: ['0 4 5'],
  },
  {
    name: 'integer is signed and 32 bits wide as a return type',
    gen: '-g2001',
    src: `module t;
  function integer neg(input integer a);
    neg = -a;
  endfunction
  reg [63:0] w;
  initial begin w = neg(1); $display("%h %0d", w, neg(1) < 0); $finish; end
endmodule`,
    expect: ['ffffffffffffffff 1'],
  },
  {
    name: 'SystemVerilog integer kinds, signed and unsigned',
    gen: '-g2012',
    src: `module t;
  function int unsigned fu(input int a); return a - 5; endfunction
  function int fs(input int a); return a - 5; endfunction
  function integer fi(input int a); fi = a - 5; endfunction
  function integer unsigned fiu(input int a); fiu = a - 5; endfunction
  function byte unsigned fb(input int a); return a; endfunction
  function byte fbs(input int a); return a; endfunction
  function automatic longint fl(input int a); return a; endfunction
  initial begin
    $display("%0d %0d %0d %0d", fu(3), fs(3), fi(3), fiu(3));
    $display("%0d %0d %0d", fb(-1), fbs(-1), fl(-1));
    $finish;
  end
endmodule`,
    expect: ['4294967294 -2 -2 4294967294', '255 -1 -1'],
  },
];

describe('functions returning an integer kind', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect);
    });
  }
});

describe.skipIf(!hasIcarus())('functions returning an integer kind match Icarus', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runIcarus(c.src, c.gen)).toEqual(c.expect);
    });
  }
});
