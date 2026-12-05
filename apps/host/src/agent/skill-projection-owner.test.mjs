/*
 * 测试价值
 * - 生产入口与可观察结果：refuseSkillProjectionOwnerCommit + withHostOwnerCommit +
 *   withGhostSkillProjectionOwnerCommit + reconcileHostSkillProjectionOwner；
 *   验证 serve 默认拒绝对外提交 owner、切换期间并发/他方提交仍被拒、失败后恢复拒绝与能力失效。
 * - Bug／规则依据：docs/host/client-mode-account-switch.md §3.1 必做三条测试：
 *   1. 这几处之外 serve 照旧拒绝；
 *   2. 一次切换进行中，另一个提交尝试被拒；
 *   3. 切换失败后，恢复为拒绝。
 * - 现有覆盖缺口：新入口 withHostOwnerCommit / withScopedOwnerCommitCapability 尚无单测。
 * - 最小失败输入：用全局开关代替词法能力导致并发提交放行，或失败未撤销能力导致后续调用仍放行。
 * - tier：unit（临时目录 + 真实边界状态文件与锁）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  readGhostSkillProjectionBoundaryState,
  withGhostSkillProjectionOwnerCommit,
} from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  commitLoginSessionAndOwner,
  reconcileHostSkillProjectionOwner,
  refuseSkillProjectionOwnerCommit,
  withHostOwnerCommit,
} from './skill-projection-owner.ts';

function withIsolatedProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-owner-commit-'));
  const userDataDir = path.join(dir, 'profile');
  const appDataDir = path.join(dir, 'appdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  configureUserDataDir(userDataDir);
  configureAppDataDir(appDataDir);
  refuseSkillProjectionOwnerCommit();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { userDataDir, appDataDir };
}

test('serve still refuses owner commits outside the lexically scoped Host entry (§3.1 test 1)', async (t) => {
  withIsolatedProfile(t);
  await assert.rejects(
    () => withGhostSkillProjectionOwnerCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-a',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /cannot publish the Ghost projection owner/,
  );
  assert.equal(readGhostSkillProjectionBoundaryState(), null);
});

test('while one Host owner commit is in flight, both external and overlapping commits are refused (§3.1 test 2)', async (t) => {
  withIsolatedProfile(t);
  let releaseTransition;
  const inTransition = new Promise((resolve) => { releaseTransition = resolve; });
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let leakedCommit = null;

  const first = withHostOwnerCommit(async (commitOwner) => {
    leakedCommit = commitOwner;
    await commitOwner({
      previousOwnerId: null,
      nextOwnerId: 'owner-a',
      prepareTransition: async () => {
        enteredResolve();
        await inTransition;
      },
      commit: () => undefined,
    });
  });

  await entered;

  // An unrelated caller in serve calling withGhostSkillProjectionOwnerCommit must still be refused.
  await assert.rejects(
    () => withGhostSkillProjectionOwnerCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /cannot publish the Ghost projection owner/,
  );

  // A second overlapping withHostOwnerCommit must also be refused.
  await assert.rejects(
    () => withHostOwnerCommit(async () => undefined),
    /Another Host owner commit is already in progress/,
  );

  // A re-entrant call to the same scoped capability while in flight must be refused.
  await assert.rejects(
    () => leakedCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /already in progress/,
  );

  releaseTransition();
  await first;

  const state = readGhostSkillProjectionBoundaryState();
  assert.equal(state?.phase, 'stable');
  assert.equal(state?.ownerId, 'owner-a');

  // After scope exit, even a leaked capability closure is permanently revoked.
  await assert.rejects(
    () => leakedCommit({
      previousOwnerId: 'owner-a',
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /capability has expired/,
  );
});

test('after a scoped Host owner commit fails, refusal holds and leaked capability is revoked (§3.1 test 3)', async (t) => {
  const { userDataDir } = withIsolatedProfile(t);
  let leakedCommit = null;

  await assert.rejects(
    () => withHostOwnerCommit(async (commitOwner) => {
      leakedCommit = commitOwner;
      await commitOwner({
        previousOwnerId: null,
        nextOwnerId: 'owner-a',
        prepareTransition: async () => {
          throw new Error('simulated-transition-failure');
        },
        commit: () => undefined,
      });
    }),
    /simulated-transition-failure/,
  );

  // Normal serve callers remain refused.
  await assert.rejects(
    () => withGhostSkillProjectionOwnerCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /cannot publish the Ghost projection owner/,
  );

  // Leaked capability from the failed scope is permanently revoked.
  await assert.rejects(
    () => leakedCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /capability has expired/,
  );

  // A fresh authorized reconciliation (e.g. startup recovery) succeeds cleanly and restores stable state.
  const res = await reconcileHostSkillProjectionOwner({ userDataDir, ownerId: 'owner-b', previousOwnerId: 'owner-a' });
  assert.equal(res.reconciled, true);
  assert.equal(readGhostSkillProjectionBoundaryState()?.phase, 'stable');
  assert.equal(readGhostSkillProjectionBoundaryState()?.ownerId, 'owner-b');
  // Already stable -> no-op.
  assert.deepEqual(await reconcileHostSkillProjectionOwner({ userDataDir, ownerId: 'owner-b' }), { reconciled: false });
});

test('commitLoginSessionAndOwner rolls back vault when session write fails', async (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-skill-owner-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const vaultState = { activeAccountKey: 'global:owner-a', tombstones: ['global:owner-b'] };
  const sessionRecords = new Map([['auth:session', 'session-a']]);
  let commitOwnerCalled = false;
  let restoreVaultCalled = false;

  await assert.rejects(
    () => commitLoginSessionAndOwner({
      userDataDir,
      record: 'session-b',
      nextOwnerId: 'owner-b',
      previousOwnerId: 'owner-a',
      sessionKey: 'auth:session',
      withVaultLock: async (task) => task(),
      store: {
        read: (key) => sessionRecords.get(key) ?? null,
        write: () => {
          throw new Error('ENOSPC: no space left on device');
        },
        remove: (key) => { sessionRecords.delete(key); },
      },
      writeVault: () => {
        const previousActive = vaultState.activeAccountKey;
        const previousTombstones = [...vaultState.tombstones];
        vaultState.activeAccountKey = 'global:owner-b';
        vaultState.tombstones = [];
        return () => {
          restoreVaultCalled = true;
          vaultState.activeAccountKey = previousActive;
          vaultState.tombstones = previousTombstones;
        };
      },
      commitOwner: async () => {
        commitOwnerCalled = true;
      },
    }),
    /ENOSPC/,
  );

  assert.equal(commitOwnerCalled, false, 'commitOwner must not run after session write throws');
  assert.equal(restoreVaultCalled, true, 'restoreVault must roll back vault when session write throws');
  assert.equal(vaultState.activeAccountKey, 'global:owner-a');
  assert.deepEqual(vaultState.tombstones, ['global:owner-b']);
  assert.equal(sessionRecords.get('auth:session'), 'session-a');
});
