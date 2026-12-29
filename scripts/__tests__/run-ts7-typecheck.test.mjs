import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  acquireConcurrencySlot,
  buildTs7Env,
  capGoMemLimitMb,
  parseCliArgs,
  readCgroupMemoryLimitBytes,
  resolveEffectiveMemBytes,
  resolveGoMaxProcs,
  resolveGoMemLimit,
  resolveLocalConcurrency,
  resolveTs7Bin,
} from '../run-ts7-typecheck.mjs';
import {
  HEAP_LIMIT_MB,
  checkDesktopShard,
  memoryReport,
  parseMemoryUsedMb,
} from '../../apps/desktop/scripts/typecheck-shard.mjs';
import {
  DESKTOP_TYPECHECK_SHARDS,
  resolveTypecheckShardConcurrency,
  runDesktopTypecheckShards,
} from '../../apps/desktop/scripts/typecheck-all.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ts7-lock-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('run-ts7-typecheck env & concurrency helpers', () => {
  it('resolves local concurrency by memory budget and disables locking on CI', () => {
    const GiB = 1024 ** 3;
    assert.equal(resolveLocalConcurrency({}, 16 * GiB), 1);
    assert.equal(resolveLocalConcurrency({}, 32 * GiB), 1);
    assert.equal(resolveLocalConcurrency({}, 64 * GiB), 2);
    assert.equal(resolveLocalConcurrency({ CINDY_TYPECHECK_CONCURRENCY: '0' }, 64 * GiB), 0);
    assert.equal(resolveLocalConcurrency({ CINDY_TYPECHECK_CONCURRENCY: '3' }, 16 * GiB), 3);
    assert.equal(resolveLocalConcurrency({ CI: 'true' }, 16 * GiB), 0);
    assert.equal(resolveLocalConcurrency({ CI: '1' }, 16 * GiB), 0);
    assert.equal(resolveLocalConcurrency({ CI: 'false' }, 16 * GiB), 1);
    assert.equal(resolveLocalConcurrency({ GITHUB_ACTIONS: 'true' }, 64 * GiB), 0);
  });

  it('caps GOMAXPROCS locally while preserving explicit user overrides and full CI cores', () => {
    assert.equal(resolveGoMaxProcs({}, 16), '8');
    assert.equal(resolveGoMaxProcs({}, 4), '2');
    assert.equal(resolveGoMaxProcs({}, 2), '2');
    assert.equal(resolveGoMaxProcs({ CINDY_TYPECHECK_MAX_PROCS: '4' }, 16), '4');
    assert.equal(resolveGoMaxProcs({ GOMAXPROCS: '12' }, 16), undefined);
    assert.equal(resolveGoMaxProcs({ CI: 'true' }, 16), undefined);
  });

  it('sets GOMEMLIMIT and clears inherited NODE_OPTIONS without clobbering explicit GOMEMLIMIT', () => {
    assert.equal(resolveGoMemLimit({}, 12288), '12288MiB');
    assert.equal(resolveGoMemLimit({ CINDY_TYPECHECK_MEM_LIMIT_MB: '6144' }, 12288), '6144MiB');
    assert.equal(resolveGoMemLimit({ GOMEMLIMIT: '10GiB' }, 12288), undefined);

    const localEnv = buildTs7Env(
      { NODE_OPTIONS: '--max-old-space-size=8192' },
      { limitMb: 12288, cores: 12 },
    );
    assert.equal(localEnv.NODE_OPTIONS, '');
    assert.equal(localEnv.GOMEMLIMIT, '12288MiB');
    assert.equal(localEnv.GOMAXPROCS, '6');

    const ciEnv = buildTs7Env(
      { CI: 'true', NODE_OPTIONS: '--max-old-space-size=8192' },
      { limitMb: 12288, cores: 4 },
    );
    assert.equal(ciEnv.NODE_OPTIONS, '');
    assert.equal(ciEnv.GOMEMLIMIT, '12288MiB');
    assert.equal(ciEnv.GOMAXPROCS, undefined);
  });

  it('caps GOMEMLIMIT by cgroup-aware host memory and keeps a reserve for sibling processes', () => {
    const GiB = 1024 ** 3;
    assert.equal(resolveEffectiveMemBytes(32 * GiB, 12 * GiB), 12 * GiB);
    assert.equal(resolveEffectiveMemBytes(32 * GiB, null), 32 * GiB);
    assert.equal(capGoMemLimitMb(12288, {}, 12 * GiB), 8192);
    assert.equal(capGoMemLimitMb(12288, {}, 64 * GiB), 12288);
    assert.equal(capGoMemLimitMb(12288, { CINDY_TYPECHECK_RESERVE_MB: '2048' }, 12 * GiB), 10240);
    assert.equal(capGoMemLimitMb(12288, { CINDY_TYPECHECK_IGNORE_CGROUP: '1' }, 12 * GiB), 12288);
    assert.equal(capGoMemLimitMb(12288, {}, 6 * GiB), 2048);
    assert.equal(resolveGoMemLimit({}, 12288, 12 * GiB), '8192MiB');
    assert.equal(resolveGoMemLimit({}, 12288, 64 * GiB), '12288MiB');
    assert.equal(resolveGoMemLimit({ CINDY_TYPECHECK_MEM_LIMIT_MB: '6144' }, 12288, 12 * GiB), '6144MiB');

    const cappedEnv = buildTs7Env(
      { NODE_OPTIONS: '--max-old-space-size=8192' },
      { limitMb: 12288, cores: 12, hostMemBytes: 12 * GiB },
    );
    assert.equal(cappedEnv.GOMEMLIMIT, '8192MiB');
  });

  it('keeps explicit memory caps below the budget floor and takes the strictest cgroup ancestor limit', () => {
    const GiB = 1024 ** 3;
    assert.equal(capGoMemLimitMb(1024, {}, 16 * GiB), 1024);
    assert.equal(resolveGoMemLimit({ CINDY_TYPECHECK_MEM_LIMIT_MB: '1024' }, 12288, 16 * GiB), '1024MiB');

    const files = new Map([
      ['/proc/self/cgroup', '0::/app.slice/app-cindy.scope\n'],
      ['/sys/fs/cgroup/app.slice/app-cindy.scope/memory.max', `${16 * GiB}\n`],
      ['/sys/fs/cgroup/app.slice/memory.max', `${8 * GiB}\n`],
      ['/sys/fs/cgroup/memory.max', 'max\n'],
    ]);
    const readFile = (filePath) => {
      if (!files.has(filePath)) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return files.get(filePath);
    };
    assert.equal(readCgroupMemoryLimitBytes(readFile), 8 * GiB);

    const rootOnly = new Map([
      ['/proc/self/cgroup', '0::/x.slice/y.scope\n'],
      ['/sys/fs/cgroup/memory.max', `${4 * GiB}\n`],
    ]);
    const readRootOnly = (filePath) => {
      if (!rootOnly.has(filePath)) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return rootOnly.get(filePath);
    };
    assert.equal(readCgroupMemoryLimitBytes(readRootOnly), 4 * GiB);
  });

  it('parses the cgroup v1 memory controller line and its ancestors', () => {
    const GiB = 1024 ** 3;
    const files = new Map([
      ['/proc/self/cgroup', '4:cpu:/user.slice\n5:memory:/user.slice/user-1000.slice/app.slice/app-cindy.scope\n'],
      ['/sys/fs/cgroup/memory/user.slice/user-1000.slice/app.slice/app-cindy.scope/memory.limit_in_bytes', `${16 * GiB}\n`],
      ['/sys/fs/cgroup/memory/user.slice/user-1000.slice/memory.limit_in_bytes', `${10 * GiB}\n`],
    ]);
    const readFile = (filePath) => {
      if (!files.has(filePath)) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return files.get(filePath);
    };
    assert.equal(readCgroupMemoryLimitBytes(readFile), 10 * GiB);
  });

  it('resolves the side-by-side typescript-7 bin explicitly', () => {
    const binPath = resolveTs7Bin();
    assert.ok(fs.existsSync(binPath), `expected typescript-7 bin to exist: ${binPath}`);
    assert.equal(path.basename(binPath), 'tsc');
  });

  it('parses CLI options and passthrough tsc flags', () => {
    assert.deepEqual(
      parseCliArgs(['--mem-limit-mb', '8192', '--label', 'host', '--', '--noEmit', '-p', 'tsconfig.json']),
      { limitMb: 8192, label: 'host', tscArgs: ['--noEmit', '-p', 'tsconfig.json'] },
    );
    assert.throws(() => parseCliArgs(['--mem-limit-mb', 'abc']), /--mem-limit-mb/);
  });

  it('parses TS 7 --extendedDiagnostics memory output identically to TS 5', () => {
    const sample = [
      'Files:             511',
      'Memory used:    95288K',
      'Total time:     0.081s',
    ].join('\n');
    const usedMb = parseMemoryUsedMb(sample);
    assert.equal(usedMb, 95288 / 1024);
    assert.equal(memoryReport('tsconfig.main.json', HEAP_LIMIT_MB * 0.5).overBudget, false);
    assert.equal(memoryReport('tsconfig.main.json', HEAP_LIMIT_MB * 0.9).overBudget, true);
  });
});

