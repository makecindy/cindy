import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseAuthSessionRecord } from '@cindy/auth-client';
import {
  emptyAuthAccountVault,
  writeAuthAccountVaultToStore,
  writePassportSessionToVaultCore,
} from '../../../desktop/src/main/authAccountVaultCore.ts';
import { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.ts';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { reconcileHostSkillProjectionOwner } from '../agent/skill-projection-owner.ts';
import { readHostProcessStatus } from '../control.mjs';
import { macCodec } from '../credentials/desktop-key.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { launchRealHost, postJson, waitForAuthState, type SpawnedRealHost } from '../test-support/real-host-login-process.ts';
import { serializeHostSession } from './device-identity.mjs';

function listBackups(safeStorageDir: string, key: string): string[] {
  if (!fs.existsSync(safeStorageDir)) return [];
  const prefix = `${key}.enc.unreadable-`;
  return fs.readdirSync(safeStorageDir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort();
}

test('real Host process recovers from unreadable old login, persists across restart, isolates old account data, and clears backups on logout', {
  timeout: 480_000,
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-unreadable-'));
  const appDataDir = path.join(root, 'appData');
  const profileDir = path.join(appDataDir, 'CindyHost', 'global');
  const safeStorageDir = path.join(profileDir, 'safe-storage');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  configureUserDataDir(profileDir);
  configureAppDataDir(appDataDir);

  const oldKey = Buffer.alloc(16, 0x1a);
  const newKey = Buffer.alloc(16, 0x2b);
  const oldOwnerId = 'owner-old-a';
  const recoveredOwnerId = 'owner-real-b';
  const deviceId = `unreadable-dev-${randomUUID()}`;

  const oldMembership = {
    id: oldOwnerId,
    passportId: `passport-${oldOwnerId}`,
    kind: 'personal' as const,
    role: 'owner' as const,
    displayName: 'Old Owner A',
    email: 'owner-old-a@example.invalid',
    avatarUrl: null,
    orgId: null,
    orgName: null,
    orgLogoUrl: null,
    realm: 'global' as const,
  };
  const oldStore = await createCredentialStore({ userDataDir: profileDir, codec: macCodec(oldKey) });
  const oldVault = emptyAuthAccountVault();
  writeResourceSessionToVault(
    oldVault,
    { accessToken: 'acc-old-a', refreshToken: 'ref-old-a', membership: oldMembership },
    'global',
    oldMembership.passportId,
    { markActive: true, lastUsedAt: 100 },
  );
  writePassportSessionToVaultCore(oldVault, {
    realm: 'global',
    passportId: oldMembership.passportId,
    accountRefreshToken: 'pass-old-a',
    memberships: [oldMembership],
  });
  writeAuthAccountVaultToStore(oldStore, oldVault);
  oldStore.write(AUTH_SESSION_KEY, serializeHostSession('global', 'ref-old-a', deviceId));
  await reconcileHostSkillProjectionOwner({ userDataDir: profileDir, ownerId: oldOwnerId });

  const oldOwnerDir = ownerScopedPath(profileDir, oldOwnerId);
  const secondOldOwnerDir = ownerScopedPath(profileDir, 'owner-old-2');
  fs.mkdirSync(oldOwnerDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(secondOldOwnerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(oldOwnerDir, 'owner-a-only.txt'), 'owner-a-isolated-data', 'utf8');

  const originalSessionRaw = fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8');
  const originalVaultRaw = fs.readFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8');

  let firstHost: SpawnedRealHost | undefined;
  let restartedHost: SpawnedRealHost | undefined;
  t.after(async () => {
    await restartedHost?.stop();
    await firstHost?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  firstHost = await launchRealHost(profileDir, newKey.toString('hex'), recoveredOwnerId, deviceId);
  const unavailableState = await waitForAuthState(
    firstHost,
    body => Boolean(body.hostUnavailable),
    'HOST_SIGN_IN_UNREADABLE on startup',
  );
  assert.equal(unavailableState.authenticated, false);
  assert.equal(unavailableState.canEnterApp, false);
  assert.deepEqual(unavailableState.hostUnavailable, {
    reason: 'HOST_SIGN_IN_UNREADABLE',
    hasMultipleAccounts: true,
  });
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`), 'utf8'), originalSessionRaw);
  assert.equal(fs.readFileSync(path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`), 'utf8'), originalVaultRaw);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);

  const loginState = await postJson(firstHost, '/api/auth/accounts/add/state', {});
  assert.equal(loginState.status, 200, JSON.stringify(loginState.body));
  assert.equal(loginState.body.success, true, JSON.stringify(loginState.body));

  const reqCode = await postJson(firstHost, '/api/auth/accounts/add/action', {
    action: { type: 'request-code', kind: 'email', identifier: `${recoveredOwnerId}@example.test` },
  });
  assert.equal(reqCode.status, 200, JSON.stringify(reqCode.body));
  assert.equal(reqCode.body.success, true, JSON.stringify(reqCode.body));

  const verified = await postJson(firstHost, '/api/auth/accounts/add/action', {
    action: { type: 'verify-code', kind: 'email', identifier: `${recoveredOwnerId}@example.test`, code: '123456' },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.success, true, JSON.stringify(verified.body));

  const recoveredState = await waitForAuthState(
    firstHost,
    body => body.authenticated === true && body.owner === recoveredOwnerId,
    'authenticated recovered owner',
  );
  assert.equal(recoveredState.canEnterApp, true);
  assert.equal('hostUnavailable' in recoveredState, false);

  const sessionBackups = listBackups(safeStorageDir, AUTH_SESSION_KEY);
  const vaultBackups = listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY);
  assert.equal(sessionBackups.length, 1);
  assert.equal(vaultBackups.length, 1);
  assert.equal(
    parseAuthSessionRecord(macCodec(oldKey).decrypt(fs.readFileSync(path.join(safeStorageDir, sessionBackups[0]), 'utf8')))?.refreshToken,
    'ref-old-a',
  );
  assert.equal(fs.readFileSync(path.join(oldOwnerDir, 'owner-a-only.txt'), 'utf8'), 'owner-a-isolated-data');
  assert.equal(fs.existsSync(path.join(ownerScopedPath(profileDir, recoveredOwnerId), 'owner-a-only.txt')), false);

  const firstHostStdio = firstHost.getLogs();
  await firstHost.stop();
  firstHost = undefined;

  const logDir = path.join(profileDir, 'logs');
  const persistedLogs = fs.existsSync(logDir)
    ? fs.readdirSync(logDir)
      .filter(name => name.endsWith('.log'))
      .map(name => fs.readFileSync(path.join(logDir, name), 'utf8'))
      .join('\n')
    : '';
  const allFirstHostLogs = `${firstHostStdio}\n${persistedLogs}`;
  assert.equal(persistedLogs.includes('host unreadable login recovery'), true, persistedLogs);
  assert.equal(persistedLogs.includes('startup-decrypt'), true, persistedLogs);
  assert.equal(persistedLogs.includes('backup-old-record'), true, persistedLogs);
  assert.equal(allFirstHostLogs.includes(safeStorageDir), false, allFirstHostLogs);
  assert.equal(allFirstHostLogs.includes('owner-old-a@example.invalid'), false, allFirstHostLogs);
  assert.equal(allFirstHostLogs.includes('ref-old-a'), false, allFirstHostLogs);
  assert.equal(allFirstHostLogs.includes(originalSessionRaw), false, allFirstHostLogs);

  restartedHost = await launchRealHost(profileDir, newKey.toString('hex'), recoveredOwnerId, deviceId);
  const afterRestart = await waitForAuthState(
    restartedHost,
    body => body.authenticated === true && body.owner === recoveredOwnerId,
    'authenticated after Host restart',
  );
  assert.equal(afterRestart.canEnterApp, true);
  assert.equal('hostUnavailable' in afterRestart, false);

  const procStatus = await readHostProcessStatus(profileDir);
  assert.equal(procStatus.running, true);
  assert.ok('runtime' in procStatus);
  assert.equal(procStatus.runtime?.state, 'ready');
  assert.equal(procStatus.runtime?.owner, recoveredOwnerId);

  const logoutRes = await postJson(restartedHost, '/api/auth/logout', {});
  assert.equal(logoutRes.status, 200, JSON.stringify(logoutRes.body));
  assert.deepEqual(listBackups(safeStorageDir, AUTH_SESSION_KEY), []);
  assert.deepEqual(listBackups(safeStorageDir, AUTH_ACCOUNT_VAULT_KEY), []);
});
