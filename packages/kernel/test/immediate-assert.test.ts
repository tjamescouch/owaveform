// Immediate assertions (IEEE 1800-2017 16.3): assert, assume and cover as
// statements. Each is the `if` that says the same, so x and z fail; a failed
// assert with no `else` reports through $error (which owaveform lists with its
// warnings, not on the console).
import { describe, expect, it } from 'vitest';
import { elaborate, simulate } from '../src/index.js';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

// every assertion here has an action for each outcome that matters, so the
// console is the same in Icarus (whose own failure text differs from ours)
const SRC = `module t;
  int a = 1;
  logic u;
  logic [3:0] v = 4'b1010;
  initial begin
    assert (a == 1);
    assert (a == 1) $display("pass 1"); else $display("fail 1");
    assert (a == 2) $display("pass 2"); else $display("fail 2");
    assert (a == 2) else $display("fail 3");
    assert (u) $display("pass x"); else $display("fail x");
    assert (v) $display("pass nonzero");
    assume (a == 1) $display("assume pass"); else $display("assume fail");
    if (a) assert (a == 3) $display("pass 4"); else $display("else binds to the assert");
    assert (a == 1) begin $display("block a"); $display("block b"); end
    #1 $finish;
  end
endmodule`;
const EXPECT = [
  'pass 1',
  'fail 2',
  'fail 3',
  'fail x',
  'pass nonzero',
  'assume pass',
  'else binds to the assert',
  'block a',
  'block b',
];

const run = (src: string) => simulate(elaborate(parse(src)), { maxTime: 1000 });

describe('immediate assertions', () => {
  it('run the pass or the fail action, and x fails', () => {
    expect(runOurs(SRC)).toEqual(EXPECT);
    expect(runOurs(SRC, true)).toEqual(EXPECT);
  });

  it('report a failure with no else through $error, with the line', () => {
    const sim = run(`module t;
  int a = 2;
  initial begin
    assert (a == 1);
    assume (a == 1);
    assert (a == 2);
    $finish;
  end
endmodule`);
    expect(sim.output).toEqual([]);
    expect(sim.warnings).toEqual([
      '$error: Assertion failed (line 4)',
      '$error: Assumption failed (line 5)',
    ]);
  });

  it('cover runs its statement when the condition holds, and nothing otherwise', () => {
    expect(
      runOurs(`module t; int a = 1; initial begin
        cover (a == 1) $display("covered"); cover (a == 2) $display("not this"); cover (a == 1);
        $finish; end endmodule`),
    ).toEqual(['covered']);
  });

  it('reads the deferred forms as immediate ones, in always_comb too', () => {
    expect(
      runOurs(`module t; logic [3:0] a = 0; logic clk = 0;
        always_comb assert #0 (a < 2) else $display("a is %0d", a);
        always_comb assert final (a != 7);
        initial begin #1 a = 1; #1 a = 2; #1 a = 3; #1 $finish; end endmodule`),
    ).toEqual(['a is 2', 'a is 3']);
  });

  it('is the if that says the same', () => {
    const strip = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v, (k, x) => (k === 'loc' ? undefined : x)));
    const body = (stmt: string) => `module t; reg a; initial begin ${stmt} end endmodule`;
    expect(strip(parse(body('assert (a) $display("p"); else $display("f");')))).toEqual(
      strip(parse(body('if (a) $display("p"); else $display("f");'))),
    );
    expect(strip(parse(body('cover (a) $display("p");')))).toEqual(
      strip(parse(body('if (a) $display("p");'))),
    );
  });

  it('refuses concurrent assertions by name, and leaves a signal named assert alone', () => {
    const msg =
      'concurrent assertions (assert property, assume property, cover property) are not supported';
    expect(() =>
      parse('module t; reg clk, a; assert property (@(posedge clk) a); endmodule'),
    ).toThrow(msg);
    expect(() => parse('module t; reg clk, a; initial assert property (a); endmodule')).toThrow(
      msg,
    );
    expect(() =>
      parse('module t; reg clk, a; cover property (@(posedge clk) a); endmodule'),
    ).toThrow(msg);
    expect(
      runOurs(
        'module t; reg assert; initial begin assert = 1; $display("%b", assert); $finish; end endmodule',
      ),
    ).toEqual(['1']);
  });
});

describe.skipIf(!hasIcarus())('immediate assertions match Icarus', () => {
  it('prints the same', () => {
    expect(runIcarus(SRC, '-g2012')).toEqual(EXPECT);
  });
});
