import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    // three.js is one 501 kB file and does not shake smaller
    chunkSizeWarningLimit: 520,
    rollupOptions: {
      output: {
        // the two big libraries change far less often than the app does
        manualChunks(id) {
          if (id.includes('/node_modules/three/')) return 'three';
          if (/\/node_modules\/(@codemirror|@lezer|codemirror)\//.test(id)) return 'editor';
        },
      },
    },
  },
});
