module tb;
  localparam SEG_COUNT = 2;
  localparam SEG_DATA_WIDTH = 64;
  localparam SEG_BE_WIDTH = 8;
  localparam SEG_ADDR_WIDTH = 4;

  reg clk, rst;
  reg [SEG_COUNT*SEG_BE_WIDTH-1:0] wr_be;
  reg [SEG_COUNT*SEG_ADDR_WIDTH-1:0] wr_addr, rd_addr;
  reg [SEG_COUNT*SEG_DATA_WIDTH-1:0] wr_data;
  reg [SEG_COUNT-1:0] wr_valid, rd_valid;
  wire [SEG_COUNT-1:0] wr_ready, wr_done, rd_ready, rd_resp_valid;
  wire [SEG_COUNT*SEG_DATA_WIDTH-1:0] rd_resp_data;

  dma_psdpram #(
    .SIZE(256),
    .SEG_COUNT(SEG_COUNT),
    .SEG_DATA_WIDTH(SEG_DATA_WIDTH),
    .PIPELINE(2)
  ) dut (
    .clk(clk), .rst(rst),
    .wr_cmd_be(wr_be), .wr_cmd_addr(wr_addr), .wr_cmd_data(wr_data),
    .wr_cmd_valid(wr_valid), .wr_cmd_ready(wr_ready), .wr_done(wr_done),
    .rd_cmd_addr(rd_addr), .rd_cmd_valid(rd_valid), .rd_cmd_ready(rd_ready),
    .rd_resp_data(rd_resp_data), .rd_resp_valid(rd_resp_valid), .rd_resp_ready(2'b11)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  integer cyc;
  initial begin
    rst = 1'b1;
    wr_be = 16'hFFFF; wr_addr = 8'h00; wr_data = 128'h0; wr_valid = 2'b00;
    rd_addr = 8'h00; rd_valid = 2'b00;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    @(posedge clk);

    // Parallel write to both 64-bit segments
    wr_addr = {4'd2, 4'd1};
    wr_data = {64'hCAFE_BABE_1122_3344, 64'hDEAD_BEEF_5566_7788};
    wr_be = {8'hFF, 8'hFF};
    wr_valid = 2'b11;
    @(posedge clk);
    // Partial byte-enable overwrite on segment 0
    wr_addr = {4'd3, 4'd1};
    wr_data = {64'h0102_0304_0506_0708, 64'hAAAA_BBBB_CCCC_DDDD};
    wr_be = {8'hFF, 8'h0F};
    @(posedge clk);
    wr_valid = 2'b00;

    // Parallel reads
    rd_addr = {4'd2, 4'd1};
    rd_valid = 2'b11;
    @(posedge clk);
    rd_addr = {4'd3, 4'd1};
    rd_valid = 2'b10;
    @(posedge clk);
    rd_valid = 2'b00;

    for (cyc = 0; cyc < 6; cyc = cyc + 1) begin
      @(posedge clk);
      #1 if (rd_resp_valid != 2'b00)
        $display("RD c=%0d v=%b d=%h", cyc, rd_resp_valid, rd_resp_data);
    end
    $finish;
  end
endmodule
