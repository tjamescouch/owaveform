# board-bringup-and-capture

how the browser connects to an ecp5 fpga over webhid, programs volatile sram or persistent spi flash, and captures live silicon waveforms over `JTAGG`.

## flow

1. The user opens `Board -> Connect FPGA (WebHID)…`; `WebHidTransport.request()` prompts for a matching CMSIS-DAP or `iCELink` (`0x1d50:0x602b`) USB HID probe and opens a 64-byte report session.
2. `probeFpgaBoard` selects the JTAG channel (using Vendor13 `0x8D` channel selection on `iCELink`), resets the IEEE 1149.1 TAP, reads the 32-bit ECP5 `IDCODE` (`0xE0`), decodes the status register (`0x3C`: `DONE`, `FAIL`, `BUSY`, `CNF_CHK_MASK`), identifies any attached SPI NOR flash on `iCELink`, and updates `#boardSummary`.
3. When the user picks `Load SRAM (.bit)…`, `parseLatticeBitstream` validates the `0xFF00` header, `0xB3BDFFFF` preamble, and optional `VERIFY_ID` (`0xE2`), and `programEcp5Sram` compares `VERIFY_ID` against the live JTAG `IDCODE`, enables ISC configuration, shifts bit-reversed payload frames via `LSC_BITSTREAM_BURST` (`0x7A`), exits ISC, and confirms `CNF_CHK_MASK == 0` and `DONE == 1`.
4. When the user picks `Flash SPI (.bit)…` on an `iCELink` board and confirms the prompt, `programIcelinkSpiFlash` streams the bitstream in `4 KB` sectors (`CMD_RAM_WRITE` + `CMD_FLASH_WRITE_SECTOR`), touching only sectors covered by the image.
5. To instrument RTL signals for cycle-accurate capture, the user clicks `Generate JTAGG probe (.v)…`; `generateJtagLaVerilog` packs the currently displayed non-clock waveform signals and chosen `LA capture depth` (`4`..`1024`) into an `owave_jtag_la` ECP5 `JTAGG` (`ER1 0x32`) ring-buffer module with a 64-bit `'OWLA'` (`0x4F574C41`) header, downloads `owave_jtag_la.v`, and prints an instantiation snippet to `#console`.
6. Once the instrumented bitstream is running on silicon, clicking `Capture OWLA trace` shifts the `ER1` ring buffer over JTAG, aligns 0/1-bit `JCE1` capture edges using `OWLA_MAGIC`, unpacks per-cycle signal vectors into `writeVcd`, parses the resulting VCD, and displays every `silicon.*` signal in `wave-view`.
7. Alternatively, without rebuilding RTL, clicking `Poll live ER1 register (32x)` shifts `32` timed snapshots of an existing 128-bit `ER1` debug register (`pollEr1RegisterToVcd`) into a VCD trace and opens all decoded fields in `wave-view`.

## failure modes

- **Browser lacks WebHID or user cancels device picker**: `WebHidTransport.request()` rejects and `app` reports the error in `#status` and `#parseErr` without altering active waveforms.
- **Bitstream `VERIFY_ID` mismatches target ECP5 `IDCODE` or header is malformed**: `parseLatticeBitstream` or `programEcp5Sram` throws before entering configuration erase/burst, leaving the FPGA's existing configuration undisturbed.
- **CRC error or `DONE == 0` after SRAM burst**: `programEcp5Sram` reads `READ_STATUS` (`0x3C`), detects `cfgCheckError != 0` or `!done`, marks the status bar in error state, and throws a diagnostic message with the decoded status flags.
- **Persistent SPI flash requested on a non-`iCELink` CMSIS-DAP probe or user cancels confirmation**: `flashBitstreamToSpi` refuses before issuing any flash command (`Persistent 4 KB sector SPI flash requires an iCELink probe` or `SPI flash cancelled`).
- **No `owave_jtag_la` core present in the running FPGA during `Capture OWLA trace`**: `decodeOwlaFrameToVcd` fails to find `0x4F574C41` (`'OWLA'`) at either 0-bit or 1-bit shift alignment and throws an explicit magic-mismatch error.
