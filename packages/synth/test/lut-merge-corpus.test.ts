// D32 with names given up: the smallest netlists, over the frozen corpora.
// techmap.test.ts runs the same corpora with names kept.
import { describe, it } from 'vitest';
import { checkMappedCorpus } from './mapped-corpus.js';

describe('merging across names refines the fuzz designs', () => {
  it('plain and signed corpora', () => checkMappedCorpus({ keepNames: false }));
});
