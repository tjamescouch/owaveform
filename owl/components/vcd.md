# vcd

chunk-streaming value change dump parser and 4-state writer with zero dom dependencies.

## state

- streaming tokenizer state buffering partial chunks across `$scope`/`$upscope`, `$var`, `$timescale`, `$enddefinitions`, `#timestamp` markers, and scalar or vector value changes
- parsed `VcdDoc`: hierarchical `VcdVar[]` metadata (`id`, `name`, `path`, `width`, `lsb`, `msb`), parsed `timescale` (`{ n, unit }` or `null`), per-path `ChangeList` maps (`[time, low32Val, low32Xmask, wideValHex?, wideXHex?]`), `endTime`, `warnings`, `sawXZ` set, and `truncated` signal set

## capabilities

- parse arbitrary chunked VCD streams (`push(chunk)` / `end()` or one-shot `parseVcd(text)`) produced by Icarus Verilog, Verilator, hardware logic analyzers, and `@owaveform/vcd`, tolerating printable identifier codes that start with `$`, aliased identifier codes across scopes, mid-body `$comment` blocks, `[msb:lsb]` variable suffixes, and non-monotonic timestamps (clamped with a warning)
- left-extend short vector change records per IEEE 1364 (`bZ` or `bx` fills upper bits with unknown; `b0` or `b1` zero-extends) and coalesce multiple changes to the same variable at one timestamp to the final value
- preserve full 4-state value and `xmask` bit planes for vectors up to `4,096` bits (`MAX_VCD_WIDTH`), truncating vectors wider than `4,096` bits to their low `4,096` bits and recording their paths in `truncated` [partial: `z` bits map into `xmask` on import and are not distinguished from `x` in change lists]
- parse and return `$timescale` metadata on `VcdDoc` [partial: timestamps remain in raw integer VCD ticks without rescaling across timescale units]
- skip `$var real` variables cleanly without aborting stream ingestion [not-implemented: real-valued VCD waveform tracks are not imported]
- serialize 4-state narrow and wide (`> 32`-bit) signal change maps and declared `[msb:lsb]` ranges back to standard VCD text (`writeVcd`)

## interfaces

exposes:

- `VcdParser` (`push(chunk)`, `end()`) - chunk-streaming VCD reader
- `parseVcd(text)` - convenience full-string VCD parser returning `VcdDoc`
- `writeVcd({ signals, changes, endTime, timescale? })` - 4-state VCD serializer

## invariants

- round-tripping any definite or `x`-containing `<= 4,096`-bit simulation trace through `writeVcd` and `parseVcd` preserves every timestamp, signal width, declared `[msb:lsb]` range, `value` plane, and `xmask` plane bit-for-bit
- value-change identifier tokens are matched before `$`-directive dispatch during body parsing so single-character `$` identifier codes emitted by Icarus Verilog never corrupt stream state
