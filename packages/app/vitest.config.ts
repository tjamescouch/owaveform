import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    name: 'app',
    environment: 'jsdom',
  },
  resolve: {
    alias: {
      three: fileURLToPath(new URL('./test/three-stub.ts', import.meta.url)),
    },
  },
});
