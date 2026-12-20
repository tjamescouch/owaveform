import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function checkBothModesAndIcarus(src: string, expected: string[], gen = '-g2005-sv'): void {
  expect(runOurs(src, false)).toEqual(expected);
  expect(runOurs(src, true)).toEqual(expected);
  if (hasIcarus()) {
    expect(runIcarus(src, gen)).toEqual(expected);
  }
}

describe('Kernel scheduling & auto-driver fixes: F202, F206, F207, F217', () => {
  it('does not auto-drive clk/rst when driven by a task call (F202)', () => {
    const src = `
      module tb;
        reg clk = 0;
        reg [3:0] cnt = 0;
        task tick;
          begin
            #5 clk = 1;
            #5 clk = 0;
          end
        endtask
        always @(posedge clk) begin
          cnt <= cnt + 4'd1;
          $display("%0t %0d", $time, cnt);
        end
        initial begin
          tick;
          tick;
          tick;
          #1 $finish;
        end
      endmodule
    `;
    checkBothModesAndIcarus(src, ['5 0', '15 1', '25 2']);
  });

  it('does not auto-drive clk/rst when driven by a clocked divider, assign, or submodule instance (F217)', () => {
    // 1. Clock divider in clocked process
    const divider = `
      module tb;
        reg osc = 0;
        reg clk = 0;
        always #5 osc = ~osc;
        always @(posedge osc) clk <= ~clk;
        always @(posedge clk) $display("%0t", $time);
        initial #50 $finish;
      endmodule
    `;
    checkBothModesAndIcarus(divider, ['5', '25', '45']);

    // 2. Inverted clock via continuous assign
    const invAssign = `
      module tb;
        reg ck = 1;
        wire clk = ~ck;
        always #5 ck = ~ck;
        always @(posedge clk) $display("%0t", $time);
        initial #24 $finish;
      endmodule
    `;
    checkBothModesAndIcarus(invAssign, ['5', '15']);

    // 3. Clock driven by a submodule instance
    const subDrv = `
      module clkgen(input osc, output reg clk);
        initial clk = 0;
        always @(posedge osc) clk <= ~clk;
      endmodule
      module tb;
        reg osc = 0;
        wire clk;
        clkgen u (.osc(osc), .clk(clk));
        always #5 osc = ~osc;
        always @(posedge clk) $display("%0t", $time);
        initial #50 $finish;
      endmodule
    `;
    checkBothModesAndIcarus(subDrv, ['5', '25', '45']);
  });

  it('wakes level-sensitive @(a[0]) and wide @(w[40]) only when the watched bit changes (F206)', () => {
    const src = `
      module tb;
        reg [3:0] a = 4'd0;
        reg [63:0] w = 64'd0;
        always @(a[0]) $display("a0 @ %0t: a=%0d", $time, a);
        always @(w[40]) $display("w40 @ %0t: hi=%0h", $time, w[47:32]);
        initial begin
          #5 a = 4'd2; // bit 0 stays 0 -> must NOT fire
          #5 a = 4'd3; // bit 0 changes 0 -> 1 -> fires
          #5 a = 4'd7; // bit 0 stays 1 -> must NOT fire
          #5 a = 4'd6; // bit 0 changes 1 -> 0 -> fires
          #5 w = 64'h0000_0080_0000_0001; // bit 40 stays 0 -> must NOT fire
          #5 w = 64'h0000_0180_0000_0001; // bit 40 changes 0 -> 1 -> fires
          #5 w = 64'h0000_0380_0000_0002; // bit 40 stays 1 -> must NOT fire
          #5 w = 64'h0000_0200_0000_0000; // bit 40 changes 1 -> 0 -> fires
          #5 $finish;
        end
      endmodule
    `;
    checkBothModesAndIcarus(src, [
      'a0 @ 10: a=3',
      'a0 @ 20: a=6',
      'w40 @ 30: hi=180',
      'w40 @ 40: hi=200',
    ]);
  });

  it('does not run explicit @(a or b) at t=0 without a signal event, while keeping @(*) / always_comb at t=0 (F207)', () => {
    const src = `
      module tb;
        reg a, b;
        reg go = 0;
        reg [3:0] k;
        always @(a or b) $display("ab @ %0t: %b%b", $time, a, b);
        always @(go) begin
          #2 $display("go @ %0t: %b", $time, go);
        end
        always_comb k = 4'd9;
        initial begin
          #1 $display("k @ %0t: %0d", $time, k);
          #4 a = 1'b1;
          #4 go = 1'b1;
          #5 $finish;
        end
      endmodule
    `;
    checkBothModesAndIcarus(src, ['k @ 1: 9', 'ab @ 5: 1x', 'go @ 11: 1']);
  });
});
