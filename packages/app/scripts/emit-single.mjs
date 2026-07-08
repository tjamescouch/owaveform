// Copy the single-file build to dist/waveform.html at the repo root.
import { mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'dist-single', 'index.html');
const outDir = join(here, '..', '..', '..', 'dist');
mkdirSync(outDir, { recursive: true });
copyFileSync(src, join(outDir, 'waveform.html'));
console.log('wrote dist/waveform.html');
