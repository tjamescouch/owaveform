# fpga

zero-dependency jtag programmer for lattice ecp5 sram and spi nor flash, paired with a dual-mode `JTAGG` silicon logic analyzer.

## state

- 64-byte HID report transport session (`HidTransport`) connected to an ARM CMSIS-DAP v1 JTAG probe or Muse Lab `iCELink` probe (`0x1d50:0x602b`)
- IEEE 1149.1 TAP state machine tracker and probed `FpgaBoardInfo` (`boardName`, `deviceName`, 32-bit `idcode`, decoded ECP5 `READ_STATUS` flags `done`/`fail`/`busy`/`cfgCheckError`, `isIcelink`, and optional SPI NOR `flashName`)
- parsed Lattice `.bit` payload (`ParsedLatticeBitstream`: comment header metadata, optional `VERIFY_ID` `0xE2` target IDCODE, and raw configuration frame slice)

## capabilities

- frame ARM CMSIS-DAP v1 JTAG commands (`DAP_INFO`, `DAP_CONNECT`, `DAP_SWJ_CLK`, `DAP_SWJ_SEQUENCE`, `DAP_JTAG_SEQUENCE`) and `iCELink` Vendor13 (`0x8D`) JTAG/SPI channel commands over an injectable `HidTransport` [partial: live browser hardware access requires WebHID (`navigator.hid`), supported in Chromium-based desktop browsers over HTTPS or localhost]
- validate Lattice ECP5 `.bit` headers (`0xFF00`), preambles (`0xB3BDFFFF`), and embedded `VERIFY_ID` (`0xE2`) fields before touching target silicon
- probe connected ECP5 devices (`LFE5U-12F/25F/45F/85F` and `LFE5UM` variants), read 32-bit JTAG `IDCODE` (`0xE0`) and status register (`0x3C`), and load volatile SRAM via LSB-first bit-reversed `LSC_BITSTREAM_BURST` (`0x7A`), verifying `CNF_CHK_MASK == 0` and `DONE == 1`
- write persistent bitstreams to `iCELink` SPI NOR flash in minimal 4 KB sectors (`CMD_RAM_WRITE` + `CMD_FLASH_WRITE_SECTOR`) instead of erasing the entire flash chip [partial: persistent SPI flash programming requires an `iCELink` Vendor13 probe (`0x1d50:0x602b`); generic CMSIS-DAP probes support volatile SRAM programming and `JTAGG` capture only]
- generate a self-contained synthesizable Verilog logic-analyzer core (`generateJtagLaVerilog` -> `owave_jtag_la` using ECP5 `JTAGG` `ER1 0x32`) with a 64-bit `'OWLA'` (`0x4F574C41`) framing header (`depth`, `sampleWidth`, `captured_done`), shift out captured multi-cycle silicon ring buffers (`captureOwlaTraceToVcd`) with automatic 0/1-bit `JCE1` edge alignment, and convert directly to VCD
- sample live 128-bit `ER1` debug shift registers repeatedly (`pollEr1RegisterToVcd`, including `sel2rtl` `dtop2.v` fields) into a VCD trace with zero RTL rebuild

## interfaces

exposes:

- `WebHidTransport`, `CmsisDapJtag`, `HidTransport` - pluggable WebHID and mockable JTAG transport stack
- `parseLatticeBitstream(bytes)` - validate and slice `.bit` files
- `probeFpgaBoard(jtag)`, `programEcp5Sram(jtag, bytes, onProgress?)`, `programIcelinkSpiFlash(transport, bytes, baseAddr?, onProgress?)` - ECP5 identification and programming APIs
- `generateJtagLaVerilog(options)`, `captureOwlaTraceToVcd(jtag, signals, depth, options?)`, `pollEr1RegisterToVcd(jtag, fields?, options?)` - silicon logic-analyzer generation and VCD capture APIs

depends on:

- [vcd](vcd.md) - serializes captured `'OWLA'` ring buffers and polled `ER1` snapshots via `writeVcd`

## invariants

- `@owaveform/fpga` has zero external npm runtime dependencies so it inlines cleanly into the standalone single-file `dist/waveform.html` build
- `programEcp5Sram` aborts before shifting configuration frames if the bitstream's embedded `VERIFY_ID` does not match the target ECP5's live JTAG `IDCODE`
- `captureOwlaTraceToVcd` rejects shifted frames whose 32-bit magic header (tested at 0-bit and 1-bit `JCE1` alignment) does not equal `0x4F574C41` (`'OWLA'`)
