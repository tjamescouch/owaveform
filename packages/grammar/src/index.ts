import { parse as pegParse, SyntaxError } from './generated/parser.js';
import type { Design } from './ast.js';

export * from './ast.js';
export { SyntaxError };

export function parse(source: string): Design {
  return pegParse(source) as Design;
}
