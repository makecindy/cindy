import assert from 'node:assert/strict';
import test from 'node:test';

import {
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

test('core-count adaptive default preserves low-core performance and caps high-core sprawl monotonically', () => {
  // 1~4 cores: no extra cap so low-core hosts keep Vitest native behavior.
  for (const cores of [0, 1, 2, 3, 4, Number.NaN, -2]) {
    assert.equal(
      resolveLocalVitestMaxWorkers({ env: {}, availableParallelism: cores }),
      undefined,
      `expected undefined for cores=${cores}`,
    );
  }

  const expectedByCores = [
    [5, 4],
    [6, 4],
    [7, 5],
    [8, 6],
    [10, 6],
    [12, 6],
    [14, 7],
    [16, 8],
    [20, 10],
    [24, 12],
    [32, 12],
    [64, 12],
  ];
  for (const [cores, expected] of expectedByCores) {
    assert.equal(
      resolveLocalVitestMaxWorkers({ env: {}, availableParallelism: cores }),
      expected,
      `cores=${cores}`,
    );
  }

  let prev = 0;
  for (let cores = 5; cores <= 64; cores += 1) {
    const cur = resolveLocalVitestMaxWorkers({ env: {}, availableParallelism: cores });
    assert.ok(typeof cur === 'number' && cur >= prev, `non-monotonic at cores=${cores}: ${cur} < ${prev}`);
    prev = cur;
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

  // Invalid values safely fall back to the core-count adaptive default.
  assert.equal(
    resolveLocalVitestMaxWorkers({
      env: { [VITEST_MAX_WORKERS_ENV]: 'not-a-number' },
      availableParallelism: 16,
    }),
    8,
  );
});
