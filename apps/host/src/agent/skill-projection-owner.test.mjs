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

  await assert.rejects(
    () => withGhostSkillProjectionOwnerCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /cannot publish the Ghost projection owner/,
  );

  await assert.rejects(
    () => withHostOwnerCommit(async () => undefined),
    /Another Host owner commit is already in progress/,
  );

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

  await assert.rejects(
    () => withGhostSkillProjectionOwnerCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /cannot publish the Ghost projection owner/,
  );

  await assert.rejects(
    () => leakedCommit({
      previousOwnerId: null,
      nextOwnerId: 'owner-b',
      prepareTransition: async () => undefined,
      commit: () => undefined,
    }),
    /capability has expired/,
  );

  const res = await reconcileHostSkillProjectionOwner({ userDataDir, ownerId: 'owner-b', previousOwnerId: 'owner-a' });
  assert.equal(res.reconciled, true);
  assert.equal(readGhostSkillProjectionBoundaryState()?.phase, 'stable');
  assert.equal(readGhostSkillProjectionBoundaryState()?.ownerId, 'owner-b');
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
