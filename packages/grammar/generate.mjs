// Regenerate the parser only when the grammar (or this package's manifest,
// which pins peggy) is newer than it: install and build both call this.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const OUT = 'src/generated/parser.js';
const mtime = (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

if (mtime(OUT) > Math.max(mtime('verilog.pegjs'), mtime('package.json'))) {
  console.log(`${OUT} is up to date`);
} else {
  execFileSync('peggy', ['--format', 'es', '-o', OUT, 'verilog.pegjs'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}
