import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  HIGH_MEM_LOCAL_VITEST_MAX_WORKERS,
  HIGH_MEM_VITEST_THRESHOLD_BYTES,
  VITEST_MAX_WORKERS_ENV,
  isVitestCiEnvironment,
  parseVitestMaxWorkersEnv,
  resolveDefaultLocalVitestMaxWorkers,
  resolveExplicitLocalVitestMaxWorkers,
  resolveLocalVitestMaxWorkers,
  resolveLocalVitestWorkerBudget,
  resolveWorkspaceVitestWorkerCap,
} from '../shared/vitest-local-workers.mjs';

const STANDARD_MEM_BYTES = 16 * 1024 ** 3;
const HIGH_MEM_BYTES = 64 * 1024 ** 3;

test('CI environment detection treats truthy CI and GITHUB_ACTIONS as CI', () => {
  assert.equal(isVitestCiEnvironment({}), false);
  assert.equal(isVitestCiEnvironment({ CI: '' }), false);
  assert.equal(isVitestCiEnvironment({ CI: '0' }), false);
  assert.equal(isVitestCiEnvironment({ CI: 'false' }), false);
  assert.equal(isVitestCiEnvironment({ CI: 'FALSE' }), false);
  assert.equal(isVitestCiEnvironment({ CI: 'true' }), true);
  assert.equal(isVitestCiEnvironment({ CI: '1' }), true);
  assert.equal(isVitestCiEnvironment({ GITHUB_ACTIONS: 'true' }), true);
});

test('CI environment always skips local maxWorkers cap even when env override is set', () => {
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { CI: 'true', [VITEST_MAX_WORKERS_ENV]: '2' },
      availableParallelism: 16,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { GITHUB_ACTIONS: 'true' },
      availableParallelism: 32,
    }),
    undefined,
  );
  assert.equal(
    resolveExplicitLocalVitestMaxWorkers({
      CI: 'true',
      [VITEST_MAX_WORKERS_ENV]: '4',
    }),
    undefined,
  );
});

test('core-count default keeps native behavior up to 8 cores and caps standard-memory hosts at 8 workers', () => {
  for (const cores of [0, 1, 2, 3, 4, 5, 6, 7, 8, Number.NaN, -2]) {
    assert.equal(
      resolveLocalVitestMaxWorkers({
        env: {},
        availableParallelism: cores,
        totalMemBytes: STANDARD_MEM_BYTES,
      }),
      undefined,
      `expected undefined for cores=${cores}`,
    );
  }

  for (const cores of [9, 10, 12, 14, 16, 20, 24, 32, 64]) {
    assert.equal(
      resolveLocalVitestMaxWorkers({
        env: {},
        availableParallelism: cores,
        totalMemBytes: STANDARD_MEM_BYTES,
      }),
      DEFAULT_LOCAL_VITEST_MAX_WORKERS,
      `cores=${cores}`,
    );
  }
});

test('high-memory high-core hosts adaptively raise the local worker ceiling up to 14', () => {
  assert.equal(
    resolveDefaultLocalVitestMaxWorkers({
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_VITEST_THRESHOLD_BYTES - 1,
    }),
    DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  );
  for (const [cores, expected] of [
    [8, 8],
    [10, 8],
    [12, 8],
    [14, 9],
    [16, 11],
    [20, 14],
    [24, 14],
    [32, 14],
    [64, 14],
  ]) {
    assert.equal(
      resolveDefaultLocalVitestMaxWorkers({
        availableParallelism: cores,
        totalMemBytes: HIGH_MEM_BYTES,
      }),
      expected,
      `default ceiling for cores=${cores}`,
    );
  }
  assert.equal(HIGH_MEM_LOCAL_VITEST_MAX_WORKERS, 14);
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: {},
      availableParallelism: 8,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: {},
      availableParallelism: 16,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    11,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: {},
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    14,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: {},
      availableParallelism: 32,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    14,
  );
});

