import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  accountVaultKey,
  parseAuthSessionRecord,
  passportVaultKey,
  serializeAuthSessionRecord,
  storedAccountMetadataFromMembership,
} from '@cindy/auth-client';
import {
  enterLegacyWriter,
  WRITER_ADMISSION_LEDGER_FILE,
  WRITER_ADMISSION_MARKER_FILE,
} from '@cindy/maker-core/handover-gate';
import {
  AUTH_ACCOUNT_VAULT_KEY,
  AUTH_SESSION_KEY,
} from '../../../desktop/src/main/authCredentialKeys.js';
import {
  emptyAuthAccountVault,
  writeAuthAccountVaultToStore,
  type AuthVaultStore,
} from '../../../desktop/src/main/authAccountVaultCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  resolveRuntimeDeviceIdentity,
  writeReplacementDeviceId,
} from '../../../desktop/src/main/deviceId.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { oauthIdentityScopeKey } from '../../../desktop/src/main/plugin-oauth/identityStore.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import {
  buildIsolatedHostEnv,
  createTestWindowKeyRelay,
  dedicatedHostProfile,
  needsObserver,
} from '../test-support/workspace-maintenance-real-host-fixture.js';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';

const { machineIdSync } = createRequire(import.meta.url)('node-machine-id') as { machineIdSync: () => string };
const layout = hostRuntimeLayout();
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const adoptedLoader = fileURLToPath(new URL('../test-support/adopted-device-identity-loader.ts', import.meta.url));
const slowFsLoader = fileURLToPath(new URL('../loaders/test-slow-fs.ts', import.meta.url));

const OWNER_A = 'owner-adopted-a';
const OWNER_B = 'owner-adopted-b';
const REALM = 'global' as const;

function fixtureEncrypt(value: string): string {
  return Buffer.from(`fixture-enc:${value}`, 'utf8').toString('base64');
}

function fixtureDecrypt(encoded: string): string {
  const raw = Buffer.from(encoded, 'base64').toString('utf8');
  assert.ok(raw.startsWith('fixture-enc:'));
  return raw.slice('fixture-enc:'.length);
}

function createDiskFixtureStore(profileDir: string): AuthVaultStore {
  const dir = path.join(profileDir, 'safe-storage');
  const fileFor = (key: string) => path.join(dir, `${key}.enc`);
  return {
    read(key: string): string | null {
      const file = fileFor(key);
      if (!fs.existsSync(file)) return null;
      return fixtureDecrypt(fs.readFileSync(file, 'utf8'));
    },
    write(key: string, value: string): void {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(fileFor(key), fixtureEncrypt(value), { mode: 0o600 });
    },
    remove(key: string): void {
      fs.rmSync(fileFor(key), { force: true });
    },
  };
}

interface TokenRecord {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly passportId: string;
  readonly displayName: string;
  readonly email: string;
}