describe('acquireConcurrencySlot', () => {
  it('acquires distinct slots up to maxSlots and releases cleanly without deleting another owner', () => {
    const lockDir = makeTempDir();
    const first = acquireConcurrencySlot({ maxSlots: 2, lockDir, pid: 101, isPidAlive: () => true });
    const second = acquireConcurrencySlot({ maxSlots: 2, lockDir, pid: 102, isPidAlive: () => true });
    assert.notEqual(first.slotPath, second.slotPath);
    assert.ok(fs.existsSync(first.slotPath));
    assert.ok(fs.existsSync(second.slotPath));

    first.release();
    assert.equal(fs.existsSync(first.slotPath), false);
    assert.equal(fs.existsSync(second.slotPath), true);

    const third = acquireConcurrencySlot({ maxSlots: 2, lockDir, pid: 103, isPidAlive: () => true });
    assert.equal(third.slotPath, first.slotPath);
    first.release();
    assert.equal(fs.existsSync(third.slotPath), true);

    second.release();
    third.release();
  });

  it('reclaims a stale lock left behind by a dead PID', () => {
    const lockDir = makeTempDir();
    const dead = acquireConcurrencySlot({ maxSlots: 1, lockDir, pid: 201 });

    const acquired = acquireConcurrencySlot({
      maxSlots: 1,
      lockDir,
      pid: 202,
      isPidAlive: (pid) => pid === 202,
    });
    assert.equal(acquired.slotPath, dead.slotPath);
    assert.match(fs.readdirSync(acquired.slotPath)[0], /^202-/);
    acquired.release();
  });

  it('does not remove a replacement owner while reclaiming a dead owner', () => {
    const lockDir = makeTempDir();
    const dead = acquireConcurrencySlot({ maxSlots: 1, lockDir, pid: 201 });
    let replacement;
    let waited = false;
    const waiter = acquireConcurrencySlot({
      maxSlots: 1,
      lockDir,
      pid: 203,
      isPidAlive: (pid) => {
        if (pid !== 201) return true;
        replacement = acquireConcurrencySlot({ maxSlots: 1, lockDir, pid: 202, isPidAlive: () => false });
        return false;
      },
      sleep: () => {
        assert.equal(waited, false);
        waited = true;
        assert.match(fs.readdirSync(dead.slotPath)[0], /^202-/);
        replacement.release();
      },
    });
    assert.equal(waited, true);
    waiter.release();
  });

  it('waits for a live owner even when its slot is more than 30 minutes old', () => {
    const lockDir = makeTempDir();
    const holder = acquireConcurrencySlot({ maxSlots: 1, lockDir, pid: 301 });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(holder.slotPath, old, old);
    let waited = false;
    const waiter = acquireConcurrencySlot({
      maxSlots: 1,
      lockDir,
      pid: 302,
      isPidAlive: () => true,
      sleep: () => {
        assert.equal(waited, false);
        waited = true;
        holder.release();
      },
    });
    assert.equal(waited, true);
    waiter.release();
  });

  it('waits until an occupied slot is freed and emits a single wait notice after 1s', () => {
    const lockDir = makeTempDir();
    const holder = acquireConcurrencySlot({ maxSlots: 1, lockDir, pid: 301, isPidAlive: () => true });

    let clock = 1000;
    let sleepCalls = 0;
    const notices = [];
    const waiter = acquireConcurrencySlot({
      maxSlots: 1,
      lockDir,
      label: 'desktop:main',
      pid: 302,
      isPidAlive: () => true,
      now: () => clock,
      pollMs: 250,
      onWait: (msg) => notices.push(msg),
      sleep: () => {
        sleepCalls++;
        clock += 600;
        if (sleepCalls === 3) holder.release();
      },
    });

    assert.equal(sleepCalls, 3);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /desktop:main/);
    waiter.release();
  });
});

