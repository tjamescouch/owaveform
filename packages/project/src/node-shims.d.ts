// Minimal Node built-in declarations so @owaveform/project builds under
// `tsc -b` without requiring `@types/node` in the workspace lockfile.

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  stdout: { write(s: string): boolean };
  cwd(): string;
  exit(code?: number): never;
};

declare module 'node:fs' {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }
  export interface Stats {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }
  export function existsSync(path: string): boolean;
  export function lstatSync(path: string): Stats;
  export function mkdirSync(path: string, opts?: { recursive?: boolean }): void;
  export function mkdtempSync(prefix: string): string;
  export function readdirSync(path: string, opts: { withFileTypes: true }): Dirent[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void;
}

declare module 'node:path' {
  export function dirname(p: string): string;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:child_process' {
  export function execFileSync(
    file: string,
    args: readonly string[],
    opts: { stdio?: 'pipe'; cwd?: string; encoding: 'utf8' },
  ): string;
  export function execFileSync(
    file: string,
    args: readonly string[],
    opts?: { stdio?: 'pipe'; cwd?: string },
  ): Uint8Array;
}
