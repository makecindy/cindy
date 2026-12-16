import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import ssh2 from 'ssh2';
import { generateOpenSshEd25519KeyPair, type HostSnapshot } from '@cindy/maker-remote-ssh';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { formatAgentUnavailableErrorWith } from '../../../desktop/src/main/remote-ssh/agentUnavailableErrorCore.js';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { remoteSshIpcBindings } from '../ipc-bindings/remote-ssh.js';
import { createHostServer } from '../server.mjs';
import { createHostSshRuntime } from './runtime.js';

const TOKEN = 'synthetic-host-ssh-agent-token';
const INSTANCE = 'fixture-host-ssh-agent';
const OWNER = { dataOwnerId: 'fixture-owner', ownerGeneration: 1, canEnterApp: true };
const HOST_KEY = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 });
const HOST_KEY_PUB = ssh2.utils.parseKey(HOST_KEY.public);
assert(!(HOST_KEY_PUB instanceof Error) && !Array.isArray(HOST_KEY_PUB));
const HOST_KEY_BUFFER = HOST_KEY_PUB.getPublicSSH();

const referenceI18n = createMainI18n(() => ['en']);

function expectedGuidance(locale: SupportedLocale, reason?: 'environment-unset' | 'endpoint-empty' | 'endpoint-unavailable') {
  return formatAgentUnavailableErrorWith(referenceI18n.t, reason, locale);
}

