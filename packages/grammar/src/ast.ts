// AST shapes produced by verilog.pegjs. The grammar is the source of truth;
// these types describe its output, they do not drive it.

export interface Loc {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

export interface Module {
  type: 'module';
  name: string;
  ports: PortItem[];
  items: Item[];
}

export type PortItem = AnsiPort | PlainPort;

export interface AnsiPort {
  type: 'ansi';
  dir: Direction;
  kind: NetKind | null;
  range: Range | null;
  name: string;
}

export interface PlainPort {
  type: 'plain';
  name: string;
}

export type Direction = 'input' | 'output' | 'inout';
export type NetKind = 'wire' | 'reg';

export type Item = Decl | Assign | Always;

export interface Decl {
  type: 'decl';
  dir: Direction | null;
  kind: NetKind | null;
  range: Range | null;
  names: string[];
  inits?: { name: string; init: Expr | null }[];
}

export interface Assign {
  type: 'assign';
  lv: LValue;
  expr: Expr;
  loc: Loc;
}

export interface Always {
  type: 'always';
  sens: SensItem[];
  body: Stmt;
  loc: Loc;
}

export interface SensItem {
  edge: 'posedge' | 'negedge';
  sig: string;
}

export type Stmt = Block | If | Nba | Ba;

export interface Block {
  type: 'block';
  stmts: Stmt[];
}

export interface If {
  type: 'if';
  cond: Expr;
  then: Stmt;
  else: Stmt | null;
}

export interface Nba {
  type: 'nba';
  lv: LValue;
  expr: Expr;
  loc: Loc;
}

export interface Ba {
  type: 'ba';
  lv: LValue;
  expr: Expr;
  loc: Loc;
}

export interface LValue {
  name: string;
  sel: Select | null;
}

export type Select = PartSelect | BitSelect;

export interface PartSelect {
  type: 'part';
  msb: Expr;
  lsb: Expr;
}

export interface BitSelect {
  type: 'bit';
  idx: Expr;
}

export interface Range {
  msb: Expr;
  lsb: Expr;
}

export type Expr = Num | Id | Sel | Unary | Binary | Cond | Concat;

export interface Num {
  type: 'num';
  width: number;
  value: number;
}

export interface Id {
  type: 'id';
  name: string;
}

export interface Sel {
  type: 'sel';
  name: string;
  sel: Select;
}

export interface Unary {
  type: 'un';
  op: '~' | '!' | '-' | '&' | '|' | '^';
  e: Expr;
}

export interface Binary {
  type: 'bin';
  op: string;
  l: Expr;
  r: Expr;
}

export interface Cond {
  type: 'cond';
  c: Expr;
  t: Expr;
  f: Expr;
}

export interface Concat {
  type: 'concat';
  parts: Expr[];
}
