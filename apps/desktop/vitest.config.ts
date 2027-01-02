import { vitestWorkBudget } from '../../scripts/shared/vitest-work-budget.mjs';
import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { desktopClientBuildEnv } from '../../scripts/shared/client-endpoint-build-env.mjs';
import VitestFlakyReporter from '../../scripts/shared/vitest-flaky-reporter.mjs';
import { resolveLocalVitestMaxWorkers } from '../../scripts/shared/vitest-local-workers.mjs';
import { parseVitestCliExclude } from './src/test/vitest/cliExclude';
import FileTimingReporter, { FILE_TIMINGS_ENV } from './src/test/vitest/fileTimingReporter';
import { createTimingSequencer } from './src/test/vitest/timingSequencer';

const clientBuildEnv = desktopClientBuildEnv({ allowEnvOverride: false });
const cliTestExclude = parseVitestCliExclude(process.argv.slice(2));
const localMaxWorkers = resolveLocalVitestMaxWorkers();
const fileTimingReporters = process.env[FILE_TIMINGS_ENV]
  ? [
    'default' as const,
    ...(process.env.GITHUB_ACTIONS === 'true' ? ['github-actions' as const] : []),
    new FileTimingReporter(),
    new VitestFlakyReporter(),
  ]
  : undefined;
const desktopTestInclude = [
  'src/main/__tests__/**/*.test.ts',
  'src/main/**/__tests__/**/*.test.ts',
  'src/renderer/**/*.test.ts',
  // renderer 组件测试(React,tsx):按文件头 `// @vitest-environment jsdom`
  'src/renderer/**/*.test.tsx',
  'src/preload/__tests__/**/*.test.ts',
  'src/shared/__tests__/**/*.test.ts',
  'scripts/**/*.test.mjs',
];
const gitIntegrationTestInclude = [
  'src/main/**/*.git-integration.test.ts',
];
const gitSmokeTestInclude = ['src/main/git-review/__tests__/gitReviewSmoke.test.ts'];

export default defineConfig({
  define: {
    'import.meta.env.VITE_ENDPOINT_MANIFEST_BASE_URL': JSON.stringify(
      clientBuildEnv.VITE_ENDPOINT_MANIFEST_BASE_URL,
    ),
    'import.meta.env.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL': JSON.stringify(
      clientBuildEnv.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL,
    ),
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
    alias: {
      '@cindy/ext-apps/react': path.resolve(__dirname, 'src/main/mcp-apps/viewStateSdkReact.js'),
      '@cindy/ext-apps': path.resolve(__dirname, 'src/main/mcp-apps/viewStateSdk.js'),
      '@': path.resolve(__dirname, 'src/renderer'),
      electron: path.resolve(__dirname, 'src/test/vitest/electron-stub.ts'),
      'original-fs': 'node:fs',
    },
  },
  test: {
    globals: true,
    env: {
      VITE_CINDY_AUTH_REGION: clientBuildEnv.VITE_CINDY_AUTH_REGION,
    },
    ...(localMaxWorkers !== undefined ? { maxWorkers: localMaxWorkers } : {}),
    ...(fileTimingReporters ? { reporters: fileTimingReporters } : {}),
    sequence: {
      sequencer: createTimingSequencer(path.resolve(__dirname, 'src/test/vitest/fileTimings.json')),
    },
    setupFiles: [
      './src/test/vitest/user-data-dir-setup.ts',
      './src/test/vitest/event-loop-yield-setup.ts',
      './src/test/vitest/jsdom-abort-signal-setup.ts',
      './src/test/vitest/jsdom-range-geometry-setup.ts',
      './src/test/vitest/jsdom-teardown-setup.ts',
    ],
    testTimeout: process.platform === 'win32' ? 60_000 : 5_000,
    hookTimeout: process.platform === 'win32' ? 60_000 : 10_000,
    poolOptions: {
      forks: { execArgv: ['--no-experimental-webstorage'] },
    },
    // added) should switch to 'jsdom' via per-file `// @vitest-environment`.
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'standard',
          include: desktopTestInclude,
          exclude: [...gitIntegrationTestInclude, ...gitSmokeTestInclude, ...cliTestExclude],
        },
      },
      {
        extends: true,
        test: {
          name: 'git-smoke',
          include: gitSmokeTestInclude,
          exclude: cliTestExclude,
          poolOptions: {
            forks: { singleFork: true },
            threads: { singleThread: true },
          },
        },
      },
      {
        extends: true,
        test: {
          name: 'git-integration',
          testTimeout: process.platform === 'win32' ? 60_000 : 30_000,
          include: gitIntegrationTestInclude,
          exclude: cliTestExclude,
        },
      },
    ],
  },
});
