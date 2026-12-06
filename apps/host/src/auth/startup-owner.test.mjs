/*
 * Test value (docs/host/client-mode-account-switch.md §§3.3, 8.3, 9)
 * - Production entry: `resolveHostStartupOwner` (`apps/host/src/auth/startup-owner.ts`) with real
 *   `reconcileHostSkillProjectionOwner` (`apps/host/src/agent/skill-projection-owner.ts`) and real
 *   projection boundary files on disk.
 * - Rules:
 *   1. Startup always resolves owner from the committed session, regardless of whether 0, 1, or 2+
 *      `cindy-*.db` files exist on disk (two DBs pick session owner; one DB for A with session B picks B).
 *   2. Crash point (i) (session B written while boundary is `stable(A)` or `pending`) reconciles
 *      boundary to `stable(B)` via the §3.1 scoped capability and opens B.
 *   3. Tier 2(b) rollback crash (session A restored while boundary is `stable(B)` or `pending`)
 *      reconciles boundary back to `stable(A)` and opens A.
 *   4. Desktop coexistence hold skips boundary reconciliation (never touches shared projections while
 *      an embedded desktop owns the profile).
 * - Tier: unit/integration using temp dirs and real boundary files, no network or SQLite needed.
 */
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

  // Subcase 1: boundary is stable(A) while session is B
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

  // Subcase 2: boundary file is stuck in `pending` after crash during sweep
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
