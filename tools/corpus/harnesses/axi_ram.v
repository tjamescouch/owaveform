module tb;
  reg clk, rst;
  reg [3:0] awid, arid;
  reg [7:0] awaddr, araddr, awlen, arlen;
  reg [2:0] awsize, arsize, awprot, arprot;
  reg [1:0] awburst, arburst;
  reg awlock, arlock;
  reg [3:0] awcache, arcache;
  reg awvalid, wvalid, wlast, bready, arvalid, rready;
  reg [31:0] wdata;
  reg [3:0] wstrb;
  wire awready, wready, bvalid, arready, rvalid, rlast;
  wire [3:0] bid, rid;
  wire [1:0] bresp, rresp;
  wire [31:0] rdata;

  axi_ram #(
    .DATA_WIDTH(32),
    .ADDR_WIDTH(8),
    .ID_WIDTH(4),
    .PIPELINE_OUTPUT(1)
  ) dut (
    .clk(clk), .rst(rst),
    .s_axi_awid(awid), .s_axi_awaddr(awaddr), .s_axi_awlen(awlen), .s_axi_awsize(awsize),
    .s_axi_awburst(awburst), .s_axi_awlock(awlock), .s_axi_awcache(awcache), .s_axi_awprot(awprot),
    .s_axi_awvalid(awvalid), .s_axi_awready(awready),
    .s_axi_wdata(wdata), .s_axi_wstrb(wstrb), .s_axi_wlast(wlast), .s_axi_wvalid(wvalid), .s_axi_wready(wready),
    .s_axi_bid(bid), .s_axi_bresp(bresp), .s_axi_bvalid(bvalid), .s_axi_bready(bready),
    .s_axi_arid(arid), .s_axi_araddr(araddr), .s_axi_arlen(arlen), .s_axi_arsize(arsize),
    .s_axi_arburst(arburst), .s_axi_arlock(arlock), .s_axi_arcache(arcache), .s_axi_arprot(arprot),
    .s_axi_arvalid(arvalid), .s_axi_arready(arready),
    .s_axi_rid(rid), .s_axi_rdata(rdata), .s_axi_rresp(rresp), .s_axi_rlast(rlast),
    .s_axi_rvalid(rvalid), .s_axi_rready(rready)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  integer beat;
  initial begin
    rst = 1'b1;
    awid = 0; awaddr = 0; awlen = 0; awsize = 3'd2; awburst = 2'd1;
    awlock = 0; awcache = 0; awprot = 0; awvalid = 0;
    wdata = 0; wstrb = 4'hF; wlast = 0; wvalid = 0; bready = 1'b1;
    arid = 0; araddr = 0; arlen = 0; arsize = 3'd2; arburst = 2'd1;
    arlock = 0; arcache = 0; arprot = 0; arvalid = 0; rready = 1'b1;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    @(posedge clk);

    // 4-beat INCR write burst starting at 0x10
    awid = 4'h5; awaddr = 8'h10; awlen = 8'd3; awvalid = 1'b1;
    @(posedge clk);
    while (!awready) @(posedge clk);
    awvalid = 1'b0;

    for (beat = 0; beat < 4; beat = beat + 1) begin
      wdata = 32'h1111_0000 + beat * 32'h0001_0001;
      wstrb = (beat == 2) ? 4'b1100 : 4'b1111;
      wlast = (beat == 3);
      wvalid = 1'b1;
      @(posedge clk);
      while (!wready) @(posedge clk);
    end
    wvalid = 1'b0; wlast = 1'b0;
    while (!bvalid) @(posedge clk);
    #1 $display("BRESP id=%h resp=%b", bid, bresp);
    @(posedge clk);

    // 4-beat INCR read burst starting at 0x10
    arid = 4'hA; araddr = 8'h10; arlen = 8'd3; arvalid = 1'b1;
    @(posedge clk);
    while (!arready) @(posedge clk);
    arvalid = 1'b0;

    for (beat = 0; beat < 4; beat = beat + 1) begin
      while (!rvalid) @(posedge clk);
      #1 $display("RBEAT %0d id=%h data=%h last=%b resp=%b", beat, rid, rdata, rlast, rresp);
      @(posedge clk);
    end
    $finish;
  end
endmodule
