/*
 * Test value (docs/host/client-mode-account-switch.md §§3.5, 8.1, 8.2, 8.4, 8.5, 9)
 * - Production entry: `createHostAccountSwitcher` (`apps/host/src/auth/account-switch.ts`),
 *   `runOwnerBoundary` (`apps/host/src/agent/owner-boundary.ts`), `resolveHostStartupOwner`
 *   (`apps/host/src/auth/startup-owner.ts`), and `logoutHostSession` (`apps/host/src/auth/logout.mjs`),
 *   backed by a real temp profile dir + real `withGhostSkillProjectionOwnerCommit` / `withHostOwnerCommit`.
 * - Rules: preflight B before begin (no mutation to A on failure; rotated B token kept in vault on failure);
 *   three-tier failure rollback (2a, 2b session-first-then-owner + crash recovery, 3 error state + recovery);
 *   desktop-held gate ⑥ blocks mutations with 0 auth calls & 0 writes; running turns require `interruptConfirmed`;
 *   sync runs network outside vault lock and CAS-writes inside lock; error-state login recovery & error-state logout.
 * - Tier: unit/integration with fake auth client & in-memory vault store, real fs projection boundary.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { accountVaultKey, AuthApiError, parseAuthSessionRecord, passportVaultKey } from '@cindy/auth-client';
import {
  beginAppSessionBoundary,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import {
  configureProjectionBoundaryOwnerCommit,
  readGhostSkillProjectionBoundaryState,
} from '../../../desktop/src/main/authBoundaryQuarantine.ts';
import {
  AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY,
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
} from '../../../desktop/src/main/authCredentialKeys.ts';
import {
  emptyAuthAccountVault,
  readAuthAccountVaultFromStore,
  writeAuthAccountVaultToStore,
  writePassportSessionToVaultCore,
} from '../../../desktop/src/main/authAccountVaultCore.ts';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { OwnerDatabaseError } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createOwnerBoundaryStop, runOwnerBoundary } from '../agent/owner-boundary.ts';
import { reconcileHostSkillProjectionOwner, withHostOwnerCommit } from '../agent/skill-projection-owner.ts';
import { serializeHostSession } from './device-identity.mjs';
import { createHostAccountSwitcher, RUNNING_TURNS_CONFIRMATION_REQUIRED } from './account-switch.ts';
import { logoutHostSession } from './logout.mjs';
import { resolveHostStartupOwner } from './startup-owner.ts';

function makeMembership(id, { realm = 'global', passportId = `passport-${id}`, kind = 'personal', displayName = id } = {}) {
  return {
    id,
    passportId,
    kind,
    role: 'owner',
    displayName,
    email: `${id}@example.invalid`,
    avatarUrl: null,
    orgId: kind === 'org' ? `org-${id}` : null,
    orgName: kind === 'org' ? `Org ${id}` : null,
    orgLogoUrl: null,
    realm,
  };
}

async function createSwitchHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-switch-'));
  const appDataDir = path.join(dir, 'appData');
  fs.mkdirSync(appDataDir, { recursive: true });
  configureUserDataDir(dir);
  configureAppDataDir(appDataDir);
  configureProjectionBoundaryOwnerCommit(() => false);
  t.after(() => {
    configureProjectionBoundaryOwnerCommit(() => true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Seed projection boundary as stable(owner-a) unless overridden.
  const initialOwner = opts.initialOwner === undefined ? 'owner-a' : opts.initialOwner;
  if (initialOwner && opts.seedBoundary !== false) {
    await reconcileHostSkillProjectionOwner({ userDataDir: dir, ownerId: initialOwner });
  }

  const records = new Map();
  const store = {
    read: (k) => records.get(k) ?? null,
    write: (k, v) => { records.set(k, v); },
    remove: (k) => { records.delete(k); },
  };

  const vault = emptyAuthAccountVault();
  const keyA = accountVaultKey('global', 'owner-a');
  const keyB = accountVaultKey('global', 'owner-b');
  writeResourceSessionToVault(
    vault,
    { accessToken: 'acc-a', refreshToken: 'ref-a-1', membership: makeMembership('owner-a') },
    'global',
    'passport-owner-a',
    { markActive: initialOwner === 'owner-a', lastUsedAt: 200 },
  );
  writeResourceSessionToVault(
    vault,
    { accessToken: 'acc-b', refreshToken: 'ref-b-1', membership: makeMembership('owner-b') },
    'global',
    'passport-owner-b',
    { markActive: false, lastUsedAt: 100 },
  );
  writePassportSessionToVaultCore(vault, {
    realm: 'global',
    passportId: 'passport-owner-a',
    accountRefreshToken: 'pass-ref-a-1',
    memberships: [makeMembership('owner-a')],
  });
  writePassportSessionToVaultCore(vault, {
    realm: 'global',
    passportId: 'passport-owner-b',
    accountRefreshToken: 'pass-ref-b-1',
    memberships: [makeMembership('owner-b')],
  });
  writeAuthAccountVaultToStore(store, vault);
  if (initialOwner === 'owner-a') {
    store.write(AUTH_SESSION_KEY, serializeHostSession('global', 'ref-a-1', 'host-device-1'));
  }

  const trace = [];
  let lockDepth = 0;
  let held = opts.held ?? false;
  let logoutInFlight = false;
  let loginCommitSealed = false;
  let hasActiveRuntime = initialOwner !== null;
  let hasRunningTurns = opts.hasRunningTurns ?? false;
  let currentAccount = initialOwner ? { ownerId: initialOwner, realm: 'global' } : null;
  let errorState = null;
  const authChangedEvents = [];
  const authCalls = [];
  const ownerBoundary = createOwnerBoundaryStop({
    beginStop: () => { trace.push('ownerBoundary:beginStop'); },
  });

  const defaultClient = {
    async refresh(token) {
      authCalls.push({ op: 'refresh', token, lockDepth });
      if (opts.onRefresh) return opts.onRefresh(token, { lockDepth });
      if (token === 'ref-b-1') {
        return {
          accessToken: 'acc-b-2',
          refreshToken: 'ref-b-2',
          membership: makeMembership('owner-b'),
        };
      }
      if (token === 'ref-a-1') {
        return {
          accessToken: 'acc-a-2',
          refreshToken: 'ref-a-2',
          membership: makeMembership('owner-a'),
        };
      }
      throw new AuthApiError('INVALID_REFRESH_TOKEN', 401, 'rejected');
    },
    async refreshAccount(token) {
      authCalls.push({ op: 'refreshAccount', token, lockDepth });
      if (opts.onRefreshAccount) return opts.onRefreshAccount(token, { lockDepth });
      return { accountToken: `acct-tok-${token}`, accountRefreshToken: `${token}-rot` };
    },
    async getAccountMemberships(accountToken) {
      authCalls.push({ op: 'getAccountMemberships', accountToken, lockDepth });
      if (opts.onGetMemberships) return opts.onGetMemberships(accountToken, { lockDepth });
      if (accountToken.includes('pass-ref-a')) {
        return [{ ...makeMembership('owner-a'), membershipId: 'owner-a', displayName: 'Owner A Synced' }];
      }
      return [{ ...makeMembership('owner-b'), membershipId: 'owner-b', displayName: 'Owner B Synced' }];
    },
    async exchangeAccountMembership(accountToken, membershipId) {
      authCalls.push({ op: 'exchangeAccountMembership', accountToken, membershipId, lockDepth });
      return {
        accessToken: `exch-acc-${membershipId}`,
        refreshToken: `exch-ref-${membershipId}`,
        membership: makeMembership(membershipId),
      };
    },
  };

  const switcher = createHostAccountSwitcher({
    userDataDir: dir,
    packageRegion: opts.packageRegion ?? 'global',
    getDeviceId: () => 'host-device-1',
    openStore: async () => store,
    withVaultLock: async (task) => {
      lockDepth += 1;
      try {
        return await task();
      } finally {
        lockDepth -= 1;
      }
    },
    createAuthClient: () => defaultClient,
    isProfileHeld: () => held,
    isLogoutInFlight: () => logoutInFlight,
    isLoginCommitSealed: () => loginCommitSealed,
    hasActiveRuntime: () => hasActiveRuntime,
    hasRunningTurns: () => hasRunningTurns,
    getCurrentAccount: () => currentAccount,
    readProjectionBoundaryState: () =>
      opts.readProjectionBoundaryState
        ? opts.readProjectionBoundaryState()
        : readGhostSkillProjectionBoundaryState(dir),
    runBoundary: async (steps) => {
      trace.push('runBoundary:enter');
      const releaseBoundary = beginAppSessionBoundary();
      try {
        return await runOwnerBoundary(ownerBoundary, {
          beforeDispose: async () => {
            trace.push('beforeDispose');
            await steps.beforeDispose?.();
          },
          dispose: async () => {
            trace.push('dispose');
            await steps.dispose();
          },
          afterDispose: async () => {
            trace.push('afterDispose');
            return steps.afterDispose();
          },
        });
      } finally {
        releaseBoundary();
        trace.push('runBoundary:exit');
      }
    },
    withAppSessionBoundary: async (task) => {
      const releaseBoundary = beginAppSessionBoundary();
      try {
        return await task();
      } finally {
        releaseBoundary();
      }
    },
    resumeOwnerRequests: () => {
      trace.push('hook:resumeOwnerRequests');
    },
    beforeDispose: async () => {
      trace.push('hook:beforeDispose');
    },
    disposeRuntime: async () => {
      trace.push('hook:disposeRuntime');
      hasActiveRuntime = false;
      hasRunningTurns = false;
    },
    activateRuntime: async ({ ownerId, realm }) => {
      trace.push(`hook:activateRuntime:${ownerId}`);
      if (opts.onActivateRuntime) await opts.onActivateRuntime({ ownerId, realm, store, dir });
      currentAccount = { ownerId, realm };
      hasActiveRuntime = true;
      errorState = null;
    },
    reopenPreviousRuntime: async ({ ownerId, realm }) => {
      trace.push(`hook:reopenPreviousRuntime:${ownerId}`);
      if (opts.onReopenPreviousRuntime) await opts.onReopenPreviousRuntime({ ownerId, realm, store, dir });
      currentAccount = { ownerId, realm };
      hasActiveRuntime = true;
      errorState = null;
    },
    commitVolatileCloud: (ownerId) => {
      trace.push(`hook:commitVolatileCloud:${ownerId}`);
    },
    enterErrorState: (reason) => {
      trace.push(`hook:enterErrorState:${reason}`);
      errorState = reason;
      currentAccount = null;
      hasActiveRuntime = false;
    },
    clearUnavailable: () => {
      trace.push('hook:clearUnavailable');
      errorState = null;
    },
    clearEvents: () => {
      trace.push('hook:clearEvents');
    },
    publishAuthChanged: () => {
      trace.push('hook:publishAuthChanged');
      authChangedEvents.push({ owner: currentAccount?.ownerId ?? null, errorState });
    },
    commitOwner: opts.commitOwner ?? withHostOwnerCommit,
    reconcileOwner: opts.reconcileOwner ?? reconcileHostSkillProjectionOwner,
    sleep: async () => {},
  });

  return {
    dir,
    store,
    records,
    keyA,
    keyB,
    trace,
    authCalls,
    authChangedEvents,
    switcher,
    setHeld: (v) => { held = v; },
    setRunningTurns: (v) => { hasRunningTurns = v; },
    setLogoutInFlight: (v) => { logoutInFlight = v; },
    setLoginCommitSealed: (v) => { loginCommitSealed = v; },
    getCurrentAccount: () => currentAccount,
    getErrorState: () => errorState,
    hasActiveRuntime: () => hasActiveRuntime,
  };
}

test('preflight failure or read-only precheck failure leaves A untouched without calling begin()', async (t) => {
  // Case 1: B refresh fails with REGION_MISMATCH (personal CN account on global Host)
  const h1 = await createSwitchHarness(t, {
    packageRegion: 'cn',
    onRefresh: async () => ({
      accessToken: 'acc-b-2',
      refreshToken: 'ref-b-2',
      membership: makeMembership('owner-b', { kind: 'personal' }),
    }),
  });
  await assert.rejects(
    h1.switcher.switchAccount({ accountKey: h1.keyB }),
    (err) => err?.code === 'REGION_MISMATCH',
  );
  assert.deepEqual(h1.trace, [], 'begin/dispose must never run on region mismatch');
  assert.equal(parseAuthSessionRecord(h1.store.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-a-1');
  assert.equal(h1.getCurrentAccount()?.ownerId, 'owner-a');
  // Rotated B token written in Step 2 must still be persisted in vault without marking B active.
  const v1 = readAuthAccountVaultFromStore(h1.store);
  assert.equal(v1.activeAccountKey, h1.keyA);
  assert.equal(v1.resources[h1.keyB]?.refreshToken, 'ref-b-2');

  // Case 2: Read-only projection boundary check fails (boundary is pending)
  const h2 = await createSwitchHarness(t, {
    readProjectionBoundaryState: () => ({ phase: 'pending', ownerId: 'owner-a' }),
  });
  await assert.rejects(
    h2.switcher.switchAccount({ accountKey: h2.keyB }),
    (err) => err?.code === 'PROJECTION_BOUNDARY_UNAVAILABLE',
  );
  assert.deepEqual(h2.trace, [], 'begin/dispose must never run when projection boundary is pending');
  assert.equal(h2.getCurrentAccount()?.ownerId, 'owner-a');
  // B's rotated token written before boundary precheck remains usable in vault!
  assert.equal(readAuthAccountVaultFromStore(h2.store).resources[h2.keyB]?.refreshToken, 'ref-b-2');
});

test('successful switch runs ownerBoundary.begin() before dispose() and emits auth_changed for B', async (t) => {
  const h = await createSwitchHarness(t);
  await h.switcher.switchAccount({ accountKey: h.keyB });

  // Verify ordering: ownerBoundary.beginStop runs before dispose so interrupted-turn traces
  // are preserved and never auto-resumed.
  assert.equal(h.trace[0], 'runBoundary:enter');
  assert.ok(h.trace.includes('ownerBoundary:beginStop'));
  assert.ok(h.trace.indexOf('ownerBoundary:beginStop') < h.trace.indexOf('beforeDispose'));
  assert.ok(h.trace.indexOf('beforeDispose') < h.trace.indexOf('dispose'));
  assert.ok(h.trace.indexOf('hook:activateRuntime:owner-b') > h.trace.indexOf('hook:disposeRuntime'));
  assert.equal(h.getCurrentAccount()?.ownerId, 'owner-b');
  assert.equal(parseAuthSessionRecord(h.store.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-b-2');
  assert.equal(readAuthAccountVaultFromStore(h.store).activeAccountKey, h.keyB);
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.ownerId, 'owner-b');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.phase, 'stable');
  assert.deepEqual(h.authChangedEvents.at(-1), { owner: 'owner-b', errorState: null });
});

test('Tier 2(a): owner commit to B fails -> session rolls back to A, A reopens, window gets A auth_changed', async (t) => {
  const h = await createSwitchHarness(t, {
    commitOwner: async (fn) => fn(async () => {
      throw new Error('simulated projection disk failure');
    }),
  });
  await assert.rejects(h.switcher.switchAccount({ accountKey: h.keyB }));

  // Session rolled back to A, A reopened, B's rotated token still preserved in vault
  assert.equal(parseAuthSessionRecord(h.store.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-a-1');
  const vault = readAuthAccountVaultFromStore(h.store);
  assert.equal(vault.activeAccountKey, h.keyA);
  assert.equal(vault.resources[h.keyB]?.refreshToken, 'ref-b-2');
  assert.equal(h.getCurrentAccount()?.ownerId, 'owner-a');
  assert.ok(h.trace.includes('hook:reopenPreviousRuntime:owner-a'));
  assert.deepEqual(h.authChangedEvents.at(-1), { owner: 'owner-a', errorState: null });
});

test('Tier 2(b): owner committed to B, opening B DB fails -> session A restored FIRST, owner rolled back to A SECOND, A reopened THIRD', async (t) => {
  const rollbackOrder = [];
  const h = await createSwitchHarness(t, {
    onActivateRuntime: async ({ ownerId }) => {
      if (ownerId === 'owner-b') {
        throw new OwnerDatabaseError('MIGRATE_FAILED', 'schema newer than this Host');
      }
    },
    reconcileOwner: async (input) => {
      // Session on disk MUST already be restored to A before owner is rolled back to A (§8.2 Tier 2b)!
      const sessionAtOwnerRollback = parseAuthSessionRecord(h.store.read(AUTH_SESSION_KEY));
      rollbackOrder.push({
        step: 'reconcileOwner',
        ownerId: input.ownerId,
        sessionRefreshToken: sessionAtOwnerRollback?.refreshToken,
        vaultActiveKey: readAuthAccountVaultFromStore(h.store).activeAccountKey,
        bRotatedToken: readAuthAccountVaultFromStore(h.store).resources[h.keyB]?.refreshToken,
      });
      return reconcileHostSkillProjectionOwner(input);
    },
  });

  await assert.rejects(
    h.switcher.switchAccount({ accountKey: h.keyB }),
    (err) => err?.code === 'HOST_DATABASE_UNAVAILABLE',
  );

  assert.equal(rollbackOrder.length, 1);
  assert.deepEqual(rollbackOrder[0], {
    step: 'reconcileOwner',
    ownerId: 'owner-a',
    sessionRefreshToken: 'ref-a-1',
    vaultActiveKey: h.keyA,
    bRotatedToken: 'ref-b-2',
  });
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.ownerId, 'owner-a');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.phase, 'stable');
  assert.equal(h.getCurrentAccount()?.ownerId, 'owner-a');
  assert.deepEqual(h.authChangedEvents.at(-1), { owner: 'owner-a', errorState: null });
});

test('Tier 2(b) mid-rollback crash (session A restored, owner still B) reconciles owner back to A on restart', async (t) => {
  const h = await createSwitchHarness(t, {
    onActivateRuntime: async ({ ownerId }) => {
      if (ownerId === 'owner-b') throw new Error('MIGRATE_FAILED');
    },
    reconcileOwner: async () => {
      // Simulate process crash right after session A was written back, before owner returned to A!
      throw new Error('simulated crash between session restore and owner rollback');
    },
  });

  await assert.rejects(h.switcher.switchAccount({ accountKey: h.keyB }));
  // On disk: session is A, projection boundary is STILL B!
  assert.equal(parseAuthSessionRecord(h.store.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-a-1');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.ownerId, 'owner-b');

  // Now simulate Host restart: resolveHostStartupOwner trusts session A and reconciles boundary back to A.
  const resolved = await resolveHostStartupOwner({
    userDataDir: h.dir,
    readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    setAccountRealm: () => {},
    resolveAccountUser: async () => ({ id: 'owner-a' }),
    scanDesktops: async () => [],
  });
  assert.equal(resolved.mode, 'session');
  assert.equal(resolved.ownerId, 'owner-a');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.ownerId, 'owner-a');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.phase, 'stable');
});

test('Tier 3: B fails and reopening A also fails -> session stays A, runtime enters error, auth_changed emitted', async (t) => {
  const h = await createSwitchHarness(t, {
    onActivateRuntime: async () => {
      throw new Error('MIGRATE_FAILED: B db newer');
    },
    onReopenPreviousRuntime: async () => {
      throw new OwnerDatabaseError('DB_SCHEMA_LOCKED', 'database is locked');
    },
  });

  await assert.rejects(h.switcher.switchAccount({ accountKey: h.keyB }));
  assert.equal(parseAuthSessionRecord(h.store.read(AUTH_SESSION_KEY))?.refreshToken, 'ref-a-1');
  assert.equal(readAuthAccountVaultFromStore(h.store).activeAccountKey, h.keyA);
  assert.equal(h.getErrorState(), 'HOST_DATABASE_LOCKED');
  assert.equal(h.hasActiveRuntime(), false);
  assert.deepEqual(h.authChangedEvents.at(-1), { owner: null, errorState: 'HOST_DATABASE_LOCKED' });
});

test('desktop-held gate (⑥): refuses switch and sync with 0 auth calls & 0 writes; list reports mutationAllowed=false', async (t) => {
  const h = await createSwitchHarness(t, { held: true });
  const beforeRecords = new Map(h.records);

  const listed = await h.switcher.listAccounts();
  assert.equal(listed.mutationAllowed, false);
  assert.equal(listed.accounts.length, 2);

  await assert.rejects(
    h.switcher.switchAccount({ accountKey: h.keyB }),
    (err) => err?.code === 'HOST_PROFILE_IN_USE_BY_DESKTOP',
  );
  await assert.rejects(
    h.switcher.syncAccounts(),
    (err) => err?.code === 'HOST_PROFILE_IN_USE_BY_DESKTOP',
  );

  assert.deepEqual(h.authCalls, [], 'no auth-server call may leave while profile is held');
  assert.deepEqual([...h.records.entries()], [...beforeRecords.entries()], 'no store write while held');
});

test('running turns without interruptConfirmed are refused with fixed code; with interruptConfirmed switch proceeds', async (t) => {
  const h = await createSwitchHarness(t, { hasRunningTurns: true });
  await assert.rejects(
    h.switcher.switchAccount({ accountKey: h.keyB }),
    (err) => err?.code === RUNNING_TURNS_CONFIRMATION_REQUIRED,
  );
  assert.deepEqual(h.authCalls, [], 'no refresh before user confirms interruption');
  assert.deepEqual(h.trace, []);

  await h.switcher.switchAccount({ accountKey: h.keyB, interruptConfirmed: true });
  assert.equal(h.getCurrentAccount()?.ownerId, 'owner-b');
});

test('syncAccounts executes Passport network calls outside vault lock and CAS-writes inside lock (§8.4)', async (t) => {
  const h = await createSwitchHarness(t);
  const snapshot = await h.switcher.syncAccounts();
  assert.equal(snapshot.accounts.length, 2);
  assert.ok(h.authCalls.length >= 4);
  for (const call of h.authCalls) {
    assert.equal(call.lockDepth, 0, `${call.op} must run outside the cross-process vault lock`);
  }
  const vault = readAuthAccountVaultFromStore(h.store);
  assert.equal(vault.passports['["global","passport-owner-a"]']?.accountRefreshToken, 'pass-ref-a-1-rot');
  assert.equal(vault.resources[h.keyA]?.metadata.displayName, 'Owner A Synced');
});

test('error-state login adoption activates A directly without runBoundary; error-state logout writes tombstone (§3.5, §9.7)', async (t) => {
  // Start in error state (no active runtime, initialOwner = null)
  const h = await createSwitchHarness(t, { initialOwner: null, seedBoundary: false });
  await h.switcher.adoptCompletedLogin({
    outcome: {
      status: 'ok',
      accessToken: 'acc-a-fresh',
      refreshToken: 'ref-a-fresh',
      membership: makeMembership('owner-a'),
    },
    realm: 'global',
    accountRefreshToken: 'pass-ref-a-fresh',
    memberships: [makeMembership('owner-a')],
  });

  assert.equal(h.trace.includes('runBoundary:enter'), false, 'signed-out/error adoption skips runBoundary');
  assert.equal(h.getCurrentAccount()?.ownerId, 'owner-a');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.ownerId, 'owner-a');
  assert.deepEqual(h.authChangedEvents.at(-1), { owner: 'owner-a', errorState: null });

  // Now simulate logout from startup error state where accountUser/ownerId is null (§9.7):
  // logoutHostSession must resolve ownerId from vault/session, write logout tombstone, and remove session.
  const logoutResult = await logoutHostSession({
    store: h.store,
    refresh: async () => { throw new Error('offline'); },
    logout: async () => {},
  });
  assert.equal(logoutResult.signedOut, true);
  assert.equal(h.store.read(AUTH_SESSION_KEY), null);
  const tombstones = JSON.parse(h.store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY) ?? '{}');
  assert.ok(tombstones.accountKeys.includes(h.keyA), 'error-state logout must tombstone the session account');
  const vaultAfterLogout = readAuthAccountVaultFromStore(h.store);
  assert.equal(vaultAfterLogout.resources[h.keyA], undefined);
  assert.equal(vaultAfterLogout.activeAccountKey, null);
});

test('publishAuthChanged runs strictly after runBoundary exits on success, Tier 2 rollback, and Tier 3 error (P1 #1)', async (t) => {
  // Success path
  const hOk = await createSwitchHarness(t);
  await hOk.switcher.switchAccount({ accountKey: hOk.keyB });
  assert.ok(
    hOk.trace.indexOf('runBoundary:exit') < hOk.trace.lastIndexOf('hook:publishAuthChanged'),
    `success publishAuthChanged must follow runBoundary:exit: ${JSON.stringify(hOk.trace)}`,
  );

  // Tier 2 rollback path
  const hRb = await createSwitchHarness(t, {
    onActivateRuntime: async () => { throw new Error('open B failed'); },
  });
  await assert.rejects(hRb.switcher.switchAccount({ accountKey: hRb.keyB }));
  assert.ok(
    hRb.trace.indexOf('runBoundary:exit') < hRb.trace.lastIndexOf('hook:publishAuthChanged'),
    `rollback publishAuthChanged must follow runBoundary:exit: ${JSON.stringify(hRb.trace)}`,
  );

  // Tier 3 error path
  const hErr = await createSwitchHarness(t, {
    onActivateRuntime: async () => { throw new Error('open B failed'); },
    onReopenPreviousRuntime: async () => { throw new Error('reopen A failed'); },
  });
  await assert.rejects(hErr.switcher.switchAccount({ accountKey: hErr.keyB }));
  assert.ok(
    hErr.trace.indexOf('runBoundary:exit') < hErr.trace.lastIndexOf('hook:publishAuthChanged'),
    `error publishAuthChanged must follow runBoundary:exit: ${JSON.stringify(hErr.trace)}`,
  );
});

test('no-active-runtime adoption resumes owner requests before publishAuthChanged and clears activeAccountKey on rollback (P1 #2, P2 #10)', async (t) => {
  // Post-invalidation / signed-out happy path
  const h = await createSwitchHarness(t, { initialOwner: null, seedBoundary: false });
  await h.switcher.adoptCompletedLogin({
    outcome: {
      status: 'ok',
      accessToken: 'acc-a-fresh',
      refreshToken: 'ref-a-fresh',
      membership: makeMembership('owner-a'),
    },
    realm: 'global',
    accountRefreshToken: 'pass-ref-a-fresh',
    memberships: [makeMembership('owner-a')],
  });
  const resumeIdx = h.trace.indexOf('hook:resumeOwnerRequests');
  const publishIdx = h.trace.lastIndexOf('hook:publishAuthChanged');
  assert.ok(resumeIdx >= 0 && publishIdx > resumeIdx, `resumeOwnerRequests must precede publishAuthChanged: ${JSON.stringify(h.trace)}`);

  // Rollback when no previous session existed must clear vault.activeAccountKey too
  const hFail = await createSwitchHarness(t, {
    initialOwner: null,
    seedBoundary: false,
    onActivateRuntime: async () => { throw new Error('open failed'); },
  });
  await assert.rejects(
    hFail.switcher.adoptCompletedLogin({
      outcome: {
        status: 'ok',
        accessToken: 'acc-a-fail',
        refreshToken: 'ref-a-fail',
        membership: makeMembership('owner-a'),
      },
      realm: 'global',
      accountRefreshToken: 'pass-ref-a-fail',
      memberships: [makeMembership('owner-a')],
    }),
  );
  assert.equal(hFail.store.read(AUTH_SESSION_KEY), null);
  assert.equal(readAuthAccountVaultFromStore(hFail.store).activeAccountKey, null);
});

test('startup error-state adoption revokes previous boundary owner Skill projection roots (P1 #3)', async (t) => {
  const seenPrevOwners = [];
  const h = await createSwitchHarness(t, {
    initialOwner: null,
    seedBoundary: false,
    readProjectionBoundaryState: () => ({ phase: 'stable', ownerId: 'owner-b' }),
    commitOwner: async (task) => withHostOwnerCommit(async (realCommit) => task(async (params) => {
      seenPrevOwners.push(params.previousOwnerId);
      return realCommit(params);
    })),
  });
  await h.switcher.adoptCompletedLogin({
    outcome: {
      status: 'ok',
      accessToken: 'acc-a-recover',
      refreshToken: 'ref-a-recover',
      membership: makeMembership('owner-a'),
    },
    realm: 'global',
    accountRefreshToken: 'pass-ref-a-recover',
    memberships: [makeMembership('owner-a')],
  });
  assert.deepEqual(seenPrevOwners, ['owner-b']);
});

test('waitForIdle waits for in-flight switchAccount mutation before settling (P1 #4)', async (t) => {
  let releaseRefresh;
  let refreshStartedResolve;
  const refreshStarted = new Promise((r) => { refreshStartedResolve = r; });
  const h = await createSwitchHarness(t, {
    onRefresh: async () => {
      refreshStartedResolve();
      await new Promise((r) => { releaseRefresh = r; });
      return { accessToken: 'acc-b-2', refreshToken: 'ref-b-2', membership: makeMembership('owner-b') };
    },
  });
  const switchPromise = h.switcher.switchAccount({ accountKey: h.keyB });
  await refreshStarted;
  let idleResolved = false;
  const idlePromise = h.switcher.waitForIdle().then(() => { idleResolved = true; });
  await Promise.resolve();
  assert.equal(idleResolved, false, 'waitForIdle must wait while switchAccount is active');
  releaseRefresh();
  await switchPromise;
  await idlePromise;
  assert.equal(idleResolved, true);
});

test('logoutHostSession refreshes authoritative owner when session token is absent from vault instead of tombstoning unrelated activeAccountKey (P2 #9)', async (t) => {
  const h = await createSwitchHarness(t, { initialOwner: 'owner-a' });
  // Vault says activeAccountKey = B, while stored v1 session holds a rotated token belonging to A.
  const vault = readAuthAccountVaultFromStore(h.store);
  vault.activeAccountKey = h.keyB;
  writeAuthAccountVaultToStore(h.store, vault);
  h.store.write(AUTH_SESSION_KEY, serializeHostSession('global', 'ref-a-rotated-outside-vault', 'host-device-1'));

  const revoked = [];
  const res = await logoutHostSession({
    store: h.store,
    refresh: async (token) => {
      assert.equal(token, 'ref-a-rotated-outside-vault');
      return { accessToken: 'acc-a-logout', refreshToken: 'ref-a-logout', membership: makeMembership('owner-a') };
    },
    logout: async (tok) => { revoked.push(tok); },
  });
  assert.equal(res.signedOut, true);
  assert.deepEqual(revoked, ['acc-a-logout']);
  const tombstones = JSON.parse(h.store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY) ?? '{}');
  assert.ok(tombstones.accountKeys.includes(h.keyA), 'authoritative session owner A must be tombstoned');
  assert.equal(tombstones.accountKeys.includes(h.keyB), false, 'unrelated vault.activeAccountKey B must NOT be tombstoned');
  const vaultAfter = readAuthAccountVaultFromStore(h.store);
  assert.ok(vaultAfter.resources[h.keyB], 'unrelated account B must stay in vault');
  assert.equal(vaultAfter.resources[h.keyA], undefined);
});

test('logoutHostSession offline without session-owner evidence preserves unrelated single saved account in same realm', async (t) => {
  const h = await createSwitchHarness(t, { initialOwner: 'owner-a' });
  // Simulate legacy login-cli state: vault contains only saved account A in global realm,
  // while AUTH_SESSION_KEY belongs to account B (not in vault) and refresh is offline.
  const vault = readAuthAccountVaultFromStore(h.store);
  delete vault.resources[h.keyB];
  delete vault.passports[passportVaultKey('global', 'passport-owner-b')];
  vault.activeAccountKey = h.keyA;
  writeAuthAccountVaultToStore(h.store, vault);
  h.store.write(AUTH_SESSION_KEY, serializeHostSession('global', 'ref-b-legacy-cli', 'host-device-1'));

  const res = await logoutHostSession({
    store: h.store,
    refresh: async () => { throw new Error('offline'); },
    logout: async () => { throw new Error('unused'); },
  });
  assert.equal(res.signedOut, true);
  assert.equal(res.serverRevoked, false);
  assert.equal(h.store.read(AUTH_SESSION_KEY), null, 'active session record must still be cleared');
  const vaultAfter = readAuthAccountVaultFromStore(h.store);
  assert.equal(
    vaultAfter.resources[h.keyA]?.refreshToken,
    'ref-a-1',
    'unrelated saved account A must NOT be deleted when offline logout lacks session-owner evidence',
  );
  const tombstones = JSON.parse(h.store.read(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY) ?? '{"accountKeys":[]}');
  assert.equal(
    tombstones.accountKeys.includes(h.keyA),
    false,
    'unrelated saved account A must NOT be tombstoned when offline logout lacks session-owner evidence',
  );
});

test('sanitizes non-fixed AuthApiError.code containing raw text or whitespace (P2 #7)', async (t) => {
  const h = await createSwitchHarness(t, {
    onRefresh: async () => {
      throw new AuthApiError('raw upstream token=SECRET_123 failed', 502, 'sensitive upstream body');
    },
  });
  await assert.rejects(
    h.switcher.switchAccount({ accountKey: h.keyB }),
    (error) => {
      assert.equal(error.code, 'AUTH_SERVICE_UNAVAILABLE');
      assert.equal(error.message.includes('SECRET_123'), false);
      return true;
    },
  );
});

test('syncAccounts persists rotated accountRefreshToken immediately even when getAccountMemberships fails', async (t) => {
  const h = await createSwitchHarness(t, {
    onGetMemberships: async () => {
      throw new AuthApiError('AUTH_SERVICE_UNAVAILABLE', 503, 'memberships timeout');
    },
  });
  await h.switcher.syncAccounts();
  const vaultAfter = readAuthAccountVaultFromStore(h.store);
  assert.equal(
    vaultAfter.passports[passportVaultKey('global', 'passport-owner-a')].accountRefreshToken,
    'pass-ref-a-1-rot',
    'rotated passport A refresh token must survive membership-fetch failure',
  );
  assert.equal(
    vaultAfter.passports[passportVaultKey('global', 'passport-owner-b')].accountRefreshToken,
    'pass-ref-b-1-rot',
    'rotated passport B refresh token must survive membership-fetch failure',
  );
});

test('concurrent syncAccounts and passport-fallback switchAccount share single-flight passport refresh', async (t) => {
  let releasePassportRefresh;
  let refreshPassportBStartedResolve;
  const refreshPassportBStarted = new Promise((r) => { refreshPassportBStartedResolve = r; });
  let refreshAccountBCalls = 0;

  const h = await createSwitchHarness(t, {
    onRefreshAccount: async (token) => {
      if (token === 'pass-ref-b-1') {
        refreshAccountBCalls += 1;
        refreshPassportBStartedResolve();
        await new Promise((r) => { releasePassportRefresh = r; });
        return { accountToken: 'acct-tok-b-shared', accountRefreshToken: 'pass-ref-b-2' };
      }
      return { accountToken: `acct-tok-${token}`, accountRefreshToken: `${token}-rot` };
    },
  });

  // Remove B's resource session so switchAccount falls back to passport B refresh + exchange.
  const vault = readAuthAccountVaultFromStore(h.store);
  delete vault.resources[h.keyB];
  writeAuthAccountVaultToStore(h.store, vault);

  const syncPromise = h.switcher.syncAccounts();
  await refreshPassportBStarted;
  // Trigger switchAccount to B while syncAccounts is mid-flight refreshing passport B.
  const switchPromise = h.switcher.switchAccount({ accountKey: h.keyB });
  await Promise.resolve();
  releasePassportRefresh();

  const [syncSnapshot, switchResult] = await Promise.all([syncPromise, switchPromise]);
  assert.equal(switchResult.switched, true);
  assert.equal(refreshAccountBCalls, 1, 'concurrent sync and switch must share one single-flight refreshAccount call');
  assert.ok(syncSnapshot.accounts.some((a) => a.accountKey === h.keyB));
  const vaultAfter = readAuthAccountVaultFromStore(h.store);
  assert.equal(vaultAfter.passports[passportVaultKey('global', 'passport-owner-b')].accountRefreshToken, 'pass-ref-b-2');
});

test('error-state recovery login preserves A session, vault activeAccountKey, and projection owner when B runtime fails', async (t) => {
  const h = await createSwitchHarness(t, {
    initialOwner: null,
    seedBoundary: false,
    onActivateRuntime: async () => {
      throw new OwnerDatabaseError('DB_SCHEMA_LOCKED', 'locked');
    },
  });
  // Seed error state: activeOwner is null (no active runtime), yet disk still holds account A's
  // valid session, vault activeAccountKey = A, and projection boundary stable(owner-a).
  await reconcileHostSkillProjectionOwner({ userDataDir: h.dir, ownerId: 'owner-a' });
  const vaultBefore = readAuthAccountVaultFromStore(h.store);
  vaultBefore.activeAccountKey = h.keyA;
  writeAuthAccountVaultToStore(h.store, vaultBefore);
  const previousSessionRaw = serializeHostSession('global', 'ref-a-1', 'host-device-1');
  h.store.write(AUTH_SESSION_KEY, previousSessionRaw);

  await assert.rejects(
    h.switcher.adoptCompletedLogin({
      outcome: {
        status: 'ok',
        accessToken: 'acc-b-new',
        refreshToken: 'ref-b-new',
        membership: makeMembership('owner-b'),
      },
      realm: 'global',
    }),
    (error) => error.code === 'HOST_DATABASE_LOCKED',
  );

  assert.equal(h.store.read(AUTH_SESSION_KEY), previousSessionRaw, 'account A session must NOT be deleted on failed recovery login');
  const vaultAfter = readAuthAccountVaultFromStore(h.store);
  assert.equal(vaultAfter.activeAccountKey, h.keyA, 'vault activeAccountKey must roll back to account A');
  assert.equal(vaultAfter.resources[h.keyB]?.refreshToken, 'ref-b-new', 'account B fresh credentials remain saved in vault');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.ownerId, 'owner-a', 'projection owner must roll back to account A');
  assert.equal(readGhostSkillProjectionBoundaryState(h.dir)?.phase, 'stable');
});

test('async isProfileHeld blocks sync, switch, and adoptCompletedLogin before auth calls or credential writes', async (t) => {
  const h = await createSwitchHarness(t, { initialOwner: null, seedBoundary: false });
  // Simulate a refused-start / no-runtime Host whose async live coexistence scan detects desktop.
  const switcherWithAsyncHold = createHostAccountSwitcher({
    userDataDir: h.dir,
    packageRegion: 'global',
    getDeviceId: () => 'host-device-1',
    openStore: async () => h.store,
    withVaultLock: async (task) => task(),
    createAuthClient: () => {
      throw new Error('auth client must not be called while profile is held');
    },
    isProfileHeld: async () => true,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => false,
    hasRunningTurns: () => false,
    getCurrentAccount: () => null,
    readProjectionBoundaryState: () => null,
    runBoundary: async () => ({ result: undefined, errors: [] }),
    beforeDispose: async () => undefined,
    disposeRuntime: async () => undefined,
    activateRuntime: async () => { throw new Error('activateRuntime must not run'); },
    reopenPreviousRuntime: async () => undefined,
    commitVolatileCloud: () => undefined,
    enterErrorState: () => undefined,
    clearUnavailable: () => undefined,
    clearEvents: () => undefined,
    publishAuthChanged: () => undefined,
  });

  const snap = await switcherWithAsyncHold.listAccounts();
  assert.equal(snap.mutationAllowed, false);
  await assert.rejects(switcherWithAsyncHold.syncAccounts(), (e) => e.code === 'HOST_PROFILE_IN_USE_BY_DESKTOP');
  await assert.rejects(
    switcherWithAsyncHold.switchAccount({ accountKey: h.keyB }),
    (e) => e.code === 'HOST_PROFILE_IN_USE_BY_DESKTOP',
  );
  await assert.rejects(
    switcherWithAsyncHold.adoptCompletedLogin({
      outcome: {
        status: 'ok',
        accessToken: 'acc-b',
        refreshToken: 'ref-b',
        membership: makeMembership('owner-b'),
      },
      realm: 'global',
    }),
    (e) => e.code === 'HOST_PROFILE_IN_USE_BY_DESKTOP',
  );
});

test('switchAccount re-checks running turns after async preflight before entering runBoundary (refuses unconfirmed, marks interrupted on confirmed rollback)', async (t) => {
  const h = await createSwitchHarness(t);
  let runningTurns = false;
  let boundaryCalls = 0;

  const switcher = createHostAccountSwitcher({
    userDataDir: h.dir,
    packageRegion: 'global',
    getDeviceId: () => 'host-device-1',
    openStore: async () => h.store,
    withVaultLock: async (task) => task(),
    createAuthClient: () => ({
      async refresh(token) {
        // Simulate another window/schedule starting a turn while preflight refreshes B's token.
        runningTurns = true;
        return {
          accessToken: 'acc-b-fresh',
          refreshToken: `${token}-next`,
          membership: makeMembership('owner-b'),
        };
      },
      async refreshAccount() { throw new Error('unused'); },
      async getAccountMemberships() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
    }),
    isProfileHeld: async () => false,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => true,
    hasRunningTurns: () => runningTurns,
    getCurrentAccount: () => ({ ownerId: 'owner-a', realm: 'global' }),
    readProjectionBoundaryState: () => ({ phase: 'stable', ownerId: 'owner-a' }),
    runBoundary: async ({ beforeDispose, dispose, afterDispose }) => {
      boundaryCalls += 1;
      await beforeDispose();
      await dispose();
      return { result: await afterDispose(), errors: [] };
    },
    beforeDispose: async () => undefined,
    disposeRuntime: async () => undefined,
    activateRuntime: async () => {
      throw new Error('simulated target open failure');
    },
    reopenPreviousRuntime: async () => undefined,
    commitVolatileCloud: () => undefined,
    enterErrorState: () => undefined,
    clearUnavailable: () => undefined,
    clearEvents: () => undefined,
    publishAuthChanged: () => undefined,
  });

  // 1. Without interruptConfirmed: starts idle, turns begin during preflight -> refuses BEFORE runBoundary.
  runningTurns = false;
  await assert.rejects(
    switcher.switchAccount({ accountKey: h.keyB }),
    (e) => e.code === 'RUNNING_TURNS_CONFIRMATION_REQUIRED' && e.statusCode === 409,
  );
  assert.equal(boundaryCalls, 0, 'unconfirmed switch must not enter runBoundary when turns start during preflight');

  // 2. With interruptConfirmed: starts idle, turns begin during preflight -> proceeds and marks rollback as interrupted.
  runningTurns = false;
  await assert.rejects(
    switcher.switchAccount({ accountKey: h.keyB, interruptConfirmed: true }),
    (e) => e.code === 'ACCOUNT_SWITCH_FAILED_INTERRUPTED' && e.interruptedRunningTasks === true,
  );
  assert.equal(boundaryCalls, 1);
});

test('switchAccount preserves shared Resource session on foreign-device DEVICE_MISMATCH without deleting vault entry', async (t) => {
  const h = await createSwitchHarness(t, {
    onRefresh: async () => {
      throw new AuthApiError('DEVICE_MISMATCH', 401, 'issued for desktop device');
    },
  });

  await assert.rejects(
    h.switcher.switchAccount({ accountKey: h.keyB }),
    (e) => e.code === 'ACCOUNT_REAUTH_REQUIRED' && e.statusCode === 401,
  );

  const vaultAfter = readAuthAccountVaultFromStore(h.store);
  assert.equal(
    vaultAfter.resources[h.keyB]?.refreshToken,
    'ref-b-1',
    'foreign-device DEVICE_MISMATCH must keep Desktop-owned Resource session intact in vault',
  );
  assert.equal(vaultAfter.activeAccountKey, h.keyA);
  assert.equal(
    h.authCalls.some((c) => c.op === 'refreshAccount' || c.op === 'exchangeAccountMembership'),
    false,
    'foreign-device must refuse cleanly instead of deleting resource and falling back to passport exchange',
  );
});

test('switchAccount and adoptCompletedLogin treat outcome.kind === success as committed even if outgoing teardown recorded errors', async (t) => {
  const h = await createSwitchHarness(t);
  let authChangedCount = 0;
  let activatedOwner = null;

  const switcher = createHostAccountSwitcher({
    userDataDir: h.dir,
    packageRegion: 'global',
    getDeviceId: () => 'host-device-1',
    openStore: async () => h.store,
    withVaultLock: async (task) => task(),
    createAuthClient: () => ({
      async refresh(token) {
        return {
          accessToken: 'acc-b-fresh',
          refreshToken: `${token}-next`,
          membership: makeMembership('owner-b'),
        };
      },
      async refreshAccount() { throw new Error('unused'); },
      async getAccountMemberships() { throw new Error('unused'); },
      async exchangeAccountMembership() { throw new Error('unused'); },
    }),
    isProfileHeld: async () => false,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => true,
    hasRunningTurns: () => false,
    getCurrentAccount: () => ({ ownerId: 'owner-a', realm: 'global' }),
    readProjectionBoundaryState: () => ({ phase: 'stable', ownerId: 'owner-a' }),
    runBoundary: async ({ afterDispose }) => {
      // Simulate runOwnerBoundary collecting a non-fatal beforeDispose/dispose error while still running afterDispose.
      const result = await afterDispose();
      return { result, errors: [new Error('outgoing cleanup timeout')] };
    },
    beforeDispose: async () => undefined,
    disposeRuntime: async () => undefined,
    activateRuntime: async ({ ownerId }) => { activatedOwner = ownerId; },
    reopenPreviousRuntime: async () => undefined,
    commitVolatileCloud: () => undefined,
    enterErrorState: () => undefined,
    clearUnavailable: () => undefined,
    clearEvents: () => undefined,
    publishAuthChanged: () => { authChangedCount += 1; },
  });

  const res = await switcher.switchAccount({ accountKey: h.keyB });
  assert.deepEqual(res, { switched: true });
  assert.equal(activatedOwner, 'owner-b');
  assert.equal(authChangedCount, 1);
});

test('activateRuntime and reopenPreviousRuntime run after app-session boundary releases (modelAccess, IM, Orca, queued input resume)', async (t) => {
  // 1. Success path: activateRuntime sees !isAppSessionBoundaryPending(), and runs before resumeOwnerRequests & publishAuthChanged.
  let activateBoundaryPending = true;
  const hOk = await createSwitchHarness(t, {
    onActivateRuntime: async () => {
      activateBoundaryPending = isAppSessionBoundaryPending();
    },
  });
  await hOk.switcher.switchAccount({ accountKey: hOk.keyB });
  assert.equal(activateBoundaryPending, false, 'activateRuntime must run after beginAppSessionBoundary() releases');
  const exitIdx = hOk.trace.indexOf('runBoundary:exit');
  const activateIdx = hOk.trace.indexOf('hook:activateRuntime:owner-b');
  const resumeIdx = hOk.trace.indexOf('hook:resumeOwnerRequests');
  const publishIdx = hOk.trace.lastIndexOf('hook:publishAuthChanged');
  assert.ok(
    exitIdx >= 0 && activateIdx > exitIdx && resumeIdx > activateIdx && publishIdx > resumeIdx,
    `expected runBoundary:exit < activateRuntime < resumeOwnerRequests < publishAuthChanged: ${JSON.stringify(hOk.trace)}`,
  );

  // 2. Tier 2(a) commit-failed rollback: reopenPreviousRuntime sees !isAppSessionBoundaryPending().
  let reopen2aBoundaryPending = true;
  const h2a = await createSwitchHarness(t, {
    commitOwner: async () => { throw new Error('commit failed'); },
    onReopenPreviousRuntime: async () => {
      reopen2aBoundaryPending = isAppSessionBoundaryPending();
    },
  });
  await assert.rejects(h2a.switcher.switchAccount({ accountKey: h2a.keyB }));
  assert.equal(reopen2aBoundaryPending, false, 'Tier 2(a) reopenPreviousRuntime must run after app-session boundary releases');

  // 3. Tier 2(b) open-failed rollback: reopenPreviousRuntime sees !isAppSessionBoundaryPending().
  let reopen2bBoundaryPending = true;
  const h2b = await createSwitchHarness(t, {
    onActivateRuntime: async () => { throw new OwnerDatabaseError('DB_SCHEMA_LOCKED', 'locked'); },
    onReopenPreviousRuntime: async () => {
      reopen2bBoundaryPending = isAppSessionBoundaryPending();
    },
  });
  await assert.rejects(h2b.switcher.switchAccount({ accountKey: h2b.keyB }));
  assert.equal(reopen2bBoundaryPending, false, 'Tier 2(b) reopenPreviousRuntime must run after rollback app-session boundary releases');
});
