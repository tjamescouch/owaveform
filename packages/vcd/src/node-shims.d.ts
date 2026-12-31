// Minimal Node built-in declarations so @owaveform/vcd CLI builds under
// `tsc -b` without requiring `@types/node` in the workspace lockfile.

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  stdout: { write(s: string): boolean };
  stderr: { write(s: string): boolean };
  cwd(): string;
  exit(code?: number): never;
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void;
}

declare module 'node:path' {
  export function resolve(...paths: string[]): string;
}
