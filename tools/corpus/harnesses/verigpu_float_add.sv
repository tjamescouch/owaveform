module tb;
  reg clk, rst, req;
  wire ack;
  reg [31:0] a, b;
  wire [31:0] out;

  float_add_pipeline dut (
    .clk(clk),
    .rst(rst),
    .req(req),
    .ack(ack),
    .a(a),
    .b(b),
    .out(out)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  task add_vec(input [31:0] va, input [31:0] vb);
    integer guard;
    begin
      @(posedge clk);
      #1;
      a = va; b = vb; req = 1'b1;
      @(posedge clk);
      #1;
      req = 1'b0;
      guard = 0;
      while (!ack && guard < 100) begin
        @(posedge clk);
        #1;
        guard = guard + 1;
      end
      $display("a=%h b=%h out=%h ack=%b cyc=%0d", va, vb, out, ack, guard);
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    rst = 1'b0; req = 1'b0; a = 32'h0; b = 32'h0;
    repeat (3) @(posedge clk);
    #1 rst = 1'b1;
    add_vec(32'h3fc0_0000, 32'h4020_0000); // 1.5 + 2.5 = 4.0
    add_vec(32'h4040_0000, 32'hbf80_0000); // 3.0 + (-1.0) = 2.0
    add_vec(32'hbf00_0000, 32'hbf00_0000); // -0.5 + -0.5 = -1.0
    $finish;
  end
endmodule
