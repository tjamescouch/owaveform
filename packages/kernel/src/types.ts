import type { Always, Assign, Expr, LValue } from '@owaveform/grammar';

export interface Signal {
  width: number;
  widthSet: boolean;
  dir: 'input' | 'output' | 'inout' | null;
  kind: 'wire' | 'reg' | null;
  value: number;
}

export interface ContAssign {
  lv: LValue;
  expr: Expr;
}

export interface Design {
  name: string;
  signals: Map<string, Signal>;
  order: string[];
  assigns: (Assign | ContAssign)[];
  alwaysBlocks: Always[];
}

/** Snapshot of signal values keyed by name, used during expression evaluation. */
export type Env = Record<string, number>;

export interface SimOptions {
  cycles?: number;
  resetCycles?: number;
}

export interface SimResult {
  /** Per-signal value at every half-cycle step (dense; change-lists arrive with D4). */
  trace: Map<string, number[]>;
  clkName: string | undefined;
  rstName: string | undefined;
  inputs: string[];
  warnings: string[];
  steps: number;
}
