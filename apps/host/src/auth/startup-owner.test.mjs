import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  configureProjectionBoundaryOwnerCommit,
  readGhostSkillProjectionBoundaryState,
} from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { reconcileHostSkillProjectionOwner } from '../agent/skill-projection-owner.ts';
import { resolveHostStartupOwner } from './startup-owner.ts';

function setupProfileDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-startup-owner-'));
  const appDataDir = path.join(dir, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  configureUserDataDir(dir);
  configureAppDataDir(appDataDir);
  configureProjectionBoundaryOwnerCommit(() => false);
  t.after(() => {
    configureProjectionBoundaryOwnerCommit(() => true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('two DB files on disk (cindy-a.db, cindy-b.db) still resolve the committed session owner (§3.3)', async (t) => {
  const dir = setupProfileDir(t);
  fs.writeFileSync(path.join(dir, 'cindy-owner-a.db'), '');
  fs.writeFileSync(path.join(dir, 'cindy-owner-b.db'), '');
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: 'owner-b' });

  const resolved = await resolveHostStartupOwner({
    userDataDir: dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    setAccountRealm: () => {},
    resolveAccountUser: async (expectedOwner) => {
      assert.equal(expectedOwner, null, 'must never constrain session resolution by DB filename count');
      return { id: 'owner-b' };
    },
    scanDesktops: async () => [],
  });
  assert.deepEqual(resolved, {
    mode: 'session',
    ownerId: 'owner-b',
    user: { id: 'owner-b' },
    realm: 'global',
  });
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.ownerId, 'owner-b');
});

test('single DB file for A on disk while session belongs to B opens B without mismatch (§3.3)', async (t) => {
  const dir = setupProfileDir(t);
  fs.writeFileSync(path.join(dir, 'cindy-owner-a.db'), '');
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: 'owner-a' });

  const resolved = await resolveHostStartupOwner({
    userDataDir: dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    setAccountRealm: () => {},
    resolveAccountUser: async () => ({ id: 'owner-b' }),
    scanDesktops: async () => [],
  });
  assert.equal(resolved.mode, 'session');
  assert.equal(resolved.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.phase, 'stable');
});

test('crash point (i): session B on disk with boundary stable(A) or pending reconciles boundary to B (§8.3)', async (t) => {
  const dir = setupProfileDir(t);
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: 'owner-a' });

  const resolved1 = await resolveHostStartupOwner({
    userDataDir: dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    setAccountRealm: () => {},
    resolveAccountUser: async () => ({ id: 'owner-b' }),
    scanDesktops: async () => [],
  });
  assert.equal(resolved1.mode, 'session');
  assert.equal(resolved1.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.phase, 'stable');

  const boundaryFile = path.join(dir, 'ghost-skill-projection-boundary.json');
  fs.writeFileSync(boundaryFile, JSON.stringify({
    version: 1,
    phase: 'pending',
    ownerId: 'owner-a',
    nextOwnerId: 'owner-b',
    updatedAt: Date.now(),
  }));
  const resolved2 = await resolveHostStartupOwner({
    userDataDir: dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    setAccountRealm: () => {},
    resolveAccountUser: async () => ({ id: 'owner-b' }),
    scanDesktops: async () => [],
  });
  assert.equal(resolved2.mode, 'session');
  assert.equal(resolved2.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.phase, 'stable');
});

