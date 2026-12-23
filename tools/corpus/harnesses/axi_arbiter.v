module tb;
  reg clk, rst;
  reg [3:0] request, acknowledge;
  wire [3:0] grant;
  wire grant_valid;
  wire [1:0] grant_encoded;

  arbiter #(
    .PORTS(4),
    .ARB_TYPE_ROUND_ROBIN(1),
    .ARB_BLOCK(1),
    .ARB_BLOCK_ACK(1),
    .ARB_LSB_HIGH_PRIORITY(1)
  ) dut (
    .clk(clk),
    .rst(rst),
    .request(request),
    .acknowledge(acknowledge),
    .grant(grant),
    .grant_valid(grant_valid),
    .grant_encoded(grant_encoded)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  integer step;
  initial begin
    rst = 1'b1; request = 4'b0000; acknowledge = 4'b0000;
    repeat (2) @(posedge clk);
    rst = 1'b0;
    request = 4'b1111;
    for (step = 0; step < 12; step = step + 1) begin
      @(posedge clk);
      #1 $display("s=%0d req=%b gnt=%b v=%b enc=%0d", step, request, grant, grant_valid, grant_encoded);
      acknowledge = grant;
    end
    request = 4'b1010;
    for (step = 0; step < 6; step = step + 1) begin
      @(posedge clk);
      #1 $display("s2=%0d req=%b gnt=%b v=%b enc=%0d", step, request, grant, grant_valid, grant_encoded);
      acknowledge = grant;
    end
    $finish;
  end
endmodule