async function createSshAgentFixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-ssh-agent-'));
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(profileDir, { recursive: true });
  const configPath = path.join(root, 'config');
  const managedPath = path.join(root, 'cindy.conf');
  const keyPath = path.join(root, 'id_ed25519');
  const pair = await generateOpenSshEd25519KeyPair('cindy-host-agent-test');
  await fs.writeFile(keyPath, pair.privateKey, { mode: 0o600 });
  await fs.writeFile(`${keyPath}.pub`, `${pair.publicKey}\n`, { mode: 0o644 });

  const envUnsetKey = 'CINDY_TEST_UNSET_IDENTITY_AGENT_21189';
  const envEmptyKey = 'CINDY_TEST_EMPTY_IDENTITY_AGENT_21189';
  const prevUnset = process.env[envUnsetKey];
  const prevEmpty = process.env[envEmptyKey];
  const prevSock = process.env.SSH_AUTH_SOCK;
  delete process.env[envUnsetKey];
  process.env[envEmptyKey] = '';
  if (process.platform !== 'win32') {
    process.env.SSH_AUTH_SOCK = path.join(root, 'missing-agent.sock');
  }

  const missingEndpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\cindy-missing-agent-${process.pid}`
    : path.join(root, 'explicit-missing.sock');

  await fs.writeFile(configPath, [
    'Host default-agent-host',
    '  HostName 127.0.0.1',
    '  Port 22',
    '  User developer',
    `  IdentityFile "${keyPath}"`,
    '  IdentitiesOnly yes',
    'Host env-unset-agent',
    '  HostName 127.0.0.1',
    '  Port 22',
    '  User developer',
    `  IdentityAgent $${envUnsetKey}`,
    'Host env-empty-agent',
    '  HostName 127.0.0.1',
    '  Port 22',
    '  User developer',
    `  IdentityAgent $${envEmptyKey}`,
    'Host explicit-unavailable-agent',
    '  HostName 127.0.0.1',
    '  Port 22',
    '  User developer',
    `  IdentityAgent "${missingEndpoint}"`,
    '',
  ].join('\n'));

  const database = new Database(':memory:');
  const db = { userId: OWNER.dataOwnerId, database };
  let confirmCalls = 0;
  const runtime = createHostSshRuntime({
    profileDir,
    owner: () => ({ dataOwnerId: OWNER.dataOwnerId, ownerGeneration: OWNER.ownerGeneration }),
    db: () => db,
    isOwnerBoundaryPending: () => false,
    profileHold: () => null,
    holdGeneration: () => 0,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    configFiles: { user: configPath, managed: managedPath },
    requestWindow: async (request) => {
      assert.equal(request.method, 'ssh.hostKey');
      confirmCalls += 1;
      return { answer: true, assertCurrent() {} };
    },
  });

  const statusEvents: HostSnapshot[] = [];
  const offStatus = runtime.pool.directory.onStatus(snapshot => {
    statusEvents.push(snapshot);
  });

  const bindings = remoteSshIpcBindings({ getSshRuntime: () => runtime });
  const entries = Object.keys(bindings).map(channel => {
    const entry = findHostIpcEntry(channel);
    assert(entry, `missing host IPC entry for ${channel}`);
    return entry;
  });
  const route = createHostIpcRoute({
    instanceId: INSTANCE,
    entries,
    bindings,
    readOwnerStamp: () => ({ dataOwnerId: OWNER.dataOwnerId, ownerGeneration: OWNER.ownerGeneration }),
    assertWritable() {},
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: INSTANCE,
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  let uiLocale: SupportedLocale = 'zh-CN';
  const proxy = createHostIpcProxy({
    baseUrl,
    token: TOKEN,
    instanceId: INSTANCE,
    readOwner: () => OWNER,
    readUiLocale: () => uiLocale,
    applyAuthState: () => assert.fail('unexpected auth refresh'),
  });

  t.after(async () => {
    offStatus();
    await runtime.close();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    database.close();
    if (prevUnset === undefined) delete process.env[envUnsetKey];
    else process.env[envUnsetKey] = prevUnset;
    if (prevEmpty === undefined) delete process.env[envEmptyKey];
    else process.env[envEmptyKey] = prevEmpty;
    if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevSock;
    await fs.rm(root, { recursive: true, force: true });
  });

  return {
    baseUrl,
    proxy,
    runtime,
    statusEvents,
    get confirmCalls() { return confirmCalls; },
    setUiLocale(next: SupportedLocale) { uiLocale = next; },
  };
}

test('Host client mode returns localized # xdt-maker:auth=key recovery guidance matching client UI locale on ssh-agent failure', async (t) => {
  const f = await createSshAgentFixture(t);

  t.mock.method(ssh2.Client.prototype, 'connect', function (this: ssh2.Client, cfg: ssh2.ConnectConfig) {
    const emitAgentFailure = () => {
      queueMicrotask(() => {
        this.emit('error', Object.assign(new Error('Failed to connect to agent'), { level: 'agent' }));
      });
    };
    const verifier = cfg.hostVerifier as ((key: Buffer, verify: (valid: boolean) => void) => void) | undefined;
    if (verifier) {
      verifier(HOST_KEY_BUFFER, valid => {
        if (valid) emitAgentFailure();
      });
    } else {
      emitAgentFailure();
    }
    return this;
  });

  const connectEntry = findHostIpcEntry('maker:remote-ssh:connect')!;
  for (const locale of ['zh-CN', 'ja', 'en'] as const) {
    f.setUiLocale(locale);
    f.statusEvents.length = 0;

    const expected = expectedGuidance(locale);
    await assert.rejects(
      f.proxy.invoke(connectEntry, [{ id: 'default-agent-host' }]),
      (err: unknown) => {
        assert(err instanceof Error);
        assert.equal((err as { code?: string }).code, 'SSH_AGENT_UNAVAILABLE');
        assert.equal(err.message, `[SSH_AGENT_UNAVAILABLE] ${expected}`);
        assert.match(err.message, /# xdt-maker:auth=agent/);
        assert.match(err.message, /# xdt-maker:auth=key/);
        assert.match(err.message, /IdentityFile/);
        assert.match(err.message, /~\/\.ssh\/config/);
        assert.match(err.message, /~\/\.ssh\/cindy\.conf/);
        assert.match(err.message, /Include/);
        assert.doesNotMatch(err.message, /\{\{(?:marker|agentMarker|appName)\}\}/);
        assert.doesNotMatch(err.message, /See Manage keys for troubleshooting\./);
        return true;
      },
    );

    const snapshot = f.runtime.pool.get('default-agent-host')?.snapshot();
    assert.equal(snapshot?.status, 'failed');
    assert.equal(snapshot?.lastError, expected);
    const failedEvent = f.statusEvents.findLast(ev => ev.status === 'failed');
    assert.equal(failedEvent?.lastError, expected);
  }
  assert.equal(f.confirmCalls, 1, 'host key confirmation runs on first trust and pins key for subsequent retries');

  f.setUiLocale('zh-CN');
  for (const [alias, reason] of [
    ['env-unset-agent', 'environment-unset'],
    ['env-empty-agent', 'endpoint-empty'],
    ['explicit-unavailable-agent', 'endpoint-unavailable'],
  ] as const) {
    const expected = expectedGuidance('zh-CN', reason);
    await assert.rejects(
      f.proxy.invoke(connectEntry, [{ id: alias }]),
      (err: unknown) => {
        assert(err instanceof Error);
        assert.equal((err as { code?: string }).code, 'SSH_AGENT_UNAVAILABLE');
        assert.equal(err.message, `[SSH_AGENT_UNAVAILABLE] ${expected}`);
        assert.match(err.message, /IdentityAgent/);
        assert.doesNotMatch(err.message, /# xdt-maker:auth=key/);
        return true;
      },
    );
    assert.equal(f.runtime.pool.get(alias)?.snapshot().lastError, expected);
  }

  const spoofed = await fetch(`${f.baseUrl}${hostIpcPath('maker:remote-ssh:connect')}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-cindy-host-instance': INSTANCE,
      'x-cindy-ipc-contract': hostIpcFingerprint(connectEntry),
      'accept-language': 'ja',
      origin: f.baseUrl,
    },
    body: JSON.stringify({
      args: [{ id: 'default-agent-host' }],
      owner: { dataOwnerId: OWNER.dataOwnerId, ownerGeneration: OWNER.ownerGeneration },
    }),
  });
  const body = await spoofed.json() as { ok: false; error: { code: string; message: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'SSH_AGENT_UNAVAILABLE');
  assert.match(body.error.message, /# xdt-maker:auth=key/);
  assert.doesNotMatch(body.error.message, /See Manage keys for troubleshooting\./);
  if (createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).getResolvedMainLocale() !== 'ja') {
    assert.notEqual(body.error.message, expectedGuidance('ja'));
  }

  f.setUiLocale('ja');
  for (const [channel, args] of [
    ['maker:remote-ssh:list-codex-models', [{ id: 'default-agent-host' }]],
    ['maker:remote-ssh:install-agent', [{ id: 'default-agent-host', agentKind: 'codex' }]],
    ['maker:remote-ssh:prepare-codex-daemon', [{ id: 'default-agent-host' }]],
  ] as const) {
    const entry = findHostIpcEntry(channel)!;
    await assert.rejects(
      f.proxy.invoke(entry, args),
      (err: unknown) => {
        assert(err instanceof Error);
        assert.equal((err as { code?: string }).code, 'SSH_AGENT_UNAVAILABLE');
        assert.equal(err.message, `[SSH_AGENT_UNAVAILABLE] ${expectedGuidance('ja')}`);
        return true;
      },
    );
  }
});
