module tb;
  reg clk, rst;
  reg [5:0] in_idx;
  reg in_valid, out_ready;
  wire in_ready, out_valid;
  wire [5:0] out_idx;

  irq_rate_limit #(
    .IRQ_INDEX_WIDTH(6)
  ) dut (
    .clk(clk),
    .rst(rst),
    .in_irq_index(in_idx),
    .in_irq_valid(in_valid),
    .in_irq_ready(in_ready),
    .out_irq_index(out_idx),
    .out_irq_valid(out_valid),
    .out_irq_ready(out_ready),
    .prescale(16'd1),
    .min_interval(16'd4)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  integer cyc;
  initial begin
    rst = 1'b1; in_idx = 6'd0; in_valid = 1'b0; out_ready = 1'b1;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    for (cyc = 0; cyc < 35; cyc = cyc + 1) begin
      in_valid = (cyc == 2 || cyc == 3 || cyc == 4 || cyc == 12 || cyc == 13);
      in_idx = (cyc < 10) ? 6'd3 : 6'd7;
      @(posedge clk);
      #1 if (out_valid) $display("IRQ c=%0d idx=%0d", cyc, out_idx);
    end
    $finish;
  end
endmodule
