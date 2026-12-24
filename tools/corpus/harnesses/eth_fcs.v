module tb;
  reg clk, rst;
  reg [7:0] s_tdata;
  reg s_tvalid, s_tlast, s_tuser;
  wire s_tready;
  wire [31:0] fcs;
  wire fcs_valid;

  axis_eth_fcs #(
    .DATA_WIDTH(8)
  ) dut (
    .clk(clk),
    .rst(rst),
    .s_axis_tdata(s_tdata),
    .s_axis_tkeep(1'b1),
    .s_axis_tvalid(s_tvalid),
    .s_axis_tready(s_tready),
    .s_axis_tlast(s_tlast),
    .s_axis_tuser(s_tuser),
    .output_fcs(fcs),
    .output_fcs_valid(fcs_valid)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  reg [7:0] frame [0:8];
  integer i;
  integer frames;
  initial frames = 0;
  initial begin
    // Standard CRC-32 check string "123456789" -> 0xCBF43926
    frame[0] = 8'h31; frame[1] = 8'h32; frame[2] = 8'h33;
    frame[3] = 8'h34; frame[4] = 8'h35; frame[5] = 8'h36;
    frame[6] = 8'h37; frame[7] = 8'h38; frame[8] = 8'h39;

    rst = 1'b1; s_tdata = 8'h0; s_tvalid = 1'b0; s_tlast = 1'b0; s_tuser = 1'b0;
    repeat (3) @(posedge clk);
    rst <= 1'b0;
    @(posedge clk);

    for (i = 0; i < 9; i = i + 1) begin
      // non-blocking, so the design samples the old values on this edge in
      // every simulator: with blocking assignments the order of this process
      // and the design's is a race, and Icarus never saw the last byte
      s_tdata <= frame[i];
      s_tvalid <= 1'b1;
      s_tlast <= (i == 8);
      @(posedge clk);
      while (!s_tready) @(posedge clk);
    end
    s_tvalid <= 1'b0; s_tlast <= 1'b0;
    repeat (4) @(posedge clk);
    $display("frames=%0d", frames);
    $finish;
  end

  // output_fcs_valid is high for one clock, the one after the last byte is
  // taken, so it is watched on every edge: a check placed after the stimulus
  // loop comes one clock too late and prints nothing.
  always @(posedge clk) begin
    #1 if (fcs_valid) begin
      $display("FCS=%h", fcs);
      frames = frames + 1;
    end
  end
endmodule
