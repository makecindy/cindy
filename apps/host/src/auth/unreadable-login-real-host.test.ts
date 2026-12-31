import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { macCodec } from '../credentials/desktop-key.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { serializeHostSession } from './device-identity.mjs';

const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const recoveryLoader = path.resolve(hostDir, 'src/test-support/real-host-unreadable-login-loader.ts');

interface SpawnedRealHost {
  child: ChildProcess;
  exited: Promise<unknown[]>;
  baseUrl: string;
  instanceId: string;
  token: string;
  stop: () => Promise<void>;
  getLogs: () => string;
}

function listBackups(safeStorageDir: string, key: string): string[] {
  if (!fs.existsSync(safeStorageDir)) return [];
  const prefix = `${key}.enc.unreadable-`;
  return fs.readdirSync(safeStorageDir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort();
}

async function launchRealHost(
  profileDir: string,
  desktopKeyHex: string,
  cloudOwnerId: string,
  deviceId: string,
): Promise<SpawnedRealHost> {
  const homeDir = path.join(profileDir, 'home');
  const appDataDir = path.dirname(path.dirname(profileDir));
  const importSource = path.join(appDataDir, 'legacy-import');
  const endpointsDir = path.join(profileDir, 'endpoints');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(importSource, { recursive: true, mode: 0o700 });
  fs.mkdirSync(endpointsDir, { recursive: true, mode: 0o700 });
  for (const region of ['global', 'cn']) {
    fs.writeFileSync(
      path.join(endpointsDir, `endpoint.${region}.json`),
      JSON.stringify({
        authApiBaseUrl: 'https://fixture.invalid',
        modelAccessApiBaseUrl: 'https://fixture.invalid',
        deviceLinkApiBaseUrl: 'https://fixture.invalid',
      }),
      { mode: 0o600 },
    );
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    XDG_CACHE_HOME: path.join(homeDir, 'cache'),
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    CINDY_HOST_DATA_DIR: profileDir,
    CINDY_HOST_APP_DATA_DIR: appDataDir,
    CINDY_HOST_ENDPOINT_DIR: endpointsDir,
    CINDY_TEST_MAINT_IMPORT_SOURCE: importSource,
    CINDY_HOST_KEYRING_APPLICATION: `cindy-unreadable-real-${randomUUID()}`,
    CINDY_HOST_PORT: '0',
    CINDY_HOST_REGION: 'global',
    CINDY_TEST_DESKTOP_KEY_HEX: desktopKeyHex,
    CINDY_TEST_CLOUD_OWNER_ID: cloudOwnerId,
    CINDY_TEST_CLOUD_EMAIL: `${cloudOwnerId}@example.test`,
    XDT_DEVICE_ID_OVERRIDE: deviceId,
    XDT_DISABLE_MODELS_FETCH: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
  for (const key of ['CINDY_HOST_OWNER', 'CINDY_HOST_OWNER_KEY', 'NODE_OPTIONS', 'NODE_PATH']) {
    delete env[key];
  }

  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      './src/loaders/register-raw.mjs',
      '--import',
      pathToFileURL(recoveryLoader).href,
      'src/main.ts',
      'serve',
    ],
    { cwd: hostDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let logs = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-12000);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-12000);
  });

  const exited = once(child, 'exit');
  exited.catch(() => undefined);

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // real-wait: bounded SIGKILL fallback if real Host child ignores graceful stop
    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 4_000);
    forceKillTimer.unref?.();
    try {
      await Promise.race([
        requestHostStop(profileDir).catch(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        }),
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bounded grace period for HTTP stop before sending SIGTERM
          const tmr = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            resolve();
          }, 2_000);
          tmr.unref?.();
        }),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bounded wait for child exit after SIGTERM/SIGKILL
          const tmr = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            resolve();
          }, 5_000);
          tmr.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(forceKillTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      // real-wait: bounded startup timeout waiting for real Host process stdout listening event
      const timer = setTimeout(() => {
        reject(new Error(`Host did not listen within timeout:\n${logs}`));
      }, 180_000);
      timer.unref?.();
      const onData = () => {
        if (logs.includes('cindy-host listening on ')) {
          clearTimeout(timer);
          child.stdout?.off('data', onData);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Host exited before listening (code=${code} signal=${signal}):\n${logs}`));
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }

  const endpoint = readHostEndpoint(profileDir);
  assert.ok(endpoint?.baseUrl && endpoint.instanceId, `Host endpoint missing:\n${logs}`);
  const token = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
  return { child, exited, baseUrl: endpoint.baseUrl, instanceId: endpoint.instanceId, token, stop, getLogs: () => logs };
}

async function postJson(
  host: SpawnedRealHost,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${host.baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${host.token}`,
      'x-cindy-host-instance': host.instanceId,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function waitForAuthState(
  host: SpawnedRealHost,
  predicate: (body: Record<string, unknown>) => boolean,
  label: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 60_000;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const res = await postJson(host, '/api/auth/state', {});
    last = res.body;
    if (res.status === 200 && predicate(res.body)) return res.body;
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label} (last=${JSON.stringify(last)}):\n${host.getLogs()}`);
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
