/*
 * VCD writer: emits a document from per-signal change lists. Scopes are
 * rebuilt from dotted names (u0.q -> $scope module u0). Streaming via the
 * optional onChunk sink; otherwise returns the whole text.
 */
import type { VcdChange } from './reader.js';

export interface WriteVcdInput {
  /** `lsb` is the declared lowest index of a vector, 0 when absent */
  signals: { name: string; width: number; lsb?: number }[];
  /** per-signal [time, value, xmask?, wideVal?, wideX?][] — times ascending; x bits emit as 'x' */
  changes: Map<string, VcdChange[]>;
  endTime: number;
  timescale?: string; // e.g. "1ns"
  date?: string;
  version?: string;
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
  emit(`$scope module top $end\n`);
  emitScope(root);
  emit(`$upscope $end\n`);
  emit(`$enddefinitions $end\n`);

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

  // k-way merge of change lists by time
  const cursors = input.signals
    .map((sig) => ({ sig, list: input.changes.get(sig.name) ?? [], i: 0 }))
    .filter((c) => c.list.length > 0);

  // initial values at #0 ($dumpvars)
  emit(`#0\n$dumpvars\n`);
  for (const sig of input.signals) {
    const list = input.changes.get(sig.name) ?? [];
    const at0 = list.length && list[0][0] === 0 ? list[0] : null;
    emit(valChange(sig.name, sig.width, at0));
  }
  emit(`$end\n`);
  for (const c of cursors) if (c.list[0][0] === 0) c.i = 1;

  let time = 0;
  for (;;) {
    let next = Infinity;
    for (const c of cursors) if (c.i < c.list.length) next = Math.min(next, c.list[c.i][0]);
    if (next === Infinity) break;
    time = next;
    emit(`#${time}\n`);
    for (const c of cursors) {
      while (c.i < c.list.length && c.list[c.i][0] === time) {
        emit(valChange(c.sig.name, c.sig.width, c.list[c.i]));
        c.i++;
      }
    }
  }
  if (input.endTime > time) emit(`#${input.endTime}\n`);
  return parts.join('');
}
