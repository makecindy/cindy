import { defineConfig } from 'vitest/config';

export default defineConfig({
  server: {
    warmup: {
      ssrFiles: ['./src/_generated/extension/src/browser/local-dispatch.runtime.ts'],
    },
  },
});
