module tb;
  reg clk, rst;
  reg [31:0] f_in;
  reg f_in_stb;
  wire f_in_ack;
  wire [63:0] d_mid;
  wire d_mid_stb, d_mid_ack;
  wire [31:0] f_out;
  wire f_out_stb;
  reg f_out_ack;

  float_to_double u_f2d (
    .input_a(f_in),
    .input_a_stb(f_in_stb),
    .output_z_ack(d_mid_ack),
    .clk(clk),
    .rst(rst),
    .output_z(d_mid),
    .output_z_stb(d_mid_stb),
    .input_a_ack(f_in_ack)
  );

  double_to_float u_d2f (
    .input_a(d_mid),
    .input_a_stb(d_mid_stb),
    .output_z_ack(f_out_ack),
    .clk(clk),
    .rst(rst),
    .output_z(f_out),
    .output_z_stb(f_out_stb),
    .input_a_ack(d_mid_ack)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  task roundtrip(input [31:0] v);
    integer guard;
    begin
      @(posedge clk); #1;
      f_in = v;
      f_in_stb = 1'b1;
      f_out_ack = 1'b0;
      guard = 0;
      while (!f_in_ack && guard < 200) begin
        @(posedge clk); #1;
        guard = guard + 1;
      end
      @(posedge clk); #1;
      f_in_stb = 1'b0;
      guard = 0;
      while (!f_out_stb && guard < 200) begin
        @(posedge clk); #1;
        guard = guard + 1;
      end
      $display("in=%h d=%h out=%h", v, d_mid, f_out);
      f_out_ack = 1'b1;
      @(posedge clk); #1;
      f_out_ack = 1'b0;
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    rst = 1'b1; f_in = 32'h0; f_in_stb = 1'b0; f_out_ack = 1'b0;
    repeat (3) @(posedge clk);
    #1 rst = 1'b0;
    @(posedge clk);
    roundtrip(32'h3f80_0000); // 1.0
    roundtrip(32'hc049_0fdb); // -pi
    roundtrip(32'h0000_0001); // subnormal
    roundtrip(32'h7f80_0000); // +inf
    roundtrip(32'h8000_0000); // -0.0
    #1 $finish;
  end
endmodule
