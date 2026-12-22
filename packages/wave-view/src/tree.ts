/*
 * Display model: hierarchy tree derived from dotted signal names, with
 * collapse state, search filtering, and manual leaf ordering. Pure — the
 * component renders whatever rows() returns, one lane per row.
 */

export interface SignalDef {
  name: string;
  width: number;
  /** declared lowest index, 0 when absent */
  lsb?: number;
  isClk: boolean;
}

export type Row = ScopeRow | SignalRow;

export interface ScopeRow {
  kind: 'scope';
  path: string;
  name: string;
  depth: number;
  collapsed: boolean;
}

export interface SignalRow {
  kind: 'signal';
  sig: SignalDef;
  depth: number;
  /** a hidden signal, listed only because hidden ones are being shown */
  hidden?: boolean;
}

interface Node {
  path: string;
  name: string;
  scopes: Map<string, Node>;
  signals: SignalDef[];
}

function buildTree(sigs: SignalDef[]): Node {
  const root: Node = { path: '', name: '', scopes: new Map(), signals: [] };
  for (const sig of sigs) {
    const segs = sig.name.split('.');
    segs.pop();
    let node = root;
    let path = '';
    for (const s of segs) {
      path = path ? path + '.' + s : s;
      let child = node.scopes.get(s);
      if (!child) {
        child = { path, name: s, scopes: new Map(), signals: [] };
        node.scopes.set(s, child);
      }
      node = child;
    }
    node.signals.push(sig);
  }
  return root;
}

export interface RowsOptions {
  collapsed: Set<string>;
  /** case-insensitive substring over the full dotted name; '' = no filter */
  filter: string;
  /** manual ordering: signal name -> sort key (stable within scope) */
  order?: Map<string, number>;
  /** signals the user hid, by full dotted name; they get no row ... */
  hidden?: Set<string>;
  /** ... unless this is set: then they are listed, marked `hidden` */
  showHidden?: boolean;
}

export function rows(sigs: SignalDef[], opts: RowsOptions): Row[] {
  const { collapsed, filter, order, hidden, showHidden } = opts;
  const q = filter.trim().toLowerCase();
  const match = (s: SignalDef) => q === '' || s.name.toLowerCase().includes(q);

  const collect = (node: Node, depth: number, target: Row[]): boolean => {
    let any = false;
    const sigs = order
      ? [...node.signals].sort((a, b) => (order.get(a.name) ?? 1e9) - (order.get(b.name) ?? 1e9))
      : node.signals;
    for (const sig of sigs) {
      if (!match(sig)) continue;
      if (hidden?.has(sig.name)) {
        if (!showHidden) continue;
        target.push({ kind: 'signal', sig, depth, hidden: true });
      } else {
        target.push({ kind: 'signal', sig, depth });
      }
      any = true;
    }
    for (const child of node.scopes.values()) {
      // collapse is ignored while filtering, so matches are always reachable
      if (q === '' && collapsed.has(child.path)) {
        target.push({ kind: 'scope', path: child.path, name: child.name, depth, collapsed: true });
        any = true;
        continue;
      }
      const sub: Row[] = [];
      if (collect(child, depth + 1, sub)) {
        target.push(
          { kind: 'scope', path: child.path, name: child.name, depth, collapsed: false },
          ...sub,
        );
        any = true;
      }
    }
    return any;
  };

  const out: Row[] = [];
  collect(buildTree(sigs), 0, out);
  return out;
}

/** Signals visible in the given rows, in lane order. */
export function visibleSignals(r: Row[]): SignalDef[] {
  return r.filter((x): x is SignalRow => x.kind === 'signal').map((x) => x.sig);
}
