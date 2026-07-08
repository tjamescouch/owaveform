// Type shim for the peggy-generated parser (src/generated/parser.js, built
// from verilog.pegjs by `pnpm generate`).

export interface PegLocation {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

export class SyntaxError extends Error {
  expected: unknown;
  found: unknown;
  location: PegLocation;
}

export function parse(input: string, options?: { startRule?: string }): unknown;
