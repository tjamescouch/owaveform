export type Radix = 'hex' | 'dec' | 'bin';

export function fmtVal(v: number, w: number, radix: Radix): string {
  if (w === 1) return String(v);
  if (radix === 'dec') return String(v);
  if (radix === 'bin') return v.toString(2).padStart(w, '0');
  return v.toString(16).padStart(Math.ceil(w / 4), '0');
}

export function fmtT(step: number): string {
  return (step / 2).toFixed(1) + ' cyc';
}
