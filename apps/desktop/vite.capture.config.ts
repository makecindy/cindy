import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/capture-renderer'),
  base: './',
  cacheDir: path.resolve(__dirname, 'node_modules/.vite/desktop-capture'),
  optimizeDeps: { exclude: ['@cindy/device-link', '@cindy/device-link-protocol', '@cindy/agent-net'] },
  server: { hmr: false },
  build: {
    emptyOutDir: true,
    outDir: path.resolve(__dirname, '.vite/renderer/desktop_capture'),
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
