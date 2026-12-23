module tb;
  reg clk, rst;
  reg [7:0] awaddr, araddr;
  reg [2:0] awprot, arprot;
  reg awvalid, wvalid, bready, arvalid, rready;
  reg [31:0] wdata;
  reg [3:0] wstrb;
  wire awready, wready, bvalid, arready, rvalid;
  wire [1:0] bresp, rresp;
  wire [31:0] rdata;

  axil_ram #(
    .DATA_WIDTH(32),
    .ADDR_WIDTH(8),
    .PIPELINE_OUTPUT(1)
  ) dut (
    .clk(clk), .rst(rst),
    .s_axil_awaddr(awaddr), .s_axil_awprot(awprot), .s_axil_awvalid(awvalid), .s_axil_awready(awready),
    .s_axil_wdata(wdata), .s_axil_wstrb(wstrb), .s_axil_wvalid(wvalid), .s_axil_wready(wready),
    .s_axil_bresp(bresp), .s_axil_bvalid(bvalid), .s_axil_bready(bready),
    .s_axil_araddr(araddr), .s_axil_arprot(arprot), .s_axil_arvalid(arvalid), .s_axil_arready(arready),
    .s_axil_rdata(rdata), .s_axil_rresp(rresp), .s_axil_rvalid(rvalid), .s_axil_rready(rready)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  task axil_write(input [7:0] addr, input [31:0] data, input [3:0] strb);
    begin
      awaddr = addr; awvalid = 1'b1;
      wdata = data; wstrb = strb; wvalid = 1'b1;
      bready = 1'b1;
      @(posedge clk);
      while (!(awready && wready)) @(posedge clk);
      awvalid = 1'b0; wvalid = 1'b0;
      while (!bvalid) @(posedge clk);
      #1 $display("WR addr=%h data=%h strb=%b bresp=%b", addr, data, strb, bresp);
      @(posedge clk);
      bready = 1'b0;
    end
  endtask

  task axil_read(input [7:0] addr);
    begin
      araddr = addr; arvalid = 1'b1; rready = 1'b1;
      @(posedge clk);
      while (!arready) @(posedge clk);
      arvalid = 1'b0;
      while (!rvalid) @(posedge clk);
      #1 $display("RD addr=%h data=%h rresp=%b", addr, rdata, rresp);
      @(posedge clk);
      rready = 1'b0;
    end
  endtask

  initial begin
    rst = 1'b1;
    awaddr = 0; awprot = 0; awvalid = 0;
    wdata = 0; wstrb = 0; wvalid = 0; bready = 0;
    araddr = 0; arprot = 0; arvalid = 0; rready = 0;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    @(posedge clk);

    axil_write(8'h00, 32'hDEAD_BEEF, 4'b1111);
    axil_write(8'h04, 32'h1234_5678, 4'b1111);
    axil_write(8'h00, 32'hAAAA_BBBB, 4'b0101); // byte-masked partial overwrite
    axil_read(8'h00);
    axil_read(8'h04);
    $finish;
  end
endmodule
