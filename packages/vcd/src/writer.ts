/*
 * VCD writer: emits a document from per-signal change lists. Scopes are
 * rebuilt from dotted names (u0.q -> $scope module u0). Streaming via the
 * optional onChunk sink; otherwise returns the whole text.
 */
import type { Vcd4StateChange, VcdChange } from './reader.js';

export interface WriteVcdInput {
  /** `lsb` is the declared lowest index of a vector, 0 when absent */
  signals: { name: string; width: number; lsb?: number }[];
  /** per-signal [time, value, xmask?, wideVal?, wideX?][] — times ascending; x bits emit as 'x' */
  changes: Map<string, VcdChange[]>;
  /** optional exact 4-state (`0`/`1`/`x`/`z`) change lists; when present for a signal, `z` bits emit as 'z' */
  fourState?: Map<string, Vcd4StateChange[]>;
  endTime: number;
  timescale?: string; // e.g. "1ns"
  date?: string;
  version?: string;
  /** enclosing root module scope name (defaults to 'top') */
  topScope?: string;
  onChunk?: (chunk: string) => void;
}

function idFor(n: number): string {
  // printable id codes '!'(33) .. '~'(126)
  let s = '';
  do {
    s += String.fromCharCode(33 + (n % 94));
    n = Math.floor(n / 94);
  } while (n > 0);
  return s;
}

interface ScopeNode {
  children: Map<string, ScopeNode>;
  vars: { leaf: string; id: string; width: number; lsb: number }[];
}

export function writeVcd(input: WriteVcdInput): string {
  const parts: string[] = [];
  const sink = input.onChunk ?? ((c: string) => void parts.push(c));
  const emit = (s: string) => sink(s);
  const topScope = input.topScope ?? 'top';

  emit(`$date\n  ${input.date ?? 'unknown'}\n$end\n`);
  emit(`$version\n  ${input.version ?? 'owaveform'}\n$end\n`);
  emit(`$timescale ${input.timescale ?? '1ns'} $end\n`);

  // scope tree from dotted names
  const root: ScopeNode = { children: new Map(), vars: [] };
  const ids = new Map<string, string>();
  input.signals.forEach((sig, i) => {
    const id = idFor(i);
    ids.set(sig.name, id);
    const segs = sig.name.split('.');
    const leaf = segs.pop()!;
    let node = root;
    for (const s of segs) {
      let child = node.children.get(s);
      if (!child) {
        child = { children: new Map(), vars: [] };
        node.children.set(s, child);
      }
      node = child;
    }
    node.vars.push({ leaf, id, width: sig.width, lsb: sig.lsb ?? 0 });
  });

  const emitScope = (node: ScopeNode): void => {
    for (const v of node.vars) {
      const range = v.width > 1 ? ` [${v.lsb + v.width - 1}:${v.lsb}]` : '';
      emit(`$var wire ${v.width} ${v.id} ${v.leaf}${range} $end\n`);
    }
    for (const [name, child] of node.children) {
      emit(`$scope module ${name} $end\n`);
      emitScope(child);
      emit(`$upscope $end\n`);
    }
  };
  emit(`$scope module ${topScope} $end\n`);
  emitScope(root);
  emit(`$upscope $end\n`);
  emit(`$enddefinitions $end\n`);

  const valChange4 = (name: string, width: number, entry: Vcd4StateChange | null): string => {
    const id = ids.get(name)!;
    const bv = entry ? entry.value : 0n;
    const bx = entry ? entry.xmask : 0n;
    const bz = entry ? entry.zmask : 0n;
    if (width === 1) {
      const ch = bz & 1n ? 'z' : bx & 1n ? 'x' : bv & 1n ? '1' : '0';
      return `${ch}${id}\n`;
    }
    const mask = (1n << BigInt(width)) - 1n;
    const mv = bv & mask;
    const mx = bx & mask;
    const mz = bz & mask;
    if (mx === 0n && mz === 0n) return `b${mv.toString(2)} ${id}\n`;
    let bits = '';
    for (let i = width - 1; i >= 0; i--) {
      const bit = 1n << BigInt(i);
      bits += mz & bit ? 'z' : mx & bit ? 'x' : mv & bit ? '1' : '0';
    }
    return `b${bits} ${id}\n`;
  };

  const valChange = (name: string, width: number, entry: VcdChange | null): string => {
    const id = ids.get(name)!;
    const value = entry ? entry[1] : 0;
    const xmask = entry ? (entry[2] ?? 0) : 0;
    if (width === 1) return `${xmask & 1 ? 'x' : value & 1}${id}\n`;
    if (width > 32) {
      const mask = (1n << BigInt(width)) - 1n;
      const rawV = entry?.[3];
      const rawX = entry?.[4];
      const bv = (rawV !== undefined ? BigInt(rawV) : BigInt(value >>> 0)) & mask;
      const bx = (rawX !== undefined ? BigInt(rawX) : BigInt(xmask >>> 0)) & mask;
      if (bx === 0n) return `b${bv.toString(2)} ${id}\n`;
      let bits = '';
      for (let i = width - 1; i >= 0; i--) {
        const bi = BigInt(i);
        bits += (bx >> bi) & 1n ? 'x' : String((bv >> bi) & 1n);
      }
      return `b${bits} ${id}\n`;
    }
    if (!xmask) return `b${(value >>> 0).toString(2)} ${id}\n`;
    let bits = '';
    for (let i = width - 1; i >= 0; i--) {
      bits += (xmask >>> i) & 1 ? 'x' : ((value >>> i) & 1).toString();
    }
    return `b${bits} ${id}\n`;
  };

  type Cursor =
    | { kind: '4'; sig: { name: string; width: number }; list: Vcd4StateChange[]; i: number }
    | { kind: '2'; sig: { name: string; width: number }; list: VcdChange[]; i: number };

  const cursors: Cursor[] = input.signals.map((sig): Cursor => {
    const list4 = input.fourState?.get(sig.name);
    if (list4) return { kind: '4', sig, list: list4, i: 0 };
    return { kind: '2', sig, list: input.changes.get(sig.name) ?? [], i: 0 };
  });

  // initial values at #0 ($dumpvars)
  emit(`#0\n$dumpvars\n`);
  for (const c of cursors) {
    if (c.kind === '4') {
      const at0 = c.list.length && c.list[0].time === 0 ? c.list[0] : null;
      emit(valChange4(c.sig.name, c.sig.width, at0));
      if (at0) c.i = 1;
    } else {
      const at0 = c.list.length && c.list[0][0] === 0 ? c.list[0] : null;
      emit(valChange(c.sig.name, c.sig.width, at0));
      if (at0) c.i = 1;
    }
  }
  emit(`$end\n`);

  const active = cursors.filter((c) => c.i < c.list.length);
  const timeOf = (c: Cursor): number => (c.kind === '4' ? c.list[c.i].time : c.list[c.i][0]);

  let time = 0;
  for (;;) {
    let next = Infinity;
    for (const c of active) if (c.i < c.list.length) next = Math.min(next, timeOf(c));
    if (next === Infinity) break;
    time = next;
    emit(`#${time}\n`);
    for (const c of active) {
      while (c.i < c.list.length && timeOf(c) === time) {
        if (c.kind === '4') emit(valChange4(c.sig.name, c.sig.width, c.list[c.i]));
        else emit(valChange(c.sig.name, c.sig.width, c.list[c.i]));
        c.i++;
      }
    }
  }
  if (input.endTime > time) emit(`#${input.endTime}\n`);
  return parts.join('');
}
