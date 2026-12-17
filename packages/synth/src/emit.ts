// Netlist -> Verilog. Every cell becomes one continuous assign to an
// exactly-declared wire, so Icarus and our kernel apply identical width
// and signedness rules to each operation (the declared operand widths and
// signedness ARE the IR's); named signals truncate on assignment, as the
// LRM assignment rules make both simulators do.
import type { Cell, Netlist } from './ir.js';

function range(width: number): string {
  return width > 1 ? `[${width - 1}:0] ` : '';
}

function decl(kind: string, width: number, signed: boolean, name: string): string {
  return `  ${kind} ${signed ? 'signed ' : ''}${range(width)}${name};`;
}

function literal(value: number, width: number, signed: boolean): string {
  if (signed) return value < 0 ? `(-${width}'sd${-value})` : `${width}'sd${value}`;
  return `${width}'d${value >>> 0}`;
}

export function emitVerilog(nl: Netlist): string {
  // generated net names must not collide with the design's own (F2)
  const named = [
    ...nl.ports.map((p) => p.name),
    ...nl.regs.map((r) => r.name),
    ...nl.wires.map((w) => w.name),
    ...nl.externs.map((x) => x.name),
    ...nl.memories.map((m) => m.name),
  ];
  let prefix = 'n';
  while (named.some((t) => new RegExp(`^${prefix}\\d+$`).test(t))) prefix += '_';
  const n = (id: number): string => `${prefix}${id}`;
  const lines: string[] = [];
  lines.push(`module ${nl.name}(${nl.ports.map((p) => p.name).join(', ')});`);

  for (const p of nl.ports) lines.push(decl(p.dir, p.width, p.signed, p.name));
  const portNames = new Set(nl.ports.map((p) => p.name));
  for (const r of nl.regs) lines.push(decl('reg', r.width, r.signed, r.name));
  for (const w of nl.wires)
    if (!portNames.has(w.name)) lines.push(decl('wire', w.width, w.signed, w.name));
  // signals that are read but never driven keep their declarations (F5)
  for (const x of nl.externs) lines.push(decl(x.reg ? 'reg' : 'wire', x.width, x.signed, x.name));
  for (const m of nl.memories)
    lines.push(
      `  reg ${m.signed ? 'signed ' : ''}${range(m.width)}${m.name} [${m.base}:${m.base + m.size - 1}];`,
    );
  for (const net of nl.nets) lines.push(decl('wire', net.width, net.signed, n(net.id)));
  lines.push('');

  // a part reference is plain when the net is already exactly that width;
  // slicing a scalar (width-1) wire would be illegal Verilog
  const part = (id: number, width: number): string =>
    nl.nets[id].width === width ? n(id) : `${n(id)}[${width - 1}:0]`;

  const rhs = (c: Cell): string => {
    switch (c.kind) {
      case 'const':
        return literal(c.value, c.width, c.signed);
      case 'sig':
        return c.name;
      case 'slice':
        return `${c.name}[${c.msb}:${c.lsb}]`;
      case 'bitsel':
        return `${c.name}[${n(c.idx)}]`;
      case 'un':
        return `${c.op}${n(c.a)}`;
      case 'bin':
        return `${n(c.a)} ${c.op} ${n(c.b)}`;
      case 'mux':
        return `${n(c.sel)} ? ${n(c.t)} : ${n(c.f)}`;
      case 'concat':
        return `{${c.parts.map((p) => part(p.net, p.width)).join(', ')}}`;
      case 'repl':
        return `{${c.count}{${part(c.part, c.partWidth)}}}`;
      case 'memrd':
        return `${c.mem}[${n(c.addr)}]`;
      case 'cast':
        return n(c.a);
    }
  };
  for (const c of nl.cells) lines.push(`  assign ${n(c.out)} = ${rhs(c)};`);
  lines.push('');
  for (const w of nl.wires) lines.push(`  assign ${w.name} = ${n(w.drive)};`);

  // one always block per clock domain (clock edge + async reset, if any);
  // flops first, then memory writes in source order (relative order among
  // writes to one memory is meaningful)
  interface Domain {
    sens: string;
    arst?: { sig: string; edge: string };
    resets: string[];
    flops: string[];
    mems: string[];
  }
  const regWidth = new Map(nl.regs.map((r) => [r.name, r.width]));
  const domains = new Map<string, Domain>();
  const domain = (clk: string, edge: string, arst?: { sig: string; edge: string }): Domain => {
    const key = arst ? `${edge} ${clk} / ${arst.edge} ${arst.sig}` : `${edge} ${clk}`;
    let d = domains.get(key);
    if (!d)
      domains.set(
        key,
        (d = {
          sens: arst ? `${edge} ${clk} or ${arst.edge} ${arst.sig}` : `${edge} ${clk}`,
          arst,
          resets: [],
          flops: [],
          mems: [],
        }),
      );
    return d;
  };
  for (const f of nl.dffs) {
    const d = domain(f.clk, f.edge, f.arst);
    if (f.arst) d.resets.push(`      ${f.q} <= ${regWidth.get(f.q) ?? 32}'d${f.arst.value >>> 0};`);
    d.flops.push(`${f.q} <= ${n(f.d)};`);
  }
  for (const m of nl.memWrites) {
    const w = `${m.mem}[${n(m.addr)}] <= ${n(m.data)};`;
    domain(m.clk, m.edge, m.arst).mems.push(m.en === null ? w : `if (${n(m.en)}) ${w}`);
  }
  for (const d of domains.values()) {
    lines.push('');
    lines.push(`  always @(${d.sens}) begin`);
    if (d.arst) {
      const test = d.arst.edge === 'negedge' ? `!${d.arst.sig}` : d.arst.sig;
      lines.push(`    if (${test}) begin`);
      lines.push(...d.resets);
      lines.push(`    end else begin`);
      lines.push(...d.flops.map((s) => `      ${s}`), ...d.mems.map((s) => `      ${s}`));
      lines.push(`    end`);
    } else {
      lines.push(...d.flops.map((s) => `    ${s}`), ...d.mems.map((s) => `    ${s}`));
    }
    lines.push('  end');
  }

  for (const m of nl.memories) {
    if (!m.init.length) continue;
    lines.push('');
    lines.push('  initial begin');
    for (const w of m.init)
      lines.push(`    ${m.name}[${w.idx}] = ${literal(w.value, m.width, false)};`);
    lines.push('  end');
  }

  lines.push('endmodule');
  return lines.join('\n') + '\n';
}
