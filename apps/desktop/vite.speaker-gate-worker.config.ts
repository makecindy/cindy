import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    conditions: ['node'],
    mainFields: ['module', 'jsnext:main', 'jsnext'],
  },
  build: {
    rollupOptions: {
      external: ['sherpa-onnx-node'],
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
