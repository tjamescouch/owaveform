module tb;
  reg clk, rst;
  reg s_hdr_valid;
  wire s_hdr_ready;
  reg [47:0] s_dest_mac, s_src_mac;
  reg [15:0] s_eth_type;
  reg [7:0] s_tdata;
  reg s_tvalid, s_tlast;
  wire s_tready;

  wire [7:0] axis_tdata;
  wire axis_tvalid, axis_tready, axis_tlast, axis_tuser;

  wire m_hdr_valid;
  wire [47:0] m_dest_mac, m_src_mac;
  wire [15:0] m_eth_type;
  wire [7:0] m_tdata;
  wire m_tvalid, m_tlast, m_tuser;
  wire tx_busy, rx_busy, rx_err;

  eth_axis_tx #(.DATA_WIDTH(8)) u_tx (
    .clk(clk), .rst(rst),
    .s_eth_hdr_valid(s_hdr_valid), .s_eth_hdr_ready(s_hdr_ready),
    .s_eth_dest_mac(s_dest_mac), .s_eth_src_mac(s_src_mac), .s_eth_type(s_eth_type),
    .s_eth_payload_axis_tdata(s_tdata), .s_eth_payload_axis_tkeep(1'b1),
    .s_eth_payload_axis_tvalid(s_tvalid), .s_eth_payload_axis_tready(s_tready),
    .s_eth_payload_axis_tlast(s_tlast), .s_eth_payload_axis_tuser(1'b0),
    .m_axis_tdata(axis_tdata), .m_axis_tkeep(), .m_axis_tvalid(axis_tvalid),
    .m_axis_tready(axis_tready), .m_axis_tlast(axis_tlast), .m_axis_tuser(axis_tuser),
    .busy(tx_busy)
  );

  eth_axis_rx #(.DATA_WIDTH(8)) u_rx (
    .clk(clk), .rst(rst),
    .s_axis_tdata(axis_tdata), .s_axis_tkeep(1'b1), .s_axis_tvalid(axis_tvalid),
    .s_axis_tready(axis_tready), .s_axis_tlast(axis_tlast), .s_axis_tuser(axis_tuser),
    .m_eth_hdr_valid(m_hdr_valid), .m_eth_hdr_ready(1'b1),
    .m_eth_dest_mac(m_dest_mac), .m_eth_src_mac(m_src_mac), .m_eth_type(m_eth_type),
    .m_eth_payload_axis_tdata(m_tdata), .m_eth_payload_axis_tkeep(),
    .m_eth_payload_axis_tvalid(m_tvalid), .m_eth_payload_axis_tready(1'b1),
    .m_eth_payload_axis_tlast(m_tlast), .m_eth_payload_axis_tuser(m_tuser),
    .busy(rx_busy), .error_header_early_termination(rx_err)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  always @(posedge clk) begin
    if (m_hdr_valid)
      $display("RX_HDR dst=%h src=%h type=%h", m_dest_mac, m_src_mac, m_eth_type);
    if (m_tvalid)
      $display("RX_DAT b=%h last=%b err=%b", m_tdata, m_tlast, rx_err);
  end

  integer i;
  initial begin
    rst = 1'b1; s_hdr_valid = 1'b0; s_tvalid = 1'b0; s_tlast = 1'b0; s_tdata = 8'h0;
    s_dest_mac = 48'h0123_4567_89AB;
    s_src_mac  = 48'hFE_DC_BA_98_76_54;
    s_eth_type = 16'h0800;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    @(posedge clk);

    s_hdr_valid = 1'b1;
    @(posedge clk);
    while (!s_hdr_ready) @(posedge clk);
    s_hdr_valid = 1'b0;

    for (i = 0; i < 6; i = i + 1) begin
      s_tdata = 8'hA0 + i;
      s_tvalid = 1'b1;
      s_tlast = (i == 5);
      @(posedge clk);
      while (!s_tready) @(posedge clk);
    end
    s_tvalid = 1'b0; s_tlast = 1'b0;
    repeat (25) @(posedge clk);
    $finish;
  end
endmodule
