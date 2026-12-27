import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'fpga',
    environment: 'node',
  },
});
