import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireLocalWorkBudget, localWorkCapacity } from '../shared/local-work-budget.mjs';
import { vitestWorkBudget } from '../shared/vitest-work-budget.mjs';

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

async function isolatedBudget(t, slots) {
  const lockDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-budget-'));
  t.after(() => fs.rm(lockDir, { force: true, recursive: true }));
  return { lockDir, env: {}, label: 'unit', requested: 2, capacity: () => slots };
}

test('pressure reduces new grants without widening small host budgets', () => {
  const machine = { cores: 32, memory: HIGH_MEM_BYTES, load: 0, free: STANDARD_MEM_BYTES };
  assert.equal(localWorkCapacity(machine), 14);
  assert.equal(localWorkCapacity({ ...machine, load: 40 }), 7);
  assert.equal(localWorkCapacity({ ...machine, free: 1024 }), 7);
  assert.equal(localWorkCapacity({ ...machine, cores: 1 }), 1);
});

test('parallel test and build requests share a limit, with headroom for interactive Git', async t => {
  const options = await isolatedBudget(t, 4);
  const jobs = await Promise.all(['vitest', 'typecheck', 'build'].map(label =>
    acquireLocalWorkBudget({ ...options, label, requested: 1 })));
  const checkout = await acquireLocalWorkBudget({ ...options, label: 'git', interactive: true });
  assert.equal(checkout.workers, 1);
  const pending = acquireLocalWorkBudget(options);
  await jobs[0].release();
  const next = await pending;
  assert.equal(next.workers, 1);
  await jobs[0].release();
  assert.equal((await fs.readdir(options.lockDir)).length, 4);
  await Promise.all([...jobs, checkout, next].map(lease => lease.release()));
  assert.deepEqual(await fs.readdir(options.lockDir), []);
});

test('cancellation does not strand claims or invalidate a running job', async t => {
  const options = await isolatedBudget(t, 1);
  await fs.mkdir(path.join(options.lockDir, '0'));
  const running = await acquireLocalWorkBudget({ ...options, signal: AbortSignal.timeout(3000) });
  const cancellation = new AbortController();
  const queued = acquireLocalWorkBudget({
    ...options, signal: cancellation.signal, capacity() { cancellation.abort(); return 1; },
  });
  await assert.rejects(queued, { name: 'AbortError' });
  assert.deepEqual(await fs.readdir(options.lockDir), ['0']);
  await running.release();
  assert.deepEqual(await fs.readdir(options.lockDir), []);
});

test('a process in another directory cannot overlap the only slot, and exiting without release is recoverable', async t => {
  const options = await isolatedBudget(t, 1);
  const source = new URL('../shared/local-work-budget.mjs', import.meta.url).href;
  const worker = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireLocalWorkBudget } from ${JSON.stringify(source)};
    await acquireLocalWorkBudget({ lockDir: process.cwd(), capacity: () => 1, requested: 1, label: 'tester', env: {} });
    process.send('held');
    process.on('message', () => process.exit(0));
  `], { cwd: options.lockDir, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  const exited = once(worker, 'exit');
  assert.deepEqual(await Promise.race([once(worker, 'message'), exited]), ['held', undefined]);
  const retry = Promise.withResolvers();
  let attempts = 0;
  const queued = acquireLocalWorkBudget({
    ...options,
    capacity() {
      if (++attempts === 2) retry.resolve(true);
      return 1;
    },
  });
  assert.equal(await Promise.race([queued.then(() => false), retry.promise]), true);
  worker.send('finish');
  assert.equal((await exited)[0], 0);
  const lease = await queued;
  assert.equal(lease.workers, 1);
  const abandoned = worker.pid + '-abcdefab-cdef-abcd-efab-abcdefabcdef';
  const pendingDir = path.join(options.lockDir, 'pending-' + abandoned);
  await fs.mkdir(pendingDir);
  await fs.writeFile(path.join(pendingDir, abandoned), 'vitest');
  await lease.release();
  const recovered = await acquireLocalWorkBudget(options);
  await recovered.release();
  assert.deepEqual(await fs.readdir(options.lockDir), []);
});

test('child scripts under Vitest and Node tests do not wait for the parent lease and CI leaves no files', async t => {
  const options = await isolatedBudget(t, 1);
  const ci = await acquireLocalWorkBudget({ ...options, env: { CI: 'true' } });
  assert.equal(ci.workers, options.requested);
  assert.deepEqual(await fs.readdir(options.lockDir), []);
  const parent = await acquireLocalWorkBudget(options);
  for (const env of [{ VITEST_WORKER_ID: '1' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    const child = await acquireLocalWorkBudget({ ...options, env, signal: AbortSignal.timeout(3000) });
    assert.equal(child.workers, 1);
    await child.release();
  }
  assert.deepEqual(await fs.readdir(options.lockDir), ['0']);
  await parent.release();
});

test('Vitest uses one lease per run across projects and caps forks by the selected files', async t => {
  const options = await isolatedBudget(t, 4);
  const plugin = vitestWorkBudget({ env: {}, acquire: request => acquireLocalWorkBudget({ ...options, ...request }) });
  const config = { maxWorkers: 10, minWorkers: 4, poolOptions: { forks: { minForks: 4, maxForks: 10 } }, reporters: [] };
  let close;
  const vitest = { config, onClose(callback) { close = callback; } };
  plugin.configureVitest({ vitest });
  vitestWorkBudget({ env: {} }).configureVitest({ vitest });
  assert.equal(config.reporters.length, 1);
  await Promise.all(Array.from({ length: 3 }, () => config.reporters[0].onTestRunStart(['one'])));
  assert.equal((await fs.readdir(options.lockDir)).length, 1);
  assert.equal(config.maxWorkers, 1);
  assert.equal(config.minWorkers, 1);
  assert.deepEqual(config.poolOptions.forks, { minForks: 1, maxForks: 1 });
  await config.reporters[0].onTestRunEnd();
  await close();
  assert.deepEqual(await fs.readdir(options.lockDir), []);
});

test('watch mode releases its only slot between runs, and CI and unlimited mode skip admission', async t => {
  const options = await isolatedBudget(t, 5);
  const config = { watch: true, reporters: [] };
  const vitest = { config, onClose() {} };
  for (const env of [{ CI: '1' }, { GITHUB_ACTIONS: 'true' }, { CINDY_VITEST_MAX_WORKERS: 'auto' }]) {
    vitestWorkBudget({ env }).configureVitest({ vitest });
  }
  assert.equal(config.reporters.length, 0);
  vitestWorkBudget({ env: {}, acquire: request => acquireLocalWorkBudget({ ...options, ...request }) })
    .configureVitest({ vitest });
  for (let index = 0; index < 2; index++) {
    await config.reporters[0].onTestRunStart(['one', 'two']);
    assert.equal(config.maxWorkers, 1);
    await config.reporters[0].onTestRunStart(['manual rerun']);
    await config.reporters[0].onTestRunEnd();
    assert.equal((await fs.readdir(options.lockDir)).length, 1);
    await config.reporters[0].onTestRunEnd();
    assert.deepEqual(await fs.readdir(options.lockDir), []);
  }
});

test('closing Vitest cancels queued work without reporting a second close failure', async () => {
  const config = { reporters: [] };
  let close;
  const acquire = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  vitestWorkBudget({ env: {}, acquire }).configureVitest({ vitest: { config, onClose(fn) { close = fn; } } });
  const pending = config.reporters[0].onTestRunStart(['one']);
  await Promise.all([assert.rejects(pending, { name: 'AbortError' }), close()]);
});