test('desktop coexistence hold or scan failure refuses startup BEFORE refreshing shared credentials or reconciling projections', async (t) => {
  const dir = setupProfileDir(t);
  await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: 'owner-a' });
  let resolveUserCalled = false;
  let reconcileCalled = false;

  const resolved = await resolveHostStartupOwner({
    userDataDir: dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    setAccountRealm: () => {},
    resolveAccountUser: async () => {
      resolveUserCalled = true;
      return { id: 'owner-b' };
    },
    scanDesktops: async () => [4242],
    reconcileOwner: async () => {
      reconcileCalled = true;
      return { reconciled: true };
    },
  });
  assert.deepEqual(resolved, { mode: 'blocked', realm: 'global', desktops: [4242] });
  assert.equal(resolveUserCalled, false, 'must not refresh/rotate shared credentials while desktop holds profile');
  assert.equal(reconcileCalled, false, 'must not reconcile shared projections while desktop holds profile');
  assert.equal(readGhostSkillProjectionBoundaryState(dir)?.ownerId, 'owner-a');

  const scanError = Object.assign(new Error('cannot scan'), { code: 'EACCES' });
  const failedScan = await resolveHostStartupOwner({
    userDataDir: dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'cn' }),
    setAccountRealm: () => {},
    resolveAccountUser: async () => {
      resolveUserCalled = true;
      return { id: 'owner-b' };
    },
    scanDesktops: async () => { throw scanError; },
    reconcileOwner: async () => {
      reconcileCalled = true;
      return { reconciled: true };
    },
  });
  assert.deepEqual(failedScan, { mode: 'blocked', realm: 'cn', desktops: [], scanErrorCode: 'EACCES' });
  assert.equal(resolveUserCalled, false, 'must fail closed on scan failure before refreshing shared credentials');
  assert.equal(reconcileCalled, false);
});

test('disconnected local startup retains the WAL commit and never consults cloud auth', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { ownerDatabasePath } = await import('../../../desktop/src/main/localDb/modelDefaultsProfile.ts');
  const { acquireHostAdmission } = await import('@cindy/maker-core/handover-gate');
  const { configureHostOwner } = await import('../agent/claude-auth.mjs');
  const { getActiveAppSession } = await import('../../../desktop/src/main/appSessionState.ts');
  const { projectHostAuthState } = await import('../auth-state.ts');
  const profile = fs.realpathSync(setupProfileDir(t));
  const occupancy = await acquireHostAdmission(profile, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  const db = new DatabaseSync(ownerDatabasePath(profile, 'local-v1'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE messages(text); INSERT INTO messages VALUES ('last offline write')");
    const session = path.join(profile, 'app-session.json');
    fs.writeFileSync(session, JSON.stringify({ activeMode: 'local' }));
    const rejectCloud = () => assert.fail('offline mode contacted cloud auth');
    const deps = { userDataDir: profile, localAdmission: occupancy.admission, readAdoptedSessionState: rejectCloud,
      setAccountRealm: rejectCloud, resolveAccountUser: rejectCloud, scanDesktops: rejectCloud };
    const result = await resolveHostStartupOwner(deps);
    assert.deepEqual(result, { mode: 'local', ownerId: 'local-v1' });
    configureHostOwner({ userDataDir: profile, ownerId: result.ownerId, mode: result.mode });
    const active = getActiveAppSession();
    const auth = projectHostAuthState({ account: { authenticated: false, realm: null }, accountUser: null,
      owner: active.dataOwnerId, generation: active.generation, deviceId: null, mode: active.mode });
    assert.deepEqual([auth.mode, auth.dataOwnerId, auth.canEnterApp, auth.isAuthenticated, auth.user], ['local', 'local-v1', true, false, null]);
    const read = new DatabaseSync(ownerDatabasePath(profile, 'local-v1'), { readOnly: true });
    try { assert.deepEqual(read.prepare('SELECT text FROM messages').all().map(row => row.text), ['last offline write']); }
    finally { read.close(); }
    fs.writeFileSync(session, JSON.stringify({ activeMode: 'signed-out' }));
    assert.equal((await resolveHostStartupOwner({ ...deps, explicitOwner: 'local-v1' })).mode, 'signed-out');
    const stale = projectHostAuthState({ mode: 'signed-out', account: { authenticated: true, realm: null },
      accountUser: { id: 'old' }, owner: 'old', generation: 2, deviceId: null });
    assert.deepEqual([stale.owner, stale.canEnterApp], [null, false]);
  } finally { configureHostOwner({ userDataDir: profile, ownerId: null }); db.close(); occupancy.release(); }
});
