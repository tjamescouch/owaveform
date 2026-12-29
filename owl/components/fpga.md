# fpga

zero-dependency jtag programmer for lattice ecp5 sram and spi nor flash, paired with a dual-mode `JTAGG` silicon logic analyzer.

## state

- 64-byte HID report transport session connected to an ARM CMSIS-DAP v1 JTAG probe or Muse Lab `iCELink` probe (`0x1d50:0x602b`)
- IEEE 1149.1 TAP state machine tracker and probed board status (board name, ECP5 device name, 32-bit `IDCODE`, decoded status flags `DONE`/`FAIL`/`BUSY`/`CNF_CHK_MASK`, `iCELink` capability flag, and optional SPI NOR flash identity)
- parsed Lattice `.bit` payload (comment header metadata, optional `VERIFY_ID` `0xE2` target `IDCODE`, and raw configuration frame slice)

## capabilities

- frame ARM CMSIS-DAP v1 JTAG commands and `iCELink` Vendor13 (`0x8D`) JTAG/SPI channel commands over an injectable 64-byte HID transport [partial: live browser hardware access requires WebHID (`navigator.hid`), available in Chromium-based desktop browsers over `https://` or `localhost`]
- validate Lattice ECP5 `.bit` headers (`0xFF00`), preambles (`0xB3BDFFFF`), and embedded `VERIFY_ID` (`0xE2`) fields before touching target silicon
- probe connected ECP5 devices (`LFE5U-12F/25F/45F/85F` and `LFE5UM` variants), read 32-bit JTAG `IDCODE` (`0xE0`) and status register (`0x3C`), and load volatile SRAM via LSB-first bit-reversed `LSC_BITSTREAM_BURST` (`0x7A`), verifying `CNF_CHK_MASK == 0` and `DONE == 1`
- write persistent bitstreams to `iCELink` SPI NOR flash in minimal `4 KB` sectors instead of erasing the entire flash chip [partial: persistent SPI flash programming requires an `iCELink` Vendor13 probe (`0x1d50:0x602b`); generic CMSIS-DAP probes support volatile SRAM programming and `JTAGG` capture only]
- generate a self-contained synthesizable Verilog logic-analyzer core (`owave_jtag_la` using ECP5 `JTAGG` `ER1 0x32`) with a 64-bit `'OWLA'` (`0x4F574C41`) framing header, shift out captured multi-cycle silicon ring buffers with automatic 0/1-bit `JCE1` edge alignment, and convert directly to VCD
- sample live 128-bit `ER1` debug shift registers repeatedly (including `sel2rtl` hardware telemetry fields) into a VCD trace with zero RTL rebuild
- stream high-throughput multi-megabit silicon traces and program onboard Lattice ECP5 (`LFE5U-12F`/`25F`/`45F`) targets over WebUSB bulk endpoints [not-implemented: Great Scott Gadgets Cynthion High-Speed USB 2.0 (480 Mbps) & ECP5 target preset for live silicon logic-analyzer streaming]

## interfaces

exposes:

- pluggable WebHID and mockable CMSIS-DAP / `iCELink` JTAG transport stack
- Lattice `.bit` parser and validator
- ECP5 board probe, volatile SRAM programmer, and `iCELink` 4 KB sector SPI NOR flash programmer
- `owave_jtag_la` Verilog generator, multi-cycle `'OWLA'` ring-buffer VCD capture, and live `ER1` register polling VCD capture

depends on:

- [vcd](vcd.md) to serialize captured `'OWLA'` ring buffers and polled `ER1` snapshots

## invariants

- `@owaveform/fpga` has zero external npm runtime dependencies so it inlines cleanly into the standalone single-file `dist/waveform.html` build
- volatile SRAM programming aborts before shifting configuration frames whenever a bitstream's embedded `VERIFY_ID` mismatches the target ECP5's live JTAG `IDCODE`
- `'OWLA'` trace decoding rejects shifted frames whose 32-bit magic header (tested at 0-bit and 1-bit `JCE1` alignment) does not equal `0x4F574C41` (`'OWLA'`)
