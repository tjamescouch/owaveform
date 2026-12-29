# board-bringup-and-capture

how the browser connects to an ecp5 fpga over webhid, programs volatile sram or persistent spi flash, and captures live silicon waveforms over `JTAGG`.

## flow

1. user triggers `Connect FPGA (WebHID)` in [app](../components/app.md); [fpga](../components/fpga.md) prompts for a matching CMSIS-DAP or `iCELink` (`0x1d50:0x602b`) USB HID probe and opens a 64-byte report session.
2. board probing selects the JTAG channel (using Vendor13 `0x8D` channel selection on `iCELink`), resets the IEEE 1149.1 TAP, reads the 32-bit ECP5 `IDCODE` (`0xE0`), decodes the status register (`0x3C`: `DONE`, `FAIL`, `BUSY`, `CNF_CHK_MASK`), identifies any attached SPI NOR flash on `iCELink`, and displays the board summary.
3. when loading volatile SRAM (`.bit`), [fpga](../components/fpga.md) validates the `0xFF00` header, `0xB3BDFFFF` preamble, and optional `VERIFY_ID` (`0xE2`) against the live JTAG `IDCODE`, shifts bit-reversed configuration frames via `LSC_BITSTREAM_BURST` (`0x7A`), exits configuration mode, and verifies `CNF_CHK_MASK == 0` and `DONE == 1`.
4. when flashing persistent SPI NOR (`.bit`) on an `iCELink` board after user confirmation, [fpga](../components/fpga.md) writes the bitstream in minimal `4 KB` sectors, modifying only sectors covered by the image.
5. to instrument RTL signals for cycle-accurate silicon capture, generating a `JTAGG` probe packs the displayed non-clock waveform signals and selected capture depth (`4`..`1024`) into an `owave_jtag_la` ECP5 `JTAGG` (`ER1 0x32`) ring-buffer module with a 64-bit `'OWLA'` (`0x4F574C41`) header, downloads `owave_jtag_la.v`, and prints an instantiation template.
6. once the instrumented bitstream is running on silicon, triggering `'OWLA'` capture shifts the `ER1` ring buffer over JTAG, aligns 0/1-bit `JCE1` capture edges against the `'OWLA'` magic header, serializes per-cycle signal vectors through [vcd](../components/vcd.md), and opens all `silicon.*` signals in [wave-view](../components/wave-view.md).
7. without rebuilding RTL, polling live `ER1` registers shifts `32` timed snapshots of an existing 128-bit `ER1` debug register into VCD and renders all decoded fields in [wave-view](../components/wave-view.md).

## failure modes

- browser lacks WebHID or user cancels device picker: connection rejects cleanly and surfaces the error in the status bar without altering active waveforms.
- bitstream `VERIFY_ID` mismatches target ECP5 `IDCODE` or header is malformed: bitstream loader aborts before entering ISC erase or burst, leaving the FPGA's active configuration untouched.
- CRC error or `DONE == 0` after SRAM burst: programmer reads `READ_STATUS` (`0x3C`), flags the configuration check failure, and reports the decoded status bits.
- persistent SPI flash requested on a generic non-`iCELink` CMSIS-DAP probe or user cancels confirmation: flash programmer refuses before issuing any flash command.
- no `owave_jtag_la` core present in the running FPGA during `'OWLA'` capture: frame decoder fails to match `0x4F574C41` (`'OWLA'`) at either 0-bit or 1-bit shift alignment and raises a magic-mismatch diagnostic.
