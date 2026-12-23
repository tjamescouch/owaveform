export type CorpusStatus =
  'ok' | 'no_output' | 'wrong' | 'refused' | 'crash' | 'timeout' | 'icarus_error';

export type SynthStatus = 'ok' | 'refused' | 'crash' | 'skipped';

export interface CorpusTarget {
  /** Unique target identifier within its repo (combined key is `${repo.id}/${target.id}`). */
  id: string;
  /** Short human description of what this target exercises. */
  description: string;
  /** Top-level module name (usually the testbench). */
  top: string;
  /**
   * Relative paths inside the downloaded repo to load. Entries ending with `/`
   * expand recursively to sorted `.v`/`.sv` files in that directory (excluding
   * any paths matching `exclude`).
   */
  files: string[];
  /** Optional subdirectory or relative file paths to exclude when expanding dirs. */
  exclude?: string[];
  /**
   * Optional include directories relative to the downloaded repo root.
   * All files in these directories with `.v`/`.vh`/`.sv`/`.svh`/`.rom`/`.hex`/`.txt`
   * extensions are also mounted into the virtual project filesystem so `` `include ``
   * works identically in owaveform and Icarus.
   */
  includeDirs?: string[];
  /** Optional preprocessor defines passed to both owaveform and Icarus (`-D`). */
  defines?: Record<string, string>;
  /** Optional path to a differential harness file relative to `tools/corpus/harnesses/`. */
  harness?: string;
  /** Optional Icarus generation flag override (`-g2005-sv` or `-g2012`). */
  generation?: '-g2005-sv' | '-g2012';
  /** Maximum owaveform simulation ticks (default: 1_000_000). */
  maxTime?: number;
  /** Per-target wall-clock timeout in milliseconds (default: 60_000). */
  timeoutMs?: number;
  /** Optional module name to also run `synthesizeProject` on (telemetry). */
  synthTop?: string;
}

export interface CorpusRepo {
  /** Short slug used for cache folders and target keys. */
  id: string;
  /** GitHub `owner/name`. */
  repo: string;
  /** SPDX license identifier (must be MIT). */
  license: 'MIT';
  /** Pinned commit SHA for reproducible nightly runs. */
  commit: string;
  /** Category label for reporting (e.g. GPU, FPU, TPU, Bus IP, Networking, PCIe, CPU). */
  category: string;
  /** Targets to execute from this repository. */
  targets: CorpusTarget[];
}

export interface CorpusManifest {
  version: 1;
  repos: CorpusRepo[];
}

export interface TargetRunResult {
  key: string;
  repoId: string;
  repo: string;
  category: string;
  targetId: string;
  description: string;
  status: CorpusStatus;
  synthStatus: SynthStatus;
  durationMs: number;
  comparedSignals: number;
  icarusOutputLines: number;
  detail?: string;
}

export type BaselineMap = Record<string, CorpusStatus>;

export interface CorpusReport {
  generatedAt: string;
  icarusVersion: string;
  total: number;
  counts: Record<CorpusStatus, number>;
  regressions: { key: string; expected: CorpusStatus; actual: CorpusStatus; detail?: string }[];
  improvements: { key: string; expected: CorpusStatus; actual: CorpusStatus }[];
  untracked: { key: string; actual: CorpusStatus }[];
  results: TargetRunResult[];
}
