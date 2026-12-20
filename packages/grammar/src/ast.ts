// AST shapes produced by verilog.pegjs. The grammar is the source of truth;
// these types describe its output, they do not drive it.

export interface Loc {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

export interface Design {
  type: 'design';
  modules: Module[];
}

export interface Module {
  type: 'module';
  name: string;
  params: HeaderParam[];
  ports: PortItem[];
  items: Item[];
  loc?: Loc;
}

export interface HeaderParam {
  name: string;
  value: Expr;
  signed?: boolean;
  /** a ranged parameter is unsigned and masked to its range (F13) */
  range: Range | null;
}

export type PortItem = AnsiPort | PlainPort;

export interface AnsiPort {
  type: 'ansi';
  dir: Direction;
  kind: NetKind | null;
  signed?: boolean;
  range: Range | null;
  name: string;
  /** output reg q = 0 */
  init?: Expr;
}

export interface PlainPort {
  type: 'plain';
  name: string;
}

export type Direction = 'input' | 'output' | 'inout';
export type NetKind = 'wire' | 'reg' | 'logic' | 'bit';

export type Item =
  | ParamDecl
  | Decl
  | Assign
  | Always
  | Initial
  | FunctionDecl
  | TaskDecl
  | GateInst
  | GenvarDecl
  | GenerateBlock
  | Inst
  | Typedef
  | TypedDecl;

/** SystemVerilog typedef: names a packed base type or an enum. */
export interface Typedef {
  type: 'typedef';
  name: string;
  base: TypeSpec;
}

export type TypeSpec = NetTypeSpec | EnumTypeSpec;

export interface NetTypeSpec {
  t: 'net';
  kind: NetKind | 'integer' | 'int';
  signed: boolean;
  range: Range | null;
}

export interface EnumTypeSpec {
  t: 'enum';
  /** null = SV default base, int (32-bit signed 2-state). */
  base: { kind: NetKind | 'int'; signed: boolean; range: Range | null } | null;
  members: { name: string; value: Expr | null }[];
}

/** A declaration whose type is a typedef name: `state_t s, t;`. */
export interface TypedDecl {
  type: 'typeddecl';
  tname: string;
  names: string[];
  inits?: Decl['inits'];
}

export type GenItem = GenFor | GenIf | Item;

export interface GenvarDecl {
  type: 'genvar';
  names: string[];
}

export interface GenerateBlock {
  type: 'generate';
  items: GenItem[];
}

export interface GenBody {
  label: string | null;
  block?: boolean;
  items: GenItem[];
}

export interface GenFor {
  type: 'genfor';
  genvar?: boolean;
  init: { lv: LValue; expr: Expr };
  cond: Expr;
  step: { lv: LValue; expr: Expr };
  body: GenBody;
}

export interface GenIf {
  type: 'genif';
  cond: Expr;
  then: GenBody;
  else: GenBody | null;
}

export interface ParamDecl {
  type: 'paramdecl';
  kind: 'parameter' | 'localparam';
  range: Range | null;
  params: { name: string; value: Expr }[];
  /** parameter signed [7:0] P = ... */
  signed?: boolean;
}

export interface Decl {
  type: 'decl';
  dir: Direction | null;
  kind: NetKind | 'integer' | 'int' | 'enum' | null;
  signed?: boolean;
  range: Range | null;
  names: string[];
  /** Inline enum variable declaration: the spec whose members become constants. */
  enum?: EnumTypeSpec;
  inits?: { name: string; init: Expr | null; dim?: Range | null }[];
  /** Memory dimension per name (e.g. reg [7:0] mem [0:255]), null for scalars. */
  dims?: (Range | null)[];
  mdims?: (Range[] | null)[];
}

export interface Assign {
  type: 'assign';
  lv: LValue;
  expr: Expr;
  loc: Loc;
}

export interface Always {
  type: 'always';
  /**
   * '*' for always @(*) / @*; null for a free-running `always #n ...`
   * testbench process; otherwise the sensitivity list.
   */
  sens: SensItem[] | '*' | null;
  /** SystemVerilog flavour: always_ff / always_comb / always_latch */
  sv?: 'ff' | 'comb' | 'latch';
  body: Stmt;
  loc: Loc;
}

export interface Initial {
  type: 'initial';
  body: Stmt;
  loc: Loc;
}

export interface SensItem {
  /** null = level (combinational) sensitivity. */
  edge: 'posedge' | 'negedge' | null;
  sig: string;
  path?: HierSeg[];
  /** optional constant bit-select index (e.g. `negedge count[0]`). */
  bit?: Expr;
}

export interface FunctionDecl {
  type: 'function';
  name: string;
  signed?: boolean;
  range: Range | null;
  inputs: { name: string; range: Range | null; signed?: boolean }[];
  body: Stmt;
  loc: Loc;
}

export interface TaskPort {
  dir: Direction;
  name: string;
  range: Range | null;
  signed?: boolean;
}

export interface TaskDecl {
  type: 'task';
  name: string;
  automatic?: boolean;
  ports: TaskPort[];
  decls: Decl[];
  body: Stmt;
  loc: Loc;
}

export type GateKind = 'and' | 'nand' | 'or' | 'nor' | 'xor' | 'xnor' | 'not' | 'buf';

export interface GateInst {
  type: 'gate';
  gate: GateKind;
  inst: string | null;
  outs: LValue[];
  ins: Expr[];
  loc: Loc;
}

export interface Inst {
  type: 'inst';
  mod: string;
  inst: string;
  params: Conn[];
  conns: Conn[];
  loc: Loc;
}

export interface Conn {
  /** null for positional connections. */
  name: string | null;
  expr: Expr | null;
}

export type Stmt = Block | If | Case | For | While | Repeat | Delay | SysCall | TaskCall | Nba | Ba;

export interface For {
  type: 'for';
  init: { lv: LValue; expr: Expr };
  cond: Expr;
  step: { lv: LValue; expr: Expr };
  body: Stmt;
  loc: Loc;
}

export interface While {
  type: 'while';
  cond: Expr;
  body: Stmt;
  loc: Loc;
}

export interface Repeat {
  type: 'repeat';
  count: Expr;
  body: Stmt;
  loc: Loc;
}

export interface TaskCall {
  type: 'taskcall';
  name: string;
  path?: HierSeg[];
  args: Expr[];
  loc: Loc;
}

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

export interface Case {
  type: 'case';
  kind: 'case' | 'casez' | 'casex';
  /** unique/unique0/priority qualifier: parsed, simulated as plain case. */
  check?: 'unique' | 'unique0' | 'priority' | null;
  subject: Expr;
  items: CaseItem[];
  loc: Loc;
}

export interface CaseItem {
  /** null = default item. */
  exprs: Expr[] | null;
  body: Stmt;
}

export interface Delay {
  type: 'delay';
  n: number;
  stmt: Stmt | null;
}

export interface SysCall {
  type: 'syscall';
  name: string;
  args: (Expr | Str)[];
  loc: Loc;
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

/** One segment of an indexed hierarchical reference (`loop[i].sub.sig`). */
export interface HierSeg {
  name: string;
  idx: Expr | null;
}

export interface LValue {
  name: string;
  path?: HierSeg[];
  sel: Select | null;
  sels?: Select[] | null;
  /** Present for left-hand concatenation targets `{a, b[3:0], c}` (G1.4). */
  parts?: LValue[];
}

export type Select = PartSelect | BitSelect | PlusSelect | MinusSelect;

/** indexed part-select base +: width (width constant) */
export interface PlusSelect {
  type: 'plus';
  base: Expr;
  width: Expr;
}

/** indexed part-select base -: width (width constant) */
export interface MinusSelect {
  type: 'minus';
  base: Expr;
  width: Expr;
}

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

export type Expr = Num | Id | Sel | Unary | Binary | Cond | Concat | Repl | Call | Sys;

/** replication {count{parts}} — count must be elaboration-constant */
export interface Repl {
  type: 'repl';
  count: Expr;
  parts: Expr[];
}

export interface Num {
  type: 'num';
  width: number;
  value: number;
  /** plain decimal and `'sd`/`'sh`/`'sb`/`'so` literals are signed */
  signed?: boolean;
  /** true when written without an explicit bit-width prefix (`5`, `'hff`, `'d100`) */
  unsized?: boolean;
  /** true when materialized from an already-evaluated Constant (`constToNum`) */
  fromConst?: boolean;
  /** radix (2, 8, 10, 16) when written with `'base`, omitted for plain decimals */
  based?: number;
  /** parsed bit-width of an unsized based literal (before 32-bit padding) */
  basedWidth?: number;
  /** self-determined width of an unsized literal when wider than 32 bits */
  uwidth?: number;
  /** SystemVerilog unbased unsized fill literal (`'0`, `'1`, `'x`, `'z`) */
  fill?: string;
  /** Bits written as x (casex don't-care). Present only when nonzero. */
  xmask?: number;
  /** Bits written as z or ? (casez/casex don't-care). Present only when nonzero. */
  zmask?: number;
  /** full value of a literal wider than 32 bits, low word first (`value`,
   * `xmask` and `zmask` hold word 0), and its x and z digits if any */
  wideWords?: number[];
  wideX?: number[];
  wideZ?: number[];
}

export interface Id {
  type: 'id';
  name: string;
  path?: HierSeg[];
}

export interface Sel {
  type: 'sel';
  name: string;
  path?: HierSeg[];
  sel: Select;
  sels?: Select[];
}

export interface Unary {
  type: 'un';
  op: '~' | '!' | '-' | '&' | '|' | '^' | '~&' | '~|' | '~^' | '^~';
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

export interface Call {
  type: 'call';
  name: string;
  path?: HierSeg[];
  args: Expr[];
}

/** $time and friends used inside expressions. */
export interface Sys {
  type: 'sys';
  name: string;
  args?: Expr[];
}

export interface Str {
  type: 'str';
  value: string;
}
