module tb;
  reg clk, rst;
  reg [3:0] s_awid, s_arid;
  reg [7:0] s_awaddr, s_araddr, s_awlen, s_arlen;
  reg [2:0] s_awsize, s_arsize, s_awprot, s_arprot;
  reg [1:0] s_awburst, s_arburst;
  reg s_awlock, s_arlock;
  reg [3:0] s_awcache, s_arcache;
  reg s_awvalid, s_wvalid, s_wlast, s_bready, s_arvalid, s_rready;
  reg [31:0] s_wdata;
  reg [3:0] s_wstrb;
  wire s_awready, s_wready, s_bvalid, s_arready, s_rvalid, s_rlast;
  wire [3:0] s_bid, s_rid;
  wire [1:0] s_bresp, s_rresp;
  wire [31:0] s_rdata;

  wire [3:0] m_awid, m_arid, m_bid, m_rid;
  wire [7:0] m_awaddr, m_araddr, m_awlen, m_arlen;
  wire [2:0] m_awsize, m_arsize, m_awprot, m_arprot;
  wire [1:0] m_awburst, m_arburst, m_bresp, m_rresp;
  wire m_awlock, m_arlock;
  wire [3:0] m_awcache, m_arcache;
  wire m_awvalid, m_awready, m_wvalid, m_wready, m_wlast;
  wire [31:0] m_wdata, m_rdata;
  wire [3:0] m_wstrb;
  wire m_bvalid, m_bready, m_arvalid, m_arready, m_rvalid, m_rready, m_rlast;

  axi_fifo #(
    .DATA_WIDTH(32),
    .ADDR_WIDTH(8),
    .ID_WIDTH(4),
    .WRITE_FIFO_DEPTH(16),
    .READ_FIFO_DEPTH(16)
  ) u_fifo (
    .clk(clk), .rst(rst),
    .s_axi_awid(s_awid), .s_axi_awaddr(s_awaddr), .s_axi_awlen(s_awlen), .s_axi_awsize(s_awsize),
    .s_axi_awburst(s_awburst), .s_axi_awlock(s_awlock), .s_axi_awcache(s_awcache), .s_axi_awprot(s_awprot),
    .s_axi_awqos(4'h0), .s_axi_awuser(1'b0), .s_axi_awvalid(s_awvalid), .s_axi_awready(s_awready),
    .s_axi_wdata(s_wdata), .s_axi_wstrb(s_wstrb), .s_axi_wlast(s_wlast), .s_axi_wuser(1'b0),
    .s_axi_wvalid(s_wvalid), .s_axi_wready(s_wready),
    .s_axi_bid(s_bid), .s_axi_bresp(s_bresp), .s_axi_buser(), .s_axi_bvalid(s_bvalid), .s_axi_bready(s_bready),
    .s_axi_arid(s_arid), .s_axi_araddr(s_araddr), .s_axi_arlen(s_arlen), .s_axi_arsize(s_arsize),
    .s_axi_arburst(s_arburst), .s_axi_arlock(s_arlock), .s_axi_arcache(s_arcache), .s_axi_arprot(s_arprot),
    .s_axi_arqos(4'h0), .s_axi_aruser(1'b0), .s_axi_arvalid(s_arvalid), .s_axi_arready(s_arready),
    .s_axi_rid(s_rid), .s_axi_rdata(s_rdata), .s_axi_rresp(s_rresp), .s_axi_rlast(s_rlast),
    .s_axi_ruser(), .s_axi_rvalid(s_rvalid), .s_axi_rready(s_rready),
    .m_axi_awid(m_awid), .m_axi_awaddr(m_awaddr), .m_axi_awlen(m_awlen), .m_axi_awsize(m_awsize),
    .m_axi_awburst(m_awburst), .m_axi_awlock(m_awlock), .m_axi_awcache(m_awcache), .m_axi_awprot(m_awprot),
    .m_axi_awqos(), .m_axi_awregion(), .m_axi_awuser(), .m_axi_awvalid(m_awvalid), .m_axi_awready(m_awready),
    .m_axi_wdata(m_wdata), .m_axi_wstrb(m_wstrb), .m_axi_wlast(m_wlast), .m_axi_wuser(),
    .m_axi_wvalid(m_wvalid), .m_axi_wready(m_wready),
    .m_axi_bid(m_bid), .m_axi_bresp(m_bresp), .m_axi_buser(1'b0), .m_axi_bvalid(m_bvalid), .m_axi_bready(m_bready),
    .m_axi_arid(m_arid), .m_axi_araddr(m_araddr), .m_axi_arlen(m_arlen), .m_axi_arsize(m_arsize),
    .m_axi_arburst(m_arburst), .m_axi_arlock(m_arlock), .m_axi_arcache(m_arcache), .m_axi_arprot(m_arprot),
    .m_axi_arqos(), .m_axi_arregion(), .m_axi_aruser(), .m_axi_arvalid(m_arvalid), .m_axi_arready(m_arready),
    .m_axi_rid(m_rid), .m_axi_rdata(m_rdata), .m_axi_rresp(m_rresp), .m_axi_rlast(m_rlast),
    .m_axi_ruser(1'b0), .m_axi_rvalid(m_rvalid), .m_axi_rready(m_rready)
  );

  axi_ram #(
    .DATA_WIDTH(32),
    .ADDR_WIDTH(8),
    .ID_WIDTH(4)
  ) u_ram (
    .clk(clk), .rst(rst),
    .s_axi_awid(m_awid), .s_axi_awaddr(m_awaddr), .s_axi_awlen(m_awlen), .s_axi_awsize(m_awsize),
    .s_axi_awburst(m_awburst), .s_axi_awlock(m_awlock), .s_axi_awcache(m_awcache), .s_axi_awprot(m_awprot),
    .s_axi_awvalid(m_awvalid), .s_axi_awready(m_awready),
    .s_axi_wdata(m_wdata), .s_axi_wstrb(m_wstrb), .s_axi_wlast(m_wlast), .s_axi_wvalid(m_wvalid), .s_axi_wready(m_wready),
    .s_axi_bid(m_bid), .s_axi_bresp(m_bresp), .s_axi_bvalid(m_bvalid), .s_axi_bready(m_bready),
    .s_axi_arid(m_arid), .s_axi_araddr(m_araddr), .s_axi_arlen(m_arlen), .s_axi_arsize(m_arsize),
    .s_axi_arburst(m_arburst), .s_axi_arlock(m_arlock), .s_axi_arcache(m_arcache), .s_axi_arprot(m_arprot),
    .s_axi_arvalid(m_arvalid), .s_axi_arready(m_arready),
    .s_axi_rid(m_rid), .s_axi_rdata(m_rdata), .s_axi_rresp(m_rresp), .s_axi_rlast(m_rlast),
    .s_axi_rvalid(m_rvalid), .s_axi_rready(m_rready)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  integer beat;
  initial begin
    rst = 1'b1;
    s_awid = 0; s_awaddr = 0; s_awlen = 0; s_awsize = 3'd2; s_awburst = 2'd1;
    s_awlock = 0; s_awcache = 0; s_awprot = 0; s_awvalid = 0;
    s_wdata = 0; s_wstrb = 4'hF; s_wlast = 0; s_wvalid = 0; s_bready = 1'b1;
    s_arid = 0; s_araddr = 0; s_arlen = 0; s_arsize = 3'd2; s_arburst = 2'd1;
    s_arlock = 0; s_arcache = 0; s_arprot = 0; s_arvalid = 0; s_rready = 1'b1;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    @(posedge clk);

    s_awid = 4'h3; s_awaddr = 8'h20; s_awlen = 8'd2; s_awvalid = 1'b1;
    @(posedge clk);
    while (!s_awready) @(posedge clk);
    s_awvalid = 1'b0;

    for (beat = 0; beat < 3; beat = beat + 1) begin
      s_wdata = 32'hCAFE_0000 + beat;
      s_wlast = (beat == 2);
      s_wvalid = 1'b1;
      @(posedge clk);
      while (!s_wready) @(posedge clk);
    end
    s_wvalid = 1'b0; s_wlast = 1'b0;
    while (!s_bvalid) @(posedge clk);
    #1 $display("FIFO_B id=%h resp=%b", s_bid, s_bresp);
    @(posedge clk);

    s_arid = 4'h7; s_araddr = 8'h20; s_arlen = 8'd2; s_arvalid = 1'b1;
    @(posedge clk);
    while (!s_arready) @(posedge clk);
    s_arvalid = 1'b0;
    for (beat = 0; beat < 3; beat = beat + 1) begin
      while (!s_rvalid) @(posedge clk);
      #1 $display("FIFO_R %0d id=%h data=%h last=%b", beat, s_rid, s_rdata, s_rlast);
      @(posedge clk);
    end
    $finish;
  end
endmodule
