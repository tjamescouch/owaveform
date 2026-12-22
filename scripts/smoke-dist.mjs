// The built JS in this checkout runs in plain Node. Inside the monorepo the
// packages resolve to their TypeScript sources, so nothing can quietly run a
// stale build; the `owaveform-dist` condition asks for dist/ by name.
//   pnpm build && node --conditions=owaveform-dist scripts/smoke-dist.mjs
import { parse } from '../packages/grammar/dist/index.js';
import { elaborate, simulate } from '../packages/kernel/dist/index.js';
import * as synth from '../packages/synth/dist/index.js';
import * as vcd from '../packages/vcd/dist/index.js';
import { simulateProject, synthesizeProject } from '../packages/project/dist/index.js';

const src = `module t; reg [3:0] a; initial begin a = 4'd6; #1 $display("%0d", a * 7); $finish; end endmodule`;
const rtlSrc = `module child(input [3:0] x, output [3:0] y); assign y = x + 4'd1; endmodule
module top(input [3:0] a, output [3:0] b); child u0(.x(a), .y(b)); endmodule`;
const { output } = simulate(elaborate(parse(src)));
const proj = simulateProject({
  manifest: { version: 1, owaveform: '0.2.0', files: ['t.v'], top: 't' },
  files: { 't.v': src },
});
const synthProj = synthesizeProject({
  manifest: { version: 1, owaveform: '0.2.0', files: ['rtl.v'], top: 'top' },
  files: { 'rtl.v': rtlSrc },
});
if (
  output.join() !== '42' ||
  proj.sim.output.join() !== '42' ||
  synthProj.sta.resources.luts <= 0 ||
  !Object.keys(synth).length ||
  !Object.keys(vcd).length
) {
  throw new Error(`dist smoke test: expected 42, got ${output.join()} / ${proj.sim.output.join()}`);
}
console.log('dist/ runs in plain node');
