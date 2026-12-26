import { vitestWorkBudget } from '../../scripts/shared/vitest-work-budget.mjs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);

import { defineConfig } from 'vitest/config';
import { resolveLocalVitestMaxWorkers } from '../../scripts/shared/vitest-local-workers.mjs';

const localMaxWorkers = resolveLocalVitestMaxWorkers();

export default defineConfig({
  define: {
    __DEV__: false,
  },
  plugins: [
    vitestWorkBudget(),
    {
      name: 'strip-hashbang',
      enforce: 'pre' as const,
      transform(code: string) {
        if (code.startsWith('#!')) return { code: code.replace(/^#![^\n]*/, ''), map: null };
        return null;
      },
    },
  ],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      react: dirname(require.resolve('react/package.json')),
      'react-dom': dirname(require.resolve('react-dom/package.json')),
      'use-sync-external-store/shim': require.resolve('react'),
      '@testing-library/react': require.resolve('@testing-library/react/dist/@testing-library/react.esm.js'),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      'expo-application': fileURLToPath(
        new URL('./src/__tests__/expo-application.mock.ts', import.meta.url),
      ),
      'expo-constants': fileURLToPath(new URL('./src/__tests__/expo-constants.mock.ts', import.meta.url)),
      'expo-localization/build/ExpoLocalization': fileURLToPath(
        new URL('./src/__tests__/expo-localization-locale-listener.mock.ts', import.meta.url),
      ),
      'expo-localization': fileURLToPath(new URL('./src/__tests__/expo-localization.mock.ts', import.meta.url)),
      'expo-file-system/legacy': fileURLToPath(new URL('./src/__tests__/expo-file-system-legacy.mock.ts', import.meta.url)),
    },
  },
  test: {
    ...(localMaxWorkers !== undefined ? { maxWorkers: localMaxWorkers } : {}),
    server: { deps: { inline: ['react-i18next', '@testing-library/react', /@legendapp\/list/] } },
    environment: 'node',
    testTimeout: process.platform === 'win32' ? 20_000 : 5_000,
    env: {
      EXPO_PUBLIC_XDT_DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid',
      EXPO_PUBLIC_XDT_MOBILE_VOICE_LITELLM_BASE_URL: 'https://gateway.example.invalid',
      EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL:
        'https://manifest.cn.example.invalid/app',
      EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL:
        'https://manifest.global.example.invalid/app',
    },
  },
});