async function startFakeAuthAndDeviceLinkServer(t: TestContext) {
  const refreshTokens = new Map<string, TokenRecord>();
  const accessTokens = new Map<string, TokenRecord>();
  const refreshLog: Array<{ deviceId: string; ownerId: string; ok: boolean }> = [];
  const verifyCodeLog: Array<{ deviceId: string; identifier: string }> = [];
  const deviceLinkRegistrations: Array<{ deviceId: string; ownerId: string }> = [];
  let tokenSeq = 0;

  const mintPair = (info: TokenRecord) => {
    tokenSeq += 1;
    const accessToken = `access-${info.ownerId}-${tokenSeq}`;
    const refreshToken = `refresh-${info.ownerId}-${tokenSeq}`;
    accessTokens.set(accessToken, info);
    refreshTokens.set(refreshToken, info);
    return {
      accessToken,
      refreshToken,
      membership: {
        id: info.ownerId,
        kind: 'personal' as const,
        role: 'owner' as const,
        displayName: info.displayName,
        email: info.email,
        orgId: null,
        orgName: null,
        passportId: info.passportId,
      },
    };
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};
      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
      };

      if (url.pathname === '/api/auth/providers') {
        return sendJson(200, { region: REALM, attribution: 'email', email: true, phone: false, social: [] });
      }
      if (url.pathname === '/api/auth/discovery') {
        return sendJson(200, { methods: [{ type: 'email_code' }] });
      }
      if (url.pathname === '/api/auth/email/request-code') {
        return sendJson(200, { status: 'sent' });
      }
      if (url.pathname === '/api/auth/email/verify-code') {
        const deviceId = String(body.deviceId ?? '');
        const identifier = String(body.email ?? '');
        verifyCodeLog.push({ deviceId, identifier });
        const ownerId = identifier.includes('owner-b') ? OWNER_B : OWNER_A;
        const pair = mintPair({
          ownerId,
          deviceId,
          passportId: `passport-${ownerId}`,
          displayName: ownerId === OWNER_B ? 'Owner B' : 'Owner A',
          email: identifier || `${ownerId}@example.invalid`,
        });
        return sendJson(200, { status: 'ok', ...pair });
      }
      if (url.pathname === '/api/auth/refresh') {
        const token = String(body.refreshToken ?? '');
        const deviceId = String(body.deviceId ?? '');
        const record = refreshTokens.get(token);
        if (!record) {
          refreshLog.push({ deviceId, ownerId: 'unknown', ok: false });
          return sendJson(401, { error: { code: 'INVALID_REFRESH_TOKEN', message: 'Unknown token' } });
        }
        if (record.deviceId !== deviceId) {
          refreshLog.push({ deviceId, ownerId: record.ownerId, ok: false });
          return sendJson(401, { error: { code: 'DEVICE_MISMATCH', message: 'Device mismatch' } });
        }
        refreshLog.push({ deviceId, ownerId: record.ownerId, ok: true });
        return sendJson(200, mintPair(record));
      }
      if (url.pathname === '/api/me') {
        const auth = String(req.headers.authorization ?? '');
        const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
        const record = accessTokens.get(token);
        if (!record) {
          return sendJson(401, { error: { code: 'UNAUTHORIZED', message: 'Invalid token' } });
        }
        const membership = {
          id: record.ownerId,
          passportId: record.passportId,
          kind: 'personal' as const,
          role: 'owner' as const,
          displayName: record.displayName,
          email: record.email,
          orgId: null,
          orgName: null,
        };
        return sendJson(200, {
          passportId: record.passportId,
          membership,
          identities: [membership],
        });
      }
      if (url.pathname === '/api/device-link/devices') {
        return sendJson(200, { devices: [] });
      }
      return sendJson(404, { error: { code: 'NOT_FOUND' } });
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/api/device-link/ws') {
      socket.destroy();
      return;
    }
    const auth = String(req.headers.authorization ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    const record = accessTokens.get(token);
    if (!record) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as { kind?: string };
          if (msg.kind === 'hello') {
            deviceLinkRegistrations.push({ deviceId: record.deviceId, ownerId: record.ownerId });
            ws.send(JSON.stringify({ v: 1, kind: 'hello-ack', payload: { deviceId: record.deviceId, serverProtocolVersion: 1, capabilities: [] } }));
          }
        } catch {}
      });
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seedRefreshToken(ownerId: string, deviceId: string, displayName: string, email: string) {
      return mintPair({ ownerId, deviceId, passportId: `passport-${ownerId}`, displayName, email });
    },
    refreshLog,
    verifyCodeLog,
    deviceLinkRegistrations,
  };
}

function buildAdoptedHostArgs(): string[] {
  return [
    '--import',
    'tsx',
    '--import',
    './src/loaders/register-raw.mjs',
    '--import',
    esmImportSpecifier(adoptedLoader),
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', esmImportSpecifier(slowFsLoader)] : []),
    'src/main.ts',
    'serve',
  ];
}

