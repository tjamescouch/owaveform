import { parse as pegParse, SyntaxError } from './generated/parser.js';
import type { Module } from './ast.js';

export * from './ast.js';
export { SyntaxError };

export function parse(source: string): Module {
  return pegParse(source) as Module;
}