describe('desktop parallel typecheck shard runner', () => {
  it('rechecks imported exports after restoring older files and clears diagnostics after repair', async () => {
    const env = { ...process.env, CI: 'false', GITHUB_ACTIONS: 'false', CINDY_TYPECHECK_CONCURRENCY: '1' };
    const dir = makeTempDir();
    const config = 'tsconfig.test.json';
    fs.writeFileSync(path.join(dir, config), JSON.stringify({ files: ['src.ts', 'api.ts'], compilerOptions: { types: [], skipLibCheck: true } }));
    const input = path.join(dir, 'src.ts');
    const api = path.join(dir, 'api.ts');
    const check = () => checkDesktopShard(dir, config, env);
    fs.writeFileSync(input, 'import { answer } from "./api.js"; const value: number = answer;');
    fs.writeFileSync(api, 'export const answer = 42;');
    assert.equal((await check()).status, 0);
    fs.writeFileSync(api, 'export const other = 42;');
    fs.utimesSync(api, 1, 1);
    const missing = await check();
    assert.notEqual(missing.status, 0);
    assert.match(missing.stdout, /TS2305/);
    fs.writeFileSync(api, 'export const answer = "wrong";');
    const changed = await check();
    assert.notEqual(changed.status, 0);
    assert.match(changed.stdout, /TS2322/);
    fs.writeFileSync(api, 'export const answer = 47;');
    assert.equal((await check()).status, 0);
    const ci = await checkDesktopShard(dir, config, { ...env, CI: '1' });
    assert.equal(ci.status, 0);
    assert.doesNotMatch(ci.stdout, /^Files:\s+0\s*$/m);
  });

  it('covers every shard verified by check-typecheck-shards.mjs including tsconfig.main-tests-b.json', () => {
    const desktopDir = fileURLToPath(new URL('../../apps/desktop', import.meta.url));
    const checkRun = spawnSync(
      process.execPath,
      ['scripts/check-typecheck-shards.mjs'],
      { cwd: desktopDir, encoding: 'utf8' },
    );
    assert.equal(checkRun.status, 0, checkRun.stderr);
    const verifiedShards = [...checkRun.stdout.matchAll(/\[typecheck-shards\] (tsconfig\.[^\s:]+):/g)]
      .map((match) => match[1]);
    assert.ok(verifiedShards.includes('tsconfig.main-tests-b.json'));
    assert.deepEqual([...DESKTOP_TYPECHECK_SHARDS].sort(), [...verifiedShards].sort());
    for (const tsconfig of DESKTOP_TYPECHECK_SHARDS) {
      assert.ok(fs.existsSync(path.join(desktopDir, tsconfig)), `missing ${tsconfig}`);
    }

    const desktopPkg = JSON.parse(
      fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'),
    );
    assert.equal(desktopPkg.scripts.typecheck, 'node scripts/typecheck-all.mjs');
  });

  it('resolves shard concurrency from memory budget, explicit overrides, and CI safety', () => {
    const GiB = 1024 ** 3;
    assert.equal(resolveTypecheckShardConcurrency({ env: {}, totalMemBytes: 16 * GiB }), 1);
    assert.equal(resolveTypecheckShardConcurrency({ env: {}, totalMemBytes: 32 * GiB }), 1);
    assert.equal(resolveTypecheckShardConcurrency({ env: {}, totalMemBytes: 64 * GiB }), 2);
    assert.equal(
      resolveTypecheckShardConcurrency({ env: { CINDY_TYPECHECK_CONCURRENCY: '3' }, totalMemBytes: 16 * GiB }),
      3,
    );
    assert.equal(
      resolveTypecheckShardConcurrency({ env: { CINDY_TYPECHECK_CONCURRENCY: '0' }, totalMemBytes: 64 * GiB }),
      DESKTOP_TYPECHECK_SHARDS.length,
    );
    assert.equal(resolveTypecheckShardConcurrency({ env: { CI: 'true' }, totalMemBytes: 64 * GiB }), 1);
    assert.equal(resolveTypecheckShardConcurrency({ env: { GITHUB_ACTIONS: 'true' }, totalMemBytes: 64 * GiB }), 1);
  });

  it('runs shards in parallel up to the concurrency bound and preserves order and exit status', async () => {
    const shards = ['a.json', 'b.json', 'c.json', 'd.json'];
    let active = 0;
    let maxActive = 0;
    const completed = [];
    const releases = [];

    const pending = runDesktopTypecheckShards({
      shards,
      concurrency: 2,
      runShard: async (tsconfig) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => releases.push(() => resolve()));
        active -= 1;
        return {
          status: tsconfig === 'c.json' ? 2 : 0,
          signal: null,
          stdout: `${tsconfig}\n`,
          stderr: '',
        };
      },
      onShardComplete: (result) => completed.push(result.tsconfig),
    });

    while (releases.length < 2) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(active, 2);
    releases.shift()();
    while (releases.length < 2) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(maxActive, 2);
    while (releases.length > 0 || completed.length < shards.length) {
      const release = releases.shift();
      if (release) release();
      else await new Promise((resolve) => setImmediate(resolve));
    }

    const results = await pending;
    assert.equal(maxActive, 2);
    assert.deepEqual(
      results.map((r) => [r.tsconfig, r.status]),
      [
        ['a.json', 0],
        ['b.json', 0],
        ['c.json', 2],
        ['d.json', 0],
      ],
    );
  });
});
