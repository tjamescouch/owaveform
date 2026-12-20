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

function literal(value: number, width: number, signed: boolean, bigValue?: bigint): string {
  if (width > 32 || bigValue !== undefined) {
    const mask = (1n << BigInt(width)) - 1n;
    const bv = (bigValue ?? BigInt(value >>> 0)) & mask;
    return `${width}'${signed ? 'sh' : 'h'}${bv.toString(16)}`;
  }
  if (signed) return value < 0 ? `(-${width}'sd${-value})` : `${width}'sd${value}`;
  return `${width}'d${value >>> 0}`;
}

export function emitVerilog(nl: Netlist): string {
  // Flattened submodule and generate-block names carry `.` or `[...]`
  // (`rx0.state`, `loop[0].tap`). Map any non-identifier name to a collision-free
  // legal Verilog identifier while leaving plain identifiers unchanged.
  const rawNamed = [
    ...nl.ports.map((p) => p.name),
    ...nl.regs.map((r) => r.name),
    ...nl.wires.map((w) => w.name),
    ...nl.externs.map((x) => x.name),
    ...nl.memories.map((m) => m.name),
  ];
  const plainRe = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
  const usedNames = new Set<string>(rawNamed.filter((nm) => plainRe.test(nm)));
  const idMap = new Map<string, string>();
  const id = (raw: string): string => {
    if (plainRe.test(raw)) return raw;
    const hit = idMap.get(raw);
    if (hit !== undefined) return hit;
    let base = raw.replace(/[^a-zA-Z0-9_$]+/g, '__').replace(/^([0-9$])/, '_$1');
    if (!base) base = '_sig';
    let cand = base;
    let suffix = 1;
    while (usedNames.has(cand)) cand = `${base}_${suffix++}`;
    usedNames.add(cand);
    idMap.set(raw, cand);
    return cand;
  };
  for (const nm of rawNamed) id(nm);

  // generated net names must not collide with the design's own (F2)
  const named = [...usedNames];
  let prefix = 'n';
  while (named.some((t) => new RegExp(`^${prefix}\\d+$`).test(t))) prefix += '_';
  const n = (netId: number): string => `${prefix}${netId}`;
  const lines: string[] = [];
  lines.push(`module ${nl.name}(${nl.ports.map((p) => id(p.name)).join(', ')});`);

  for (const p of nl.ports) lines.push(decl(p.dir, p.width, p.signed, id(p.name)));
  const portNames = new Set(nl.ports.map((p) => p.name));
  for (const r of nl.regs) lines.push(decl('reg', r.width, r.signed, id(r.name)));
  for (const w of nl.wires)
    if (!portNames.has(w.name)) lines.push(decl('wire', w.width, w.signed, id(w.name)));
  // signals that are read but never driven keep their declarations (F5)
  for (const x of nl.externs)
    lines.push(decl(x.reg ? 'reg' : 'wire', x.width, x.signed, id(x.name)));
  for (const m of nl.memories)
    lines.push(
      `  reg ${m.signed ? 'signed ' : ''}${range(m.width)}${id(m.name)} [${m.base}:${m.base + m.size - 1}];`,
    );
  for (const net of nl.nets) lines.push(decl('wire', net.width, net.signed, n(net.id)));
  lines.push('');

  // a part reference is plain when the net is already exactly that width;
  // slicing a scalar (width-1) wire would be illegal Verilog
  const part = (netId: number, width: number): string =>
    nl.nets[netId].width === width ? n(netId) : `${n(netId)}[${width - 1}:0]`;

  const rhs = (c: Cell): string => {
    switch (c.kind) {
      case 'const':
        return literal(c.value, c.width, c.signed, c.bigValue);
      case 'sig':
        return id(c.name);
      case 'slice':
        return `${id(c.name)}[${c.msb}:${c.lsb}]`;
      case 'bitsel':
        return `${id(c.name)}[${n(c.idx)}]`;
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
        return `${id(c.mem)}[${n(c.addr)}]`;
      case 'cast':
        return n(c.a);
    }
  };
  for (const c of nl.cells) lines.push(`  assign ${n(c.out)} = ${rhs(c)};`);
  lines.push('');
  for (const w of nl.wires) lines.push(`  assign ${id(w.name)} = ${n(w.drive)};`);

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
    const cId = id(clk);
    const aId = arst ? { sig: id(arst.sig), edge: arst.edge } : undefined;
    const key = aId ? `${edge} ${cId} / ${aId.edge} ${aId.sig}` : `${edge} ${cId}`;
    let d = domains.get(key);
    if (!d)
      domains.set(
        key,
        (d = {
          sens: aId ? `${edge} ${cId} or ${aId.edge} ${aId.sig}` : `${edge} ${cId}`,
          arst: aId,
          resets: [],
          flops: [],
          mems: [],
        }),
      );
    return d;
  };
  for (const f of nl.dffs) {
    const d = domain(f.clk, f.edge, f.arst);
    if (f.arst) {
      const rw = regWidth.get(f.q) ?? 32;
      const rstLit =
        rw > 32 || f.arst.bigValue !== undefined
          ? `${rw}'h${((f.arst.bigValue ?? BigInt(f.arst.value >>> 0)) & ((1n << BigInt(rw)) - 1n)).toString(16)}`
          : `${rw}'d${f.arst.value >>> 0}`;
      d.resets.push(`      ${id(f.q)} <= ${rstLit};`);
    }
    d.flops.push(`${id(f.q)} <= ${n(f.d)};`);
  }
  for (const m of nl.memWrites) {
    const w = `${id(m.mem)}[${n(m.addr)}] <= ${n(m.data)};`;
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
      lines.push(`    ${id(m.name)}[${w.idx}] = ${literal(w.value, m.width, false)};`);
    lines.push('  end');
  }

  lines.push('endmodule');
  return lines.join('\n') + '\n';
}
