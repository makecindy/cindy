// 依据：scripts/run-ts7-typecheck.mjs 与 apps/desktop/scripts/typecheck-shard.mjs 的资源限额与并发锁契约。
// 覆盖缺口：TS 7 原生 Go 编译器不认 NODE_OPTIONS=--max-old-space-size 且默认占满全核；
//   多 worktree 并行时需要跨进程槽位锁、僵尸锁自愈及 CI 豁免。
// 最小失败输入：CI 误开锁、覆盖用户显式 GOMAXPROCS/GOMEMLIMIT、僵尸 PID 死锁、误删他人槽位。
// Tier：runner（node --test，无真实等待，单文件 < 0.2s）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  acquireConcurrencySlot,
  buildTs7Env,
  parseCliArgs,
  resolveGoMaxProcs,
  resolveGoMemLimit,
  resolveLocalConcurrency,
  resolveTs7Bin,
} from '../run-ts7-typecheck.mjs';
import {
  HEAP_LIMIT_MB,
  memoryReport,
  parseMemoryUsedMb,
} from '../../apps/desktop/scripts/typecheck-shard.mjs';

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

    // Releasing first a second time after another holder re-acquires the same slot must be a no-op.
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
