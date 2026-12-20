import { parse as pegParse, SyntaxError } from './generated/parser.js';
import type { Design } from './ast.js';

export * from './ast.js';
export { SyntaxError };
export { preprocess } from './preprocess.js';
export type {
  PreprocessOptions,
  PreprocessResult,
  ResolvedInclude,
  SourceLine,
} from './preprocess.js';

export function parse(source: string): Design {
  return pegParse(source) as Design;
}