test('workspace worker budget coordinator allocates full budget to exclusive workspaces and splits across concurrent normal workspaces', () => {
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: {},
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    14,
  );
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: {},
      availableParallelism: 20,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    8,
  );
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: {},
      availableParallelism: 4,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    4,
  );
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: { [VITEST_MAX_WORKERS_ENV]: '12' },
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    12,
  );
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: { [VITEST_MAX_WORKERS_ENV]: 'unlimited' },
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: { CI: 'true' },
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestWorkerBudget({
      env: { VITEST_MAX_FORKS: '4' },
      availableParallelism: 20,
      totalMemBytes: HIGH_MEM_BYTES,
    }),
    undefined,
  );

  assert.equal(
    resolveWorkspaceVitestWorkerCap({ totalBudget: 14, activeWorkspaces: 4, execution: 'exclusive' }),
    14,
  );
  assert.equal(
    resolveWorkspaceVitestWorkerCap({ totalBudget: 14, activeWorkspaces: 4, execution: 'normal' }),
    3,
  );
  assert.equal(
    resolveWorkspaceVitestWorkerCap({ totalBudget: 14, activeWorkspaces: 2, execution: 'normal' }),
    7,
  );
  assert.equal(
    resolveWorkspaceVitestWorkerCap({ totalBudget: 14, activeWorkspaces: 1, execution: 'normal' }),
    14,
  );
  assert.equal(
    resolveWorkspaceVitestWorkerCap({ totalBudget: 2, activeWorkspaces: 4, execution: 'normal' }),
    1,
  );
  assert.equal(
    resolveWorkspaceVitestWorkerCap({ totalBudget: undefined, activeWorkspaces: 4, execution: 'normal' }),
    undefined,
  );
});

test('CINDY_VITEST_MAX_WORKERS allows explicit override, unlimited opt-out, and fail-safe fallback', () => {
  assert.deepEqual(parseVitestMaxWorkersEnv(undefined), { mode: 'default' });
  assert.deepEqual(parseVitestMaxWorkersEnv(''), { mode: 'default' });
  assert.deepEqual(parseVitestMaxWorkersEnv(' 4 '), { mode: 'explicit', value: 4 });
  assert.deepEqual(parseVitestMaxWorkersEnv('0'), { mode: 'unlimited' });
  assert.deepEqual(parseVitestMaxWorkersEnv('AUTO'), { mode: 'unlimited' });
  assert.deepEqual(parseVitestMaxWorkersEnv('unlimited'), { mode: 'unlimited' });
  assert.deepEqual(parseVitestMaxWorkersEnv('-3'), { mode: 'default' });
  assert.deepEqual(parseVitestMaxWorkersEnv('3.5'), { mode: 'default' });
  assert.deepEqual(parseVitestMaxWorkersEnv('fast'), { mode: 'default' });

  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: '2' },
      availableParallelism: 16,
    }),
    2,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: '14' },
      availableParallelism: 4,
    }),
    14,
  );
  assert.equal(
    resolveExplicitLocalVitestMaxWorkers({ [VITEST_MAX_WORKERS_ENV]: '6' }),
    6,
  );

  for (const optOut of ['0', 'auto', 'unlimited']) {
    assert.equal(
      resolveLocalVitestMaxWorkers({
        env: { [VITEST_MAX_WORKERS_ENV]: optOut },
        availableParallelism: 16,
      }),
      undefined,
    );
    assert.equal(
      resolveExplicitLocalVitestMaxWorkers({ [VITEST_MAX_WORKERS_ENV]: optOut }),
      undefined,
    );
  }

  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: 'not-a-number' },
      availableParallelism: 16,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: 'not-a-number' },
      availableParallelism: 8,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    undefined,
  );
});

test('standard Vitest pool cap env vars defer default maxWorkers to Vitest', () => {
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_FORKS: '4', VITEST_MAX_THREADS: '4' },
      availableParallelism: 16,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_FORKS: '4' },
      availableParallelism: 16,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_THREADS: '6' },
      availableParallelism: 32,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_FORKS: '', VITEST_MAX_THREADS: '0' },
      availableParallelism: 16,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: {
        VITEST_MAX_FORKS: '4',
        VITEST_MAX_THREADS: '4',
        [VITEST_MAX_WORKERS_ENV]: '2',
      },
      availableParallelism: 16,
      totalMemBytes: STANDARD_MEM_BYTES,
    }),
    2,
  );
});
