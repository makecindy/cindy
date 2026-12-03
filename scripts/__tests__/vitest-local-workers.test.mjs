import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  VITEST_MAX_WORKERS_ENV,
  isVitestCiEnvironment,
  parseVitestMaxWorkersEnv,
  resolveExplicitLocalVitestMaxWorkers,
  resolveLocalVitestMaxWorkers,
} from '../shared/vitest-local-workers.mjs';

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

test('core-count default keeps native behavior up to 8 cores and caps higher-core hosts at the benchmarked 8-worker ceiling', () => {
  // 1~8 cores (and invalid values): no extra cap so low/mid-core hosts keep Vitest native behavior.
  for (const cores of [0, 1, 2, 3, 4, 5, 6, 7, 8, Number.NaN, -2]) {
    assert.equal(
      resolveLocalVitestMaxWorkers({ env: {}, availableParallelism: cores }),
      undefined,
      `expected undefined for cores=${cores}`,
    );
  }

  // >8 cores: align with the committed Desktop 8-worker ceiling instead of spawning 16~32+ workers.
  for (const cores of [9, 10, 12, 14, 16, 20, 24, 32, 64]) {
    assert.equal(
      resolveLocalVitestMaxWorkers({ env: {}, availableParallelism: cores }),
      DEFAULT_LOCAL_VITEST_MAX_WORKERS,
      `cores=${cores}`,
    );
  }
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

  // Explicit positive integer overrides default curve in both low-core and high-core hosts.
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

  // Opt-out values return undefined (Vitest native default) without crashing.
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

  // Invalid values safely fall back to the default cap (>8 cores → 8, <=8 cores → undefined).
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: 'not-a-number' },
      availableParallelism: 16,
    }),
    DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: 'not-a-number' },
      availableParallelism: 8,
    }),
    undefined,
  );
});

test('standard Vitest pool cap env vars defer default maxWorkers to Vitest', () => {
  // Cindy "Cap Toolchain Parallelism" injects VITEST_MAX_FORKS and VITEST_MAX_THREADS.
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_FORKS: '4', VITEST_MAX_THREADS: '4' },
      availableParallelism: 16,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_FORKS: '4' },
      availableParallelism: 16,
    }),
    undefined,
  );
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_THREADS: '6' },
      availableParallelism: 32,
    }),
    undefined,
  );
  // Invalid or empty Vitest pool cap values do not disable the 8-worker default ceiling.
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { VITEST_MAX_FORKS: '', VITEST_MAX_THREADS: '0' },
      availableParallelism: 16,
    }),
    DEFAULT_LOCAL_VITEST_MAX_WORKERS,
  );
  // Explicit CINDY_VITEST_MAX_WORKERS still takes precedence over default deferral.
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: {
        VITEST_MAX_FORKS: '4',
        VITEST_MAX_THREADS: '4',
        [VITEST_MAX_WORKERS_ENV]: '2',
      },
      availableParallelism: 16,
    }),
    2,
  );
});