async function waitForHealth(
  profileDir: string,
  baseUrl: string,
  predicate: (body: Record<string, unknown>) => boolean,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    try {
      const token = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
      const res = await fetch(`${baseUrl}/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        last = await res.json() as Record<string, unknown>;
        if (predicate(last)) return last;
      }
    } catch {}
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for Host /health predicate; last=${JSON.stringify(last)}`);
}

async function waitForCondition(check: () => boolean, description: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function prepareRealHostEnv(profileDir: string, fakeServerUrl: string, adoptedMode: 'adopted' | 'unadopted'): NodeJS.ProcessEnv {
  const baseEnv = buildIsolatedHostEnv(profileDir);
  delete baseEnv.XDT_DEVICE_ID_OVERRIDE;
  const endpointsDir = baseEnv.CINDY_HOST_ENDPOINT_DIR!;
  const manifest = JSON.stringify({
    authApiBaseUrl: 'https://fixture.invalid',
    modelAccessApiBaseUrl: 'https://fixture.invalid',
    deviceLinkApiBaseUrl: 'https://fixture.invalid',
  });
  fs.writeFileSync(path.join(endpointsDir, 'endpoint.json'), manifest, { mode: 0o600 });
  fs.writeFileSync(path.join(endpointsDir, 'endpoint.global.json'), manifest, { mode: 0o600 });
  return {
    ...baseEnv,
    CINDY_HOST_REGION: REALM,
    CINDY_TEST_FAKE_SERVER_URL: fakeServerUrl,
    CINDY_TEST_ADOPTED_MODE: adoptedMode,
    CINDY_TEST_ADOPTED_IMPORT_SOURCE: baseEnv.CINDY_TEST_MAINT_IMPORT_SOURCE,
  };
}

async function spawnUnadoptedHost(
  t: ReturnType<typeof lifoCleanup>,
  profileDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, buildAdoptedHostArgs(), {
    cwd: hostDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk) => { output = (output + String(chunk)).slice(-8000); });
  child.stderr?.on('data', (chunk) => { output = (output + String(chunk)).slice(-8000); });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await requestHostStop(profileDir).catch(() => child.kill('SIGTERM'));
    await Promise.race([
      exited,
      // real-wait: SIGKILL fallback timeout if real Host child ignores SIGTERM during teardown
      new Promise<void>((resolve) => setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 10_000)),
    ]);
  };
  t.after(stop);

  const deadline = Date.now() + 120_000;
  let lastStatus: unknown = null;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, `Unadopted Host exited early:\n${output}`);
    const ep = readHostEndpoint(profileDir);
    if (ep && ep.pid === child.pid) {
      const status = await readHostProcessStatus(profileDir);
      lastStatus = status;
      if (status.running === true && 'runtime' in status && status.runtime?.state === 'error') {
        assert.fail(`Unadopted Host entered error state: ${JSON.stringify(status)}\n${output}`);
      }
      if (status.running === true && 'runtime' in status && status.runtime?.state === 'ready') {
        return { baseUrl: ep.baseUrl, stop };
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for unadopted Host ready; lastStatus=${JSON.stringify(lastStatus)}\n${output}`);
}

test('adopted Host preserves Desktop device-identity.json across handover, re-login, account switch, and rollback while unadopted Host refuses', { skip: needsObserver, timeout: 300_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-adopted-device-real-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const fakeServer = await startFakeAuthAndDeviceLinkServer(context);

  const hardwareId = machineIdSync();
  const desktopDeviceId = writeReplacementDeviceId(profileDir, hardwareId);
  assert.notEqual(desktopDeviceId, hardwareId);
  assert.equal(resolveRuntimeDeviceIdentity(machineIdSync, '', profileDir).deviceId, desktopDeviceId);

  const pairA = fakeServer.seedRefreshToken(OWNER_A, desktopDeviceId, 'Owner A', 'owner-a@example.invalid');
  const pairB = fakeServer.seedRefreshToken(OWNER_B, desktopDeviceId, 'Owner B', 'owner-b@example.invalid');

  const diskStore = createDiskFixtureStore(profileDir);
  diskStore.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(REALM, pairA.refreshToken));
  assert.equal(JSON.parse(diskStore.read(AUTH_SESSION_KEY)!).hostDeviceId, undefined);

  const vault = emptyAuthAccountVault();
  const keyA = accountVaultKey(REALM, OWNER_A);
  const keyB = accountVaultKey(REALM, OWNER_B);
  const metaA = storedAccountMetadataFromMembership(pairA.membership, pairA.membership.passportId);
  const metaB = storedAccountMetadataFromMembership(pairB.membership, pairB.membership.passportId);
  vault.activeAccountKey = keyA;
  vault.passports[passportVaultKey(REALM, pairA.membership.passportId)] = {
    passportId: pairA.membership.passportId,
    realm: REALM,
    accountRefreshToken: 'passport-refresh-a',
    memberships: [metaA],
  };
  vault.passports[passportVaultKey(REALM, pairB.membership.passportId)] = {
    passportId: pairB.membership.passportId,
    realm: REALM,
    accountRefreshToken: 'passport-refresh-b',
    memberships: [metaB],
  };
  vault.resources[keyA] = {
    realm: REALM,
    refreshToken: pairA.refreshToken,
    metadata: metaA,
    lastUsedAt: Date.now(),
  };
  vault.resources[keyB] = {
    realm: REALM,
    refreshToken: pairB.refreshToken,
    metadata: metaB,
    lastUsedAt: Date.now(),
  };
  writeAuthAccountVaultToStore(diskStore, vault);

  for (const ownerId of [OWNER_A, OWNER_B]) {
    fs.mkdirSync(ownerScopedPath(profileDir, ownerId), { recursive: true, mode: 0o700 });
    const opened = await openOwnerDatabase({
      userDataDir: profileDir,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
    });
    opened.db.close();
  }
  fs.writeFileSync(path.join(profileDir, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }), { mode: 0o600 });
  fs.writeFileSync(
    path.join(profileDir, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: false, keepAwake: false, revokedControllers: [], disabledControlDeviceIds: [], lastKnownDeviceNames: {} }),
    { mode: 0o600 },
  );

  const oauthScopeFile = ownerScopedPath(
    profileDir,
    OWNER_A,
    'plugin-oauth',
    `${oauthIdentityScopeKey({ realm: REALM, membershipId: OWNER_A, deviceId: desktopDeviceId })}.v1.enc`,
  );
  fs.mkdirSync(path.dirname(oauthScopeFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(oauthScopeFile, fixtureEncrypt(JSON.stringify({ token: 'oauth-desktop-secret' })), { mode: 0o600 });
  const sshDeviceAccessFile = ownerScopedPath(profileDir, OWNER_A, 'ssh-device-access.json');
  fs.writeFileSync(sshDeviceAccessFile, JSON.stringify({ version: 1, selfDeviceId: desktopDeviceId }), { mode: 0o600 });

  const unadoptedEnv = prepareRealHostEnv(profileDir, fakeServer.baseUrl, 'unadopted');
  const unadopted = await spawnUnadoptedHost(t, profileDir, unadoptedEnv);
  const unadoptedHealth = await waitForHealth(
    profileDir,
    unadopted.baseUrl,
    (h) => (h.runtime as { state?: string } | undefined)?.state === 'ready'
      && (h.remote as { issue?: string } | undefined)?.issue === 'host-login-required',
  );
  assert.equal((unadoptedHealth.remote as { status?: string } | undefined)?.status, 'stopped', JSON.stringify(unadoptedHealth));
  assert.equal((unadoptedHealth.remote as { issue?: string } | undefined)?.issue, 'host-login-required', JSON.stringify(unadoptedHealth));
  assert.equal(fakeServer.deviceLinkRegistrations.length, 0);
  await unadopted.stop();

  const { publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const relay = createTestWindowKeyRelay(spki);
  const adoptedEnv = prepareRealHostEnv(profileDir, fakeServer.baseUrl, 'adopted');

  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: OWNER_A,
    args: buildAdoptedHostArgs(),
    cwd: hostDir,
    env: adoptedEnv,
    windowKeyRelay: relay,
    timeoutMs: 120_000,
    verifyLiveEndpoint: async () => true,
  });
  t.after(() => supervisor.dispose());

  const host = await supervisor.startInitialHost();
  const adoptedHealth = await waitForHealth(
    profileDir,
    host.baseUrl,
    (h) => (h.runtime as { state?: string } | undefined)?.state === 'ready',
  );
  assert.equal((adoptedHealth.account as { authenticated?: boolean } | undefined)?.authenticated, true, JSON.stringify(adoptedHealth));
  await waitForCondition(
    () => fakeServer.deviceLinkRegistrations.some((r) => r.ownerId === OWNER_A && r.deviceId === desktopDeviceId),
    'initial Device-Link registration with desktopDeviceId',
  );
  assert.equal(fs.existsSync(path.join(profileDir, 'host-device.json')), false);
  assert.throws(
    () => enterLegacyWriter(profileDir),
    /WRITER_STILL_RUNNING|HOST_PROFILE_ADOPTED/,
    'Desktop legacy writer must be blocked while adopted Host owns the profile',
  );

  const apiToken = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
  const nativePost = async (pathname: string, body: unknown) => {
    const authRes = await fetch(`${host.baseUrl}${pathname}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
        'x-cindy-host-instance': host.instanceId,
      },
      body: JSON.stringify(body),
    });
    return { status: authRes.status, body: await authRes.json() };
  };

  const beginRes = await nativePost('/api/auth/accounts/add/begin', {});
  assert.equal(beginRes.status, 200, JSON.stringify(beginRes));
  const regsBeforeRelogin = fakeServer.deviceLinkRegistrations.length;
  const reloginRes = await nativePost('/api/auth/accounts/add/action', {
    action: { type: 'verify-code', kind: 'email', identifier: 'owner-a@example.invalid', code: '123456' },
  });
  assert.equal(reloginRes.status, 200, JSON.stringify(reloginRes));
  assert.equal(fakeServer.verifyCodeLog.at(-1)?.deviceId, desktopDeviceId);
  await waitForCondition(
    () => fakeServer.deviceLinkRegistrations.slice(regsBeforeRelogin).some((r) => r.ownerId === OWNER_A && r.deviceId === desktopDeviceId),
    'post-relogin Device-Link registration with unchanged desktopDeviceId',
  );
  assert.equal(fs.existsSync(path.join(profileDir, 'host-device.json')), false);

  const regsBeforeSwitch = fakeServer.deviceLinkRegistrations.length;
  const switchRes = await nativePost('/api/auth/accounts/switch', { accountKey: keyB, interruptConfirmed: true });
  assert.equal(switchRes.status, 200, JSON.stringify(switchRes));
  assert.equal((switchRes.body as { switched?: boolean }).switched, true, JSON.stringify(switchRes));
  await waitForCondition(
    () => fakeServer.deviceLinkRegistrations.slice(regsBeforeSwitch).some((r) => r.ownerId === OWNER_B && r.deviceId === desktopDeviceId),
    'post-account-switch Device-Link registration for OWNER_B with unchanged desktopDeviceId',
  );
  assert.equal(fs.existsSync(path.join(profileDir, 'host-device.json')), false);

  await supervisor.dispose();

  assert.throws(
    () => enterLegacyWriter(profileDir),
    /HOST_PROFILE_ADOPTED/,
    'Desktop legacy writer remains fenced until formal rollback clears adoption state',
  );

  fs.rmSync(path.join(profileDir, WRITER_ADMISSION_LEDGER_FILE), { force: true });
  fs.rmSync(path.join(profileDir, WRITER_ADMISSION_MARKER_FILE), { force: true });
  for (const name of fs.readdirSync(profileDir)) {
    if (/^cindy-.+\.db\.migration-runtime\.json$/.test(name)) {
      fs.rmSync(path.join(profileDir, name), { force: true });
    }
  }
  const rolledBackDesktopWriter = enterLegacyWriter(profileDir);
  rolledBackDesktopWriter.release();

  const rolledBackSession = parseAuthSessionRecord(diskStore.read(AUTH_SESSION_KEY));
  assert.ok(rolledBackSession, 'Desktop parseAuthSessionRecord must accept Host-written session');
  const rolledBackDesktopId = resolveRuntimeDeviceIdentity(machineIdSync, '', profileDir).deviceId;
  assert.equal(rolledBackDesktopId, desktopDeviceId);

  const desktopRefreshRes = await fetch(`${fakeServer.baseUrl}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: rolledBackSession.refreshToken, deviceId: rolledBackDesktopId }),
  });
  assert.equal(desktopRefreshRes.status, 200, await desktopRefreshRes.text());

  const expectedOauthFile = ownerScopedPath(
    profileDir,
    OWNER_A,
    'plugin-oauth',
    `${oauthIdentityScopeKey({ realm: REALM, membershipId: OWNER_A, deviceId: rolledBackDesktopId })}.v1.enc`,
  );
  assert.equal(expectedOauthFile, oauthScopeFile);
  assert.equal(JSON.parse(fixtureDecrypt(fs.readFileSync(expectedOauthFile, 'utf8'))).token, 'oauth-desktop-secret');
  assert.equal(JSON.parse(fs.readFileSync(sshDeviceAccessFile, 'utf8')).selfDeviceId, rolledBackDesktopId);

  const regsBeforePostRollbackUnadopted = fakeServer.deviceLinkRegistrations.length;
  const postRollbackUnadopted = await spawnUnadoptedHost(
    t,
    profileDir,
    prepareRealHostEnv(profileDir, fakeServer.baseUrl, 'unadopted'),
  );
  const postRollbackHealth = await waitForHealth(
    profileDir,
    postRollbackUnadopted.baseUrl,
    (h) => (h.runtime as { state?: string } | undefined)?.state === 'ready'
      && (h.remote as { issue?: string } | undefined)?.issue === 'host-login-required',
  );
  assert.equal((postRollbackHealth.remote as { status?: string } | undefined)?.status, 'stopped', JSON.stringify(postRollbackHealth));
  assert.equal((postRollbackHealth.remote as { issue?: string } | undefined)?.issue, 'host-login-required', JSON.stringify(postRollbackHealth));
  assert.equal(fakeServer.deviceLinkRegistrations.length, regsBeforePostRollbackUnadopted);
  await postRollbackUnadopted.stop();
});
