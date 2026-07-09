import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'diffuzz',
    environment: 'node',
    testTimeout: 180_000,
  },
});
