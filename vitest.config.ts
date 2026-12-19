import { defineConfig } from 'vitest/config';

// Reporters are global; the projects themselves are in vitest.workspace.ts.
export default defineConfig({
  test: { reporters: ['default', './scripts/icarus-reporter.ts'] },
});
