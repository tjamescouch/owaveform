`ifndef FPU_MOD
`define FPU_MOD adder
`endif

module tb;
  reg clk, rst;
  reg [31:0] input_a, input_b;
  reg input_a_stb, input_b_stb, output_z_ack;
  wire [31:0] output_z;
  wire output_z_stb, input_a_ack, input_b_ack;

  `FPU_MOD dut (
    .input_a(input_a),
    .input_b(input_b),
    .input_a_stb(input_a_stb),
    .input_b_stb(input_b_stb),
    .output_z_ack(output_z_ack),
    .clk(clk),
    .rst(rst),
    .output_z(output_z),
    .output_z_stb(output_z_stb),
    .input_a_ack(input_a_ack),
    .input_b_ack(input_b_ack)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  task run_op(input [31:0] a, input [31:0] b);
    integer guard;
    begin
      @(posedge clk); #1;
      input_a = a;
      input_b = b;
      input_a_stb = 1'b1;
      input_b_stb = 1'b0;
      output_z_ack = 1'b0;
      guard = 0;
      while (!input_a_ack && guard < 200) begin
        @(posedge clk); #1;
        guard = guard + 1;
      end
      @(posedge clk); #1;
      input_a_stb = 1'b0;
      input_b_stb = 1'b1;
      guard = 0;
      while (!input_b_ack && guard < 200) begin
        @(posedge clk); #1;
        guard = guard + 1;
      end
      @(posedge clk); #1;
      input_b_stb = 1'b0;
      guard = 0;
      while (!output_z_stb && guard < 400) begin
        @(posedge clk); #1;
        guard = guard + 1;
      end
      $display("a=%h b=%h z=%h cyc=%0d", a, b, output_z, guard);
      output_z_ack = 1'b1;
      @(posedge clk); #1;
      output_z_ack = 1'b0;
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    rst = 1'b1;
    input_a = 32'h0; input_b = 32'h0;
    input_a_stb = 1'b0; input_b_stb = 1'b0; output_z_ack = 1'b0;
    repeat (3) @(posedge clk);
    #1 rst = 1'b0;
    @(posedge clk);

    run_op(32'h3fc0_0000, 32'h4020_0000); // 1.5, 2.5
    run_op(32'hbf80_0000, 32'h4049_0fdb); // -1.0, pi
    run_op(32'h0000_0000, 32'h42c8_0000); // +0.0, 100.0
    run_op(32'h8000_0000, 32'h3f80_0000); // -0.0, 1.0
    run_op(32'h0000_0001, 32'h0080_0000); // min subnormal, min normal
    run_op(32'h7f80_0000, 32'h3f80_0000); // +inf, 1.0
    run_op(32'h7fc0_0000, 32'h4000_0000); // qNaN, 2.0
    run_op(32'hc120_0000, 32'h4040_0000); // -10.0, 3.0
    #1 $finish;
  end
endmodule
