// AST shapes produced by verilog.pegjs. The grammar is the source of truth;
// these types describe its output, they do not drive it.

export interface Loc {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

export type TopItem = Module | PackageDecl | PackageItem;

export interface Design {
  type: 'design';
  modules: Module[];
  packages?: PackageDecl[];
  imports?: ImportDecl[];
  topItems?: TopItem[];
}

export interface ImportItem {
  pkg: string;
  /** Symbol name, or '*' for `import pkg::*;`. */
  name: string;
}

export interface ImportDecl {
  type: 'import';
  items: ImportItem[];
  loc?: Loc;
}

export type PackageItem =
  ImportDecl | ParamDecl | Typedef | Decl | TypedDecl | FunctionDecl | TaskDecl;

export interface PackageDecl {
  type: 'package';
  name: string;
  items: PackageItem[];
  endLabel?: string | null;
  loc?: Loc;
}

export interface Module {
  type: 'module';
  /** Declared with `interface ... endinterface`. */
  isInterface?: boolean;
  name: string;
  imports?: ImportDecl[];
  params: HeaderParam[];
  ports: PortItem[];
  items: Item[];
  /** An interface's modports. */
  modports?: Modport[];
  endLabel?: string | null;
  loc?: Loc;
}

export interface HeaderParam {
  name: string;
  value: Expr;
  signed?: boolean;
  /** a ranged parameter is unsigned and masked to its range (F13) */
  range: Range | null;
  packedDims?: Range[];
  /** explicit SV data type (`parameter int W = 8`, `parameter byte unsigned B = 250`, `parameter state_t S = IDLE`) */
  dataType?: TypeSpec;
  /** `parameter type T = shortint` */
  isType?: boolean;
  defaultType?: TypeSpec;
}

export type PortItem = AnsiPort | PlainPort | IfacePort;

/** A port that is an interface instance: `module m (bus_if b);`. */
export interface IfacePort {
  type: 'iface';
  /** The interface's name. */
  iface: string;
  /** The modport named after it, as in `bus_if.m b`. */
  modport?: string;
  name: string;
}

/** One `modport` of an interface: the members a module may use through it. */
export interface Modport {
  name: string;
  ports: { dir: 'input' | 'output' | 'inout' | 'ref' | 'import'; name: string }[];
  loc?: Loc;
}

export interface AnsiPort {
  type: 'ansi';
  dir: Direction;
  kind: NetKind | IntKind | null;
  /** user-defined typedef or type parameter name (`input byte_t x`, `output T y`) */
  tname?: string;
  /** inline struct/union/enum TypeSpec on an ANSI port */
  dataType?: TypeSpec;
  signed?: boolean;
  range: Range | null;
  packedDims?: Range[];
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
export type IntKind = 'integer' | 'byte' | 'shortint' | 'int' | 'longint';

export type Item =
  | ImportDecl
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

/** SystemVerilog typedef: names a packed base type, an enum, or an existing typedef. */
export interface Typedef {
  type: 'typedef';
  name: string;
  base: TypeSpec;
}

export type TypeSpec = NetTypeSpec | EnumTypeSpec | StructUnionTypeSpec | RefTypeSpec;

export interface NetTypeSpec {
  t: 'net';
  kind: NetKind | IntKind;
  signed: boolean;
  range: Range | null;
  packedDims?: Range[];
}

export interface EnumTypeSpec {
  t: 'enum';
  /** null = SV default base, int (32-bit signed 2-state). */
  base: {
    kind: NetKind | IntKind;
    signed: boolean;
    range: Range | null;
    packedDims?: Range[];
  } | null;
  members: { name: string; value: Expr | null }[];
}

export interface StructMember {
  spec: TypeSpec;
  names: string[];
}

export interface StructUnionTypeSpec {
  t: 'struct' | 'union';
  signed: boolean;
  members: StructMember[];
  packedDims?: Range[];
}

export interface RefTypeSpec {
  t: 'ref';
  name: string;
  range?: Range | null;
  packedDims?: Range[];
}

/** A declaration whose type is a typedef name: `state_t s, t;` or `word_t [1:0] pair;`. */
export interface TypedDecl {
  type: 'typeddecl';
  tname: string;
  range?: Range | null;
  packedDims?: Range[];
  names: string[];
  inits?: Decl['inits'];
  dims?: (Range | null)[];
  mdims?: (Range[] | null)[];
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
  packedDims?: Range[];
  params: { name: string; value: Expr }[];
  /** parameter signed [7:0] P = ... */
  signed?: boolean;
  /** explicit SV data type (`localparam int W = 8`, `parameter logic [7:0] M = 1`) */
  dataType?: TypeSpec;
  /** `parameter type T = ...` / `localparam type T = ...` */
  isType?: boolean;
  typeParams?: { name: string; spec: TypeSpec }[];
}

export interface Decl {
  type: 'decl';
  dir: Direction | null;
  kind: NetKind | IntKind | 'enum' | null;
  tname?: string;
  dataType?: TypeSpec;
  signed?: boolean;
  range: Range | null;
  packedDims?: Range[];
  names: string[];
  /** Inline enum variable declaration: the spec whose members become constants. */
  enum?: EnumTypeSpec;
  inits?: { name: string; init: Expr | null; dim?: Range | null; dims?: Range[] | null }[];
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
  automatic?: boolean;
  isVoid?: boolean;
  signed?: boolean;
  range: Range | null;
  packedDims?: Range[];
  retType?: TypeSpec;
  inputs: {
    name: string;
    range: Range | null;
    packedDims?: Range[];
    signed?: boolean;
    dataType?: TypeSpec;
    defaultExpr?: Expr;
  }[];
  body: Stmt;
  endLabel?: string | null;
  loc: Loc;
}

export interface TaskPort {
  dir: Direction;
  name: string;
  range: Range | null;
  packedDims?: Range[];
  signed?: boolean;
  dataType?: TypeSpec;
  defaultExpr?: Expr;
}

export type BlockDeclItem = ImportDecl | ParamDecl | Typedef | Decl | TypedDecl;

export interface TaskDecl {
  type: 'task';
  name: string;
  automatic?: boolean;
  ports: TaskPort[];
  decls: BlockDeclItem[];
  body: Stmt;
  /** Written as a `function` with an output or inout argument, and kept as a task. */
  fromFunction?: boolean;
  /** For such a function that returns a value: the output port that carries it. */
  result?: string;
  endLabel?: string | null;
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
  /** null for positional connections; '*' when wildcard is true. */
  name: string | null;
  expr: Expr | null;
  /** present when a parameter override explicitly passes a TypeSpec (`#(.T(int unsigned))`) */
  typeArg?: TypeSpec;
  /** true for SystemVerilog `.port` implicit named port connection */
  implicit?: boolean;
  /** true for SystemVerilog `.*` wildcard port connection */
  wildcard?: boolean;
}

export type Stmt =
  | Block
  | If
  | Case
  | For
  | While
  | DoWhile
  | Repeat
  | Forever
  | Break
  | Continue
  | Return
  | EventCtrl
  | WaitStmt
  | Delay
  | SysCall
  | TaskCall
  | Nba
  | Ba;

export interface ForAssign {
  lv: LValue;
  expr: Expr;
  compoundOp?: string;
  compoundRhs?: Expr;
}

export interface For {
  type: 'for';
  init: ForAssign;
  cond: Expr;
  step: ForAssign;
  /** Optional hoisted index-evaluation assignments run immediately before `step` (F278). */
  stepPre?: Stmt[];
  body: Stmt;
  loc: Loc;
}

export interface While {
  type: 'while';
  cond: Expr;
  body: Stmt;
  loc: Loc;
}

export interface DoWhile {
  type: 'dowhile';
  body: Stmt;
  cond: Expr;
  loc: Loc;
}

export interface Repeat {
  type: 'repeat';
  count: Expr;
  body: Stmt;
  loc: Loc;
}

export interface Forever {
  type: 'forever';
  body: Stmt;
  loc: Loc;
}

export interface Break {
  type: 'break';
  loc: Loc;
}

export interface Continue {
  type: 'continue';
  loc: Loc;
}

export interface Return {
  type: 'return';
  expr: Expr | null;
  loc: Loc;
}

export interface EventCtrl {
  type: 'event';
  sens: SensItem[] | '*';
  stmt: Stmt | null;
  loc: Loc;
}

export interface WaitStmt {
  type: 'wait';
  cond: Expr;
  stmt: Stmt | null;
  loc: Loc;
}

export interface TaskCall {
  type: 'taskcall';
  name: string;
  path?: HierSeg[];
  args: Expr[];
  omitted?: boolean[];
  /** Per argument, the name it was passed by (`.b(20)`), or null for a positional one. */
  argNames?: (string | null)[];
  voidCast?: boolean;
  isFnCall?: boolean;
  loc: Loc;
}

export interface Block {
  type: 'block';
  label?: string | null;
  endLabel?: string | null;
  decls?: BlockDeclItem[];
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
  /** Optional delay expression from `#(expr)` or `#ident` (folded to `n` when constant). */
  expr?: Expr;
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
  compoundOp?: string;
  compoundRhs?: Expr;
  loc: Loc;
}

/** One segment of an indexed hierarchical reference (`loop[i].sub.sig`). */
export interface HierSeg {
  name: string;
  idx: Expr | null;
}

/** One step in a dotted access chain (`u0.pkt.arr[i][3:0]`). */
export interface HierStep {
  name: string;
  sels: Select[];
}

export interface LValue {
  name: string;
  path?: HierSeg[];
  steps?: HierStep[];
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

export type CastTarget =
  | { kind: 'type'; spec: TypeSpec }
  | { kind: 'id'; name: string }
  | { kind: 'expr'; expr: Expr }
  | {
      kind: 'resolved';
      width: number;
      signed: boolean;
      twoState: boolean;
      /** true for width casts `W'(e)`: preserves operand signedness */
      widthCast?: boolean;
    };

export interface Cast {
  type: 'cast';
  target: CastTarget;
  expr: Expr;
}

export type Expr =
  Num | Id | Sel | Unary | Binary | Cond | Concat | Repl | AssignPattern | Call | Sys | Cast | Str;

/**
 * SystemVerilog assignment pattern: positional `'{e0, e1}`, replicated
 * `'{N{e}}`, or keyed `'{default: e}` / `'{name: e}` / `'{index: e}`. A keyed
 * pattern has one key for each item: null for `default`, otherwise the member
 * name (an `id`) or the index expression.
 */
export interface AssignPattern {
  type: 'pattern';
  repeat?: Expr;
  keys?: (Expr | null)[];
  items: Expr[];
}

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
  steps?: HierStep[];
}

export interface Sel {
  type: 'sel';
  name: string;
  path?: HierSeg[];
  steps?: HierStep[];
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
  omitted?: boolean[];
  /** Per argument, the name it was passed by (`.b(20)`), or null for a positional one. */
  argNames?: (string | null)[];
}

/** $time, $clog2, $bits, $sformatf, and friends used inside expressions. */
export interface Sys {
  type: 'sys';
  name: string;
  args?: Expr[];
  /** present for `$bits(TypeSpec)` when the argument is a non-identifier type spec */
  typeArg?: TypeSpec;
}

export interface Str {
  type: 'str';
  value: string;
}
