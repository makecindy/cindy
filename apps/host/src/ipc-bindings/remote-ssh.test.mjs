import { closedSshManagementBindings } from './remote-ssh-management.ts';
import { CLOSED_REMOTE_SSH_MANAGEMENT_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/closedRemoteSshManagement.ts';
import { PROTOCOL_VERSION as PI_PROTOCOL } from '@cindy/maker-pi-manager';
import { PROTOCOL_VERSION as CC_PROTOCOL } from '@cindy/maker-cc-manager/protocol';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import os from 'node:os';
import { createConnection } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import ssh2 from 'ssh2';
import { WebSocket, WebSocketServer } from 'ws';
import { CodexAppServerClient } from '@cindy/maker-core';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { checkHostIpcValue, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { MANAGED_CONFIG_MARKER, PINNED_CODEX_RELEASE_VERSION, REMOTE_SERVER_SCHEMA_VERSION } from '@cindy/maker-remote-ssh';
import { REMOTE_SSH_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/remoteSsh.ts';
import { createHostClient, registerHostDelegatedIpc } from '../../../desktop/src/main/host-delegation.ts';
import { createHostService } from '../service.mjs';
import { createHostSshTaskPort } from '../ssh/task-create-send.ts';
import { checkSshDispatch } from '../ssh/task-dispatch.ts';
import { createUserInputEnqueue } from '../agent/user-input.ts';
import { createHostSessionReader } from '../agent/companion-assembly.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { readHostSession } from '../session-reads.ts';
import { createUserSession } from '../../../desktop/src/main/localDb/ipc/createUserSession.ts';
import { createDrizzleProxy } from '../../../desktop/src/main/localDb/client/drizzleProxy.ts';
import { sessionCreateToRow } from '../../../desktop/src/main/localDb/mapper.ts';
import { projectIdentityKey } from '../../../desktop/src/shared/projectKeys.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { projectAliases, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.ts';
import { saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { assertHostSshTaskUnsupported } from '../agent/create-runtime-session.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostMessageStore } from '../message-store.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { DAEMON_PREPARE_DISPATCHED, startSshCodexDaemonIfStopped } from '../../../desktop/src/main/maker-host/codex-remote-transport.ts';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostSshRuntime } from '../ssh/runtime.ts';
import { createPlatformClientBridge } from '../platform/client-bridge.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostRuntimeSession } from '../agent/create-runtime-session.ts';
import { createHostServer } from '../server.mjs';
import { createHostIpcLogger } from './remote-ssh.ts';
import { registerSshQueueAdmissionCases } from './ssh-queue-admission-cases.ts';

const TOKEN = 'synthetic-host-token';
const INSTANCE = 'fixture-host';
const OWNER = { dataOwnerId: 'fixture-owner', ownerGeneration: 1, canEnterApp: true };
const HOST_KEY = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 });
const CLIENT_KEY = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 });
const FIXTURE_PASSPHRASE = 'test-only-private-key-passphrase';
const sshEntry = name => REMOTE_SSH_IPC.find(entry => entry.channel === `maker:remote-ssh:${name}`);
const INSTALL_ENTRY = sshEntry('install-agent');
const PREPARE_ENTRY = sshEntry('prepare-codex-daemon');

async function profileFingerprint(dir) {
  const files = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  const records = await Promise.all(files.map(async file => {
    const absolute = path.join(file.parentPath, file.name);
    return [path.relative(dir, absolute), file.isDirectory() ? 'directory' :
      createHash('sha256').update(await fs.readFile(absolute)).digest('hex')];
  }));
  return records.sort();
}

async function fixture(t, { encrypted = false, beforeAuthenticate, onRemoteExec, beforeRemoteExec, afterRoute, onRuntimeRequest, onInstallResponse, taskFixture, managementFixture, ipcDiagnostics = false, readUiLocale } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-pool-'));
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(profileDir);
  const database = new Database(':memory:');
  let owner = OWNER;
  const db = { userId: OWNER.dataOwnerId, database };
  const hub = { publish: event => taskFixture?.publish?.(event) };
  const taskOptions = await taskFixture?.open(profileDir);
  const queue = createInputQueue({
    hub, getOwner: taskOptions ? getCurrentDbClientSnapshot : () => db,
    getMaker: () => null, sent() {}, ...taskOptions?.queue,
  });
  const assertWritable = () => {
    const hold = queue.profileHoldReason();
    if (hold) throw holdError(hold);
  };
  const desktopProfile = path.join(root, 'desktop-registration');
  const registry = path.join(desktopProfile, '.dev-instances');
  await fs.mkdir(registry, { recursive: true });
  const bridge = createPlatformClientBridge({
    profileDir: desktopProfile,
    ownerId: OWNER.dataOwnerId,
    assertCurrent() { if (owner !== OWNER) throw Error('fixture owner changed'); },
  });
  const config = path.join(root, 'config');
  const managedConfig = path.join(root, 'managed.conf');
  const keyPath = path.join(root, 'identity');
  const knownHosts = path.join(profileDir, 'remote-ssh', 'known-hosts.json');
  const key = encrypted ? ssh2.utils.generateKeyPairSync('ecdsa', {
    bits: 256, passphrase: FIXTURE_PASSPHRASE, cipher: 'aes256-cbc',
  }) : CLIENT_KEY;
  await fs.writeFile(keyPath, key.private, { mode: 0o600 });

  const clients = new Set();
  const connects = [];
  let running = null;
  const inCommand = Promise.withResolvers();
  const clientPublicKey = ssh2.utils.parseKey(key.public);
  const ssh = new ssh2.Server({ hostKeys: [HOST_KEY.private] }, client => {
    clients.add(client);
    connects.push(client);
    client.on('error', () => {});
    client.once('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.method !== 'publickey' || ctx.username !== 'fixture'
          || !ctx.key.data.equals(clientPublicKey.getPublicSSH())
          || (ctx.signature && !clientPublicKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo))) {
        ctx.reject();
        return;
      }
      if (!beforeAuthenticate) return ctx.accept();
      void beforeAuthenticate().then(() => ctx.accept(), () => ctx.reject());
    });
    client.on('session', accept => accept().on('exec', (allow, _deny, info) => {
      if (info.command !== 'fixture-action' && onRemoteExec) {
        if (!beforeRemoteExec) return onRemoteExec(allow(), info.command);
        void beforeRemoteExec(info.command).then(() => {
          const channel = allow();
          if (channel) onRemoteExec(channel, info.command);
        });
        return;
      }
      assert.equal(info.command, 'fixture-action');
      running = allow();
      inCommand.resolve();
    }));
  });
  ssh.listen(0, '127.0.0.1');
  await once(ssh, 'listening');
  const port = ssh.address().port;
  const pin = `127.0.0.1:${port}`;
  const fingerprint = `SHA256:${createHash('sha256').update(ssh2.utils.parseKey(HOST_KEY.public).getPublicSSH()).digest('base64').replace(/=+$/, '')}`;
  await fs.writeFile(config, [
    'Host fixture',
    '  # xdt-maker:auth=key',
    '  HostName 127.0.0.1',
    `  Port ${port}`,
    '  User fixture',
    `  IdentityFile "${keyPath.split(path.sep).join('/')}"`,
    '',
  ].join('\n'));
  const log = () => {
    if (onRemoteExec) appendFileSync(path.join(profileDir, 'ssh-diagnostics.log'), 'fixture event\n');
  };
  const sshRuntime = createHostSshRuntime({
    profileDir,
    owner: () => owner,
    db: () => db,
    isOwnerBoundaryPending: () => false,
    profileHold: queue.profileHoldReason,
    holdGeneration: queue.profileHoldGeneration,
    requestWindow: bridge.requestSshWindow,
    configFiles: { user: config, managed: managedConfig },
    logger: { debug: log, info: log, warn: log, error: log },
  }, managementFixture?.(profileDir, root));
  const { pool, codex: sshCodex } = sshRuntime;
  const logs = [];
  let runtimeRequests = 0;
  const writeIpcLog = (_message, entry) => {
    if (ipcDiagnostics) appendFileSync(path.join(profileDir, 'ipc-diagnostics.log'), entry.channel + '\n');
  };
  const ipcLog = createHostIpcLogger({ debug: writeIpcLog, warn: writeIpcLog });
  const assembly = testAssemblyContext({
    profileDir, assertWritable,
    remoteSsh: {
      getSshRuntime() {
        runtimeRequests++;
        onRuntimeRequest?.(runtimeRequests);
        return sshRuntime;
      },
    },
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: INSTANCE,
    entries: REMOTE_SSH_IPC,
    bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['remote-ssh'],
    readOwnerStamp: () => owner,
    assertWritable,
    captureReplyScope: createHostReplyScopes(testAssemblyContext({ remoteSsh: { getSshRuntime: () => sshRuntime } })),
    log: entry => {
      logs.push(entry);
      ipcLog(entry);
    },
  });
  let windowAttachment;
  const platformClient = {
    ...bridge,
    accept(socket) {
      const accepted = bridge.accept(socket);
      windowAttachment.resolve(accepted);
      return accepted;
    },
  };
  const taskDeps = taskOptions?.assemble(sshRuntime, queue, hub);
  const serviceDeps = taskDeps && {
    ...taskDeps, profileHold: queue.profileHoldReason, readSessionOwnerStamp: () => owner,
  };
  const server = createHostServer({
    token: TOKEN, instanceId: INSTANCE, probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ...serviceDeps,
    ...(serviceDeps && taskFixture.afterReply && { service: async (...args) => {
      const response = await createHostService(serviceDeps)(...args);
      await taskFixture.afterReply(args[0], response);
      return response;
    } }),
    ipcRoute: afterRoute ? { ...ipcRoute, async handle(request) {
      const reply = await ipcRoute.handle(request);
      await afterRoute(request.channel, reply);
      return reply;
    } } : ipcRoute,
    platformClient: () => platformClient, events: hub,
  });
  let rpc;
  let windowSocket;
  t.after(async () => {
    rpc?.close();
    bridge.close();
    await sshRuntime.close();
    await queue.dispose();
    await taskOptions?.close();
    database.close();
    for (const client of clients) client.end();
    await Promise.all([
      new Promise(resolve => ssh.close(resolve)),
      new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
    ]);
    await fs.rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `127.0.0.1:${server.address().port}`;
  const proxy = createHostIpcProxy({
    baseUrl: `http://${url}`, token: TOKEN, instanceId: INSTANCE,
    readOwner: () => OWNER, readUiLocale, applyAuthState() {},
    fetch: onInstallResponse && (async (input, init) => {
      const response = await fetch(input, init);
      if (new URL(input).pathname === hostIpcPath(INSTALL_ENTRY.channel)) {
        onInstallResponse({ status: response.status, body: await response.clone().json() });
      }
      return response;
    }),
  });
  return {
    clients, connects, pool, sshRuntime, logs, port, taskOptions, queue,
    legacyProxy: createHostClient({ baseUrl: 'http://' + url, token: TOKEN, instanceId: INSTANCE }),
    fingerprint, pin, knownHosts, profileDir, config, managedConfig, keyPath, sshCodex,
    hold: () => queue.holdForDesktop('Fixture Desktop holds profile'),
    releaseHold: queue.releaseDesktopHold,
    switchOwner(id = 'other') { owner = { ...OWNER, dataOwnerId: id, ownerGeneration: owner.ownerGeneration + 1 }; },
    get runtimeRequests() { return runtimeRequests; },
    listCodexModels: (id = 'fixture') => proxy.invoke(sshEntry('list-codex-models'), [{ id }]),
    installCodex: (id = 'fixture', agentKind = 'codex', document) => proxy.invoke(INSTALL_ENTRY, [{ id, agentKind }], document),
    prepareDaemon: (id = 'fixture') => proxy.invoke(PREPARE_ENTRY, [{ id }]),
    async pinHost() {
      await fs.mkdir(path.dirname(knownHosts), { recursive: true });
      await fs.writeFile(knownHosts, JSON.stringify({ [pin]: fingerprint }));
    },
    connect: (id = 'fixture') => proxy.invoke(sshEntry('connect'), [{ id }]),
    disconnect: () => proxy.invoke(sshEntry('disconnect'), [{ id: 'fixture' }]),
    async attachWindow(answer, { registered = true, replyScope = value => value, supportsConfirmation = true } = {}) {
      const registrationId = 'fixture-desktop-registration';
      if (registered) {
        await fs.writeFile(path.join(registry, `${process.pid}.json`), JSON.stringify({
          schemaVersion: 1, pid: process.pid, instanceId: registrationId, runtime: 'client',
          userDataDir: desktopProfile, state: 'ready', startedAtMs: Date.now(),
        }));
      }
      const attachment = windowAttachment = Promise.withResolvers();
      const socket = windowSocket = new WebSocket(`ws://${url}/control/platform/socket`, {
        headers: { authorization: `Bearer ${TOKEN}`, 'x-cindy-host-instance': INSTANCE },
      });
      rpc = createHostPlatformRpc(socket, {
        assertCurrent() {},
        async execute(operation, signal) {
          if (operation.method === 'identity') {
            assert.equal(operation.ownerId, OWNER.dataOwnerId);
            return { id: 'fixture-window', pid: process.pid, protocol: 1, frozen: false,
              ...(supportsConfirmation && { sshWindowRegistrationId: registrationId }) };
          }
          if (operation.method !== 'ssh.window-confirmation') return answer(operation, signal);
          assert.equal(operation.registrationId, registrationId);
          assert.equal(operation.ownerId, OWNER.dataOwnerId);
          return replyScope({ nonce: operation.nonce, ownerId: operation.ownerId,
            answer: await answer(operation.request, signal) });
        },
      });
      await attachment.promise;
      assert.equal(bridge.status().attached, true);
    },
    async closeWindow() {
      const detached = once(windowSocket, 'close');
      rpc.close();
      await detached;
    },
    inCommand: inCommand.promise,
    finishCommand() { running.exit(0); running.end('fixture-completed'); },
  };

}

test('first fingerprint requires approval, persists only after yes, and accepted SSH work survives window close',
  { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const confirmation = Promise.withResolvers();
    const arrived = Promise.withResolvers();
    await f.attachWindow(request => { arrived.resolve(request); return confirmation.promise; });
    const connecting = f.connect();
    const request = await arrived.promise;
    assert.deepEqual(request, { method: 'ssh.hostKey', host: '127.0.0.1', port: f.port, previous: null, fingerprint: f.fingerprint });
    await assert.rejects(fs.access(f.knownHosts), { code: 'ENOENT' });
    confirmation.resolve(true);
    const { host } = await connecting;
    assert.equal(host.status, 'ready');
    assert.equal(host.config.identityFileConfigured, true);
    assert.equal(Object.hasOwn(host.config, 'identityFile'), false);
    assert.deepEqual(JSON.parse(await fs.readFile(f.knownHosts, 'utf8')), { [f.pin]: f.fingerprint });

    const result = f.pool.get('fixture').exec('fixture-action');
    await f.inCommand;
    await f.closeWindow();
    assert.equal(f.clients.size, 1);
    f.finishCommand();
    assert.equal((await result).stdout, 'fixture-completed');
    assert.equal(f.connects.length, 1);
    assert.deepEqual(f.logs.map(({ outcome }) => outcome), ['ok']);
  });

test('unknown and declined fingerprints leave the profile unchanged', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const before = await profileFingerprint(f.profileDir);
  await assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
  let asked = 0;
  await f.attachWindow(() => { asked++; return false; });
  await assert.rejects(f.connect(), { code: 'SSH_HOST_UNVERIFIED' });
  assert.equal(asked, 1);
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
});

test('changed fingerprints are presented with the old pin and cancellation leaves it intact', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await fs.mkdir(path.dirname(f.knownHosts));
  const previous = 'SHA256:' + 'a'.repeat(43);
  const saved = JSON.stringify({ [f.pin]: previous });
  await fs.writeFile(f.knownHosts, saved);
  const requests = [];
  await f.attachWindow(request => { requests.push(request); return false; });
  await assert.rejects(f.connect(), { code: 'SSH_HOST_KEY_MISMATCH' });
  assert.deepEqual(requests, [{ method: 'ssh.hostKey', host: '127.0.0.1', port: f.port, previous, fingerprint: f.fingerprint }]);
  assert.equal(await fs.readFile(f.knownHosts, 'utf8'), saved);
});

test('encrypted keys require the window passphrase and the secret stays out of profile and IPC', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { encrypted: true });
  await assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
  assert.equal(f.connects.length, 0);
  const requests = [];
  await f.attachWindow(request => {
    requests.push(request.method);
    return request.method === 'ssh.passphrase' ? FIXTURE_PASSPHRASE : true;
  });
  const result = await f.connect();
  assert.equal(result.host.status, 'ready');
  assert.deepEqual(requests, ['ssh.passphrase', 'ssh.hostKey']);
  assert.equal(JSON.stringify(result).includes(FIXTURE_PASSPHRASE), false);
  assert.deepEqual((await profileFingerprint(f.profileDir)).map(([name]) => name), ['remote-ssh', path.join('remote-ssh', 'known-hosts.json')]);
  assert.equal((await fs.readFile(f.knownHosts, 'utf8')).includes(FIXTURE_PASSPHRASE), false);
  assert.equal((await f.disconnect()).host.status, 'disconnected');
});

test('cancelled passphrase prompt preserves SSH_PASSPHRASE_REQUIRED over Host HTTP IPC', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { encrypted: true });
  await f.attachWindow(request => (request.method === 'ssh.passphrase' ? null : true));
  await assert.rejects(f.connect(), { code: 'SSH_PASSPHRASE_REQUIRED' });
  assert.equal(f.connects.length, 0);
});

test('unavailable ssh-agent preserves SSH_AGENT_UNAVAILABLE over Host HTTP IPC', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await fs.writeFile(f.config, [
    'Host fixture',
    '  HostName 127.0.0.1',
    `  Port ${f.port}`,
    '  User fixture',
    '  IdentityAgent $CINDY_UNSET_SSH_AGENT_FIXTURE',
    '',
  ].join('\n'));
  await assert.rejects(f.connect(), { code: 'SSH_AGENT_UNAVAILABLE' });
  await assert.rejects(f.installCodex(), { code: 'SSH_AGENT_UNAVAILABLE' });
  assert.equal(f.connects.length, 0);
});

test('Host keeps explicit IdentityAgent recovery distinct in the connecting Desktop locale', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { readUiLocale: () => 'zh-CN' });
  await fs.writeFile(f.config, [
    'Host fixture',
    '  HostName 127.0.0.1',
    `  Port ${f.port}`,
    '  User fixture',
    '  IdentityAgent $CINDY_UNSET_SSH_AGENT_FIXTURE',
    '',
  ].join('\n'));
  await assert.rejects(f.connect(), error => {
    assert.equal(error.code, 'SSH_AGENT_UNAVAILABLE');
    assert.match(error.message, /IdentityAgent/);
    assert.match(error.message, /环境变量/);
    assert.doesNotMatch(error.message, /# xdt-maker:auth=key/);
    assert.doesNotMatch(error.message, /CINDY_UNSET_SSH_AGENT_FIXTURE/);
    return true;
  });
  const lastError = f.pool.get('fixture').snapshot().lastError;
  assert.match(lastError, /环境变量/);
  assert.doesNotMatch(lastError, /# xdt-maker:auth=key/);
});

async function unavailableDefaultAgent(t, ids, readUiLocale) {
  const f = await fixture(t, { readUiLocale });
  await fs.writeFile(`${f.keyPath}.pub`, `${CLIENT_KEY.public}\n`, { mode: 0o644 });
  await fs.writeFile(f.config, ids.map(id => [
    `Host ${id}`,
    '  HostName 127.0.0.1',
    `  Port ${f.port}`,
    '  User fixture',
    `  IdentityFile "${f.keyPath.split(path.sep).join('/')}"`,
    '  IdentitiesOnly yes',
    '',
  ].join('\n')).join(''));
  const previous = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = path.join(path.dirname(f.config), 'missing-agent.sock');
  t.after(() => {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
  });
  t.mock.method(ssh2.Client.prototype, 'connect', function (options) {
    assert.ok(options.agent);
    assert.ok(!options.privateKey);
    queueMicrotask(() => this.emit('error', Object.assign(new Error('agent unavailable'), { level: 'agent' })));
    return this;
  });
  return f;
}

test('Host gives default agent recovery guidance without a Desktop locale', { timeout: 20_000 }, async t => {
  const f = await unavailableDefaultAgent(t, ['fixture']);
  await assert.rejects(f.connect(), error => {
    assert.equal(error.code, 'SSH_AGENT_UNAVAILABLE');
    assert.match(error.message, /# xdt-maker:auth=agent/);
    assert.match(error.message, /# xdt-maker:auth=key/);
    assert.match(error.message, /IdentityFile/);
    assert.match(error.message, /~\/\.ssh\/config/);
    assert.match(error.message, /~\/\.ssh\/cindy\.conf/);
    assert.match(error.message, /Include/);
    assert.doesNotMatch(error.message, /\{\{[^}]+\}\}/);
    assert.doesNotMatch(error.message, /CINDY_UNSET_SSH_AGENT_FIXTURE|\$SSH_AUTH_SOCK|missing-agent\.sock/);
    assert.equal(error.message.includes(f.keyPath), false);
    assert.equal(error.message, `[SSH_AGENT_UNAVAILABLE] ${f.pool.get('fixture').snapshot().lastError}`);
    return true;
  });
  assert.equal(f.connects.length, 0);
});

test('Host isolates concurrent Desktop languages in SSH agent errors and status events', { timeout: 20_000 }, async t => {
  const ids = ['fixture-zh', 'fixture-ja', 'fixture-unknown'];
  const locales = ['zh-CN', 'ja', 'unsupported-locale'];
  const f = await unavailableDefaultAgent(t, ids, () => locales.shift());
  const snapshots = new Map();
  const stopObserving = f.pool.directory.onStatus(snapshot => snapshots.set(snapshot.config.id, snapshot));
  t.after(stopObserving);
  const replies = await Promise.allSettled(ids.map(id => f.connect(id)));
  for (const [i, reply] of replies.entries()) {
    assert.equal(reply.status, 'rejected');
    assert.equal(reply.reason.code, 'SSH_AGENT_UNAVAILABLE');
    const message = reply.reason.message;
    assert.match(message, /# xdt-maker:auth=key/);
    assert.doesNotMatch(message, /\{\{[^}]+\}\}/);
    assert.equal(message, `[SSH_AGENT_UNAVAILABLE] ${f.pool.get(ids[i]).snapshot().lastError}`);
    assert.equal(message, `[SSH_AGENT_UNAVAILABLE] ${snapshots.get(ids[i]).lastError}`);
  }
  assert.match(replies[0].reason.message, /本机 SSH 密钥代理/);
  assert.match(replies[1].reason.message, /このコンピューターの SSH 鍵エージェント/);
  assert.notEqual(replies[0].reason.message, replies[1].reason.message);
  assert.equal(f.connects.length, 0);
});

test('Host localizes SSH agent recovery for implicit connect entries in the Desktop locale', { timeout: 20_000 }, async t => {
  const ids = ['fixture-install', 'fixture-prepare', 'fixture-list'];
  const f = await unavailableDefaultAgent(t, ids, () => 'zh-CN');
  const calls = [
    ['install-agent', () => f.installCodex(ids[0])],
    ['prepare-codex-daemon', () => f.prepareDaemon(ids[1])],
    ['list-codex-models', () => f.listCodexModels(ids[2])],
  ];
  for (const [i, [name, invoke]] of calls.entries()) {
    await assert.rejects(invoke(), error => {
      assert.equal(error.code, 'SSH_AGENT_UNAVAILABLE', name);
      assert.match(error.message, /本机 SSH 密钥代理/, name);
      assert.match(error.message, /# xdt-maker:auth=key/, name);
      assert.doesNotMatch(error.message, /\{\{[^}]+\}\}/, name);
      assert.equal(error.message, `[SSH_AGENT_UNAVAILABLE] ${f.pool.get(ids[i]).snapshot().lastError}`, name);
      return true;
    });
    assert.match(f.pool.get(ids[i]).snapshot().lastError, /本机 SSH 密钥代理/, name);
  }
  assert.equal(f.connects.length, 0);
});

test('unsupported SSH config auth preserves SSH_CONFIG_AUTH_UNSUPPORTED and redacts identity paths over Host HTTP IPC', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const identityPosix = f.keyPath.split(path.sep).join('/');
  await fs.writeFile(f.config, [
    'Host fixture',
    '  HostName 127.0.0.1',
    `  Port ${f.port}`,
    '  User fixture',
    '  IdentitiesOnly yes',
    `  IdentityFile "${identityPosix}"`,
    '',
  ].join('\n'));
  await assert.rejects(f.connect(), error => {
    assert.equal(error.code, 'SSH_CONFIG_AUTH_UNSUPPORTED');
    assert.equal(error.message.includes('<identity-file>'), true);
    assert.equal(error.message.includes(f.keyPath), false);
    assert.equal(error.message.includes(identityPosix), false);
    return true;
  });
  assert.equal(f.connects.length, 0);
});

for (const boundary of ['window-closed', 'hold', 'removed-alias']) {
  test(`a scheduled reconnect respects ${boundary}`,
    { timeout: 20_000 }, async t => {
      const f = await fixture(t);
      await f.attachWindow(() => true);
      assert.equal((await f.connect()).host.status, 'ready');
      await f.closeWindow();
      const done = Promise.withResolvers();
      const host = f.pool.get('fixture');
      const expected = boundary === 'window-closed' ? 'ready' : 'failed';
      const off = host.onStatus(snapshot => {
        if (snapshot.status === 'failed' || snapshot.status === 'ready') done.resolve(snapshot.status);
      });
      t.after(off);
      const before = await profileFingerprint(f.profileDir);
      if (boundary === 'hold') f.hold();
      if (boundary === 'removed-alias') await fs.writeFile(f.config, '');
      f.connects[0].end();
      assert.equal(await done.promise, expected);
      assert.equal(f.connects.length, boundary === 'window-closed' ? 2 : 1);
      assert.deepEqual(await profileFingerprint(f.profileDir), before);
    });
}

for (const change of ['removed', 'endpoint', 'pin', 'unchanged']) {
  test(`reconnect rechecks ${change} target after resolving credentials`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    await f.pinHost();
    await f.connect();
    const host = f.pool.get('fixture');
    const config = await fs.readFile(f.config, 'utf8');
    const readingKey = Promise.withResolvers();
    const releaseKey = Promise.withResolvers();
    const outcome = Promise.withResolvers();
    const readFile = fs.readFile;
    t.mock.method(fs, 'readFile', async (file, ...args) => {
      if (typeof file === 'string' && path.normalize(file) === path.normalize(f.keyPath)) {
        readingKey.resolve();
        await releaseKey.promise;
      }
      return readFile(file, ...args);
    });
    const off = host.onStatus(snapshot => {
      if (snapshot.status === 'ready' || snapshot.status === 'failed') outcome.resolve(snapshot);
    });
    t.after(off);
    const before = f.connects.length;
    f.connects[0].end();
    try {
      await Promise.race([
        readingKey.promise,
        outcome.promise.then(snapshot => assert.fail('reconnect finished before reading the fixture key: ' + snapshot.status)),
      ]);
      if (change === 'removed') await fs.writeFile(f.config, '');
      if (change === 'endpoint') {
        await fs.writeFile(f.config, config.replace('User fixture', 'User different-user'));
      }
      if (change === 'pin') await fs.writeFile(f.knownHosts, '{}');
    } finally {
      releaseKey.resolve();
    }
    const snapshot = await outcome.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.connects.length - before, change === 'unchanged' ? 1 : 0);
    assert.equal(snapshot.status, change === 'unchanged' ? 'ready' : 'failed');
    assert.equal(host.getStatus(), snapshot.status);
    if (change !== 'unchanged') assert.match(snapshot.lastError, /was not dialed/);
  });
}

test('owner teardown closes an already accepted connection and leaves no old pool entry', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.attachWindow(() => true);
  await f.connect();
  const disconnected = once(f.connects[0], 'close');
  f.switchOwner();
  await f.pool.close();
  assert.equal(f.pool.get('fixture') === undefined, true);
  await disconnected;
  assert.equal(f.clients.size, 0);
});

test('a pinned encrypted key asks the current window again on reconnect', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { encrypted: true });
  await f.attachWindow(operation => operation.method === 'ssh.passphrase' ? FIXTURE_PASSPHRASE : true);
  assert.equal((await f.connect()).host.status, 'ready');
  await f.closeWindow();
  const methods = [];
  await f.attachWindow(operation => { methods.push(operation.method); return FIXTURE_PASSPHRASE; });
  const host = f.pool.get('fixture');
  const done = Promise.withResolvers();
  t.after(host.onStatus(({ status }) => {
    if (status === 'ready' || status === 'failed') done.resolve(status);
  }));
  f.connects[0].end();
  assert.equal(await done.promise, 'ready');
  assert.equal(f.connects.length, 2);
  assert.deepEqual(methods, ['ssh.passphrase']);
});

for (const boundary of ['hold', 'owner']) {
  test(`pending fingerprint is refused when ${boundary} changes and a held profile cannot dial`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const candidate = Promise.withResolvers();
    const response = Promise.withResolvers();
    await f.attachWindow(request => { candidate.resolve(request); return response.promise; });
    const opened = f.connect();
    const rejected = assert.rejects(opened, {
      code: boundary === 'hold' ? 'PRECONDITION_FAILED' : 'OWNER_CHANGED',
    });
    await candidate.promise;
    if (boundary === 'hold') f.hold();
    else f.switchOwner();
    response.resolve(true);
    await rejected;
    assert.equal(f.logs.at(-1).outcome, boundary === 'hold' ? 'PRECONDITION_FAILED' : 'owner_scope_changed');
    assert.deepEqual(await profileFingerprint(f.profileDir), []);
    const count = f.connects.length;
    await assert.rejects(f.connect(), { code: boundary === 'hold' ? 'PRECONDITION_FAILED' : 'OWNER_CHANGED' });
    assert.equal(f.connects.length, count);
    await f.pool.close();
    assert.equal(f.pool.get('fixture') === undefined, true);
  });
}

test('hold during the private key prompt prevents a dial', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { encrypted: true });
  const requested = Promise.withResolvers();
  const reply = Promise.withResolvers();
  await f.attachWindow(operation => { requested.resolve(operation); return reply.promise; });
  const refused = assert.rejects(f.connect(), { code: 'PRECONDITION_FAILED' });
  assert.equal((await requested.promise).method, 'ssh.passphrase');
  f.hold();
  reply.resolve(FIXTURE_PASSPHRASE);
  await refused;
  assert.equal(f.connects.length, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), []);
});

test('a platform socket without Desktop registration cannot approve the first pin', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const before = await profileFingerprint(f.profileDir);
  let prompted = 0;
  await f.attachWindow(() => { prompted++; return true; }, { registered: false });
  await assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
  assert.equal(prompted, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
});

for (const field of ['nonce', 'ownerId']) {
  test(`first pin rejects a reply with a different ${field}`, { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    await f.attachWindow(() => true, { replyScope: reply => ({ ...reply, [field]: 'different' }) });
    await assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
    assert.deepEqual(await profileFingerprint(f.profileDir), []);
  });
}

test('an older Desktop handshake cannot approve a first pin', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let prompted = 0;
  await f.attachWindow(() => { prompted++; return true; }, { supportsConfirmation: false });
  await assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
  assert.equal(prompted, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), []);
});

test('an expired window confirmation cannot approve a first pin', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 110_000 ? deadline.signal : timeout(ms));
  const requested = Promise.withResolvers();
  const answer = Promise.withResolvers();
  await f.attachWindow(() => { requested.resolve(); return answer.promise; });
  const rejected = assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
  await requested.promise;
  deadline.abort();
  answer.resolve(true);
  await rejected;
  assert.deepEqual(await profileFingerprint(f.profileDir), []);
});

test('a replacement platform socket cannot finish the prior connection’s pin prompt', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const sent = Promise.withResolvers();
  const answer = Promise.withResolvers();
  await f.attachWindow(request => { sent.resolve(request); return answer.promise; });
  const rejected = assert.rejects(f.connect(), { code: 'SSH_CONNECT_FAILED' });
  await sent.promise;
  await f.closeWindow();
  await rejected;
  await f.attachWindow(() => true);
  answer.resolve(true);
  assert.deepEqual(await profileFingerprint(f.profileDir), []);
  assert.equal((await f.connect()).host.status, 'ready');
  assert.equal(f.connects.length, 2);
});

test('disconnect invalidates a connect waiting on SSH config without dialing', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.attachWindow(() => true);
  await f.connect();
  await f.disconnect();
  await f.closeWindow();

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readFile = fs.readFile;
  const physicalConfig = path.normalize(await fs.realpath(f.config));
  const config = process.platform === 'win32' ? physicalConfig.toLowerCase() : physicalConfig;
  t.mock.method(fs, 'readFile', async (target, ...options) => {
    if (target === config) {
      started.resolve();
      await release.promise;
    }
    return readFile(target, ...options);
  });
  const dials = f.connects.length;
  const connecting = f.connect();
  try {
    await Promise.race([
      started.promise,
      connecting.then(() => assert.fail('connect completed before the fixture config read was paused')),
    ]);
    assert.equal((await f.disconnect()).host.status, 'disconnected');
  } finally {
    release.resolve();
  }
  await assert.rejects(connecting, { code: 'CONNECTION_CANCELLED' });
  assert.equal(f.connects.length, dials);
});

test('disconnect cancels a pending passphrase request on the window socket', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { encrypted: true });
  const requested = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const reply = Promise.withResolvers();
  await f.attachWindow((operation, signal) => {
    signal.addEventListener('abort', () => { closed.resolve(true); reply.resolve(null); }, { once: true });
    requested.resolve(operation);
    return reply.promise;
  });
  const connecting = f.connect();
  const observed = connecting.catch(error => error);
  assert.equal((await requested.promise).method, 'ssh.passphrase');
  await f.disconnect();
  // real-wait: Bound the failure path if the production WebSocket never sends cancellation.
  const cancelled = await Promise.race([closed.promise, new Promise(resolve => setTimeout(() => resolve(false), 1000))]);
  reply.resolve(null);
  const outcome = await observed;
  assert.equal(cancelled, true);
  assert.equal(outcome.code, 'CONNECTION_CANCELLED');
  assert.equal(f.connects.length, 0);
});

test('disconnect still cancels an admitted prompt when the profile gate is now held', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { encrypted: true });
  const requested = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  await f.attachWindow((operation, signal) => {
    requested.resolve(operation.method);
    return new Promise(resolve => signal.addEventListener('abort', () => {
      cancelled.resolve();
      resolve(null);
    }, { once: true }));
  });
  const connecting = assert.rejects(f.connect(), { code: 'PRECONDITION_FAILED' });
  assert.equal(await requested.promise, 'ssh.passphrase');
  f.hold();
  await assert.rejects(f.pool.disconnect('fixture'), { code: 'PRECONDITION_FAILED' });
  await cancelled.promise;
  await connecting;
  assert.equal(f.pool.get('fixture').snapshot().status, 'disconnected');
  assert.equal(f.connects.length, 0);
});

test('SSH task creation is explicitly rejected before opening a runtime', async () => {
  await assert.rejects(createHostRuntimeSession({}, { remoteHostId: 'fixture' }), {
    code: 'UNSUPPORTED_CAPABILITY',
    message: /Remote SSH tasks are not yet supported/,
  });
});


async function codexFixture(t, { bootstrapState = 'ready', onRpc } = {}) {
  let state = 'ready';
  let beforeModelPage;
  let beforeStatus;
  let beforeBootstrapReply;
  let beforeAccount;
  let starts = 0;
  const calls = [];
  const daemon = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(daemon, 'listening');
  t.after(() => {
    for (const client of daemon.clients) client.terminate();
    daemon.close();
  });
  daemon.on('connection', socket => socket.on('message', async raw => {
    const { id, method, params } = JSON.parse(raw.toString());
    calls.push({ method, params });
    let result;
    switch (method) {
      case 'initialize': result = { userAgent: 'fixture/1', codexHome: '/fixture/codex-home' }; break;
      case 'account/read':
        await beforeAccount?.();
        result = { account: state === 'signed-out' ? null : { type: 'chatgpt', email: 'fixture@example.invalid' } };
        break;
      case 'model/list':
        await beforeModelPage?.();
        result = params.cursor
          ? { data: [{ model: 'fixture-default', displayName: 'Default', isDefault: true, description: 'Fixture model',
            supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }], defaultReasoningEffort: 'xhigh',
            additionalSpeedTiers: ['fast', 'ultrafast'] }], nextCursor: null }
          : { data: [{ model: 'fixture-other', displayName: 'Other', defaultReasoningEffort: 'minimal' }], nextCursor: 'page-2' };
        break;
      default: assert.ok(onRpc, 'unexpected Codex RPC ' + method); result = await onRpc(method, params);
    }
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, result }));
  }));
  return {
    calls,
    get starts() { return starts; },
    setState(value) { state = value; },
    pauseStatus(callback) { beforeStatus = callback; },
    pauseBootstrapReply(callback) { beforeBootstrapReply = callback; },
    pauseAccount(callback) { beforeAccount = callback; },
    pauseModelPage(callback) { beforeModelPage = callback; },
    async exec(channel, command) {
      const reply = (exitCode, stdout = '') => { channel.exit(exitCode); channel.end(stdout); };
      if (command === 'bash -s --' || command.startsWith("bash -s -- 'codex' ")) {
        const chunks = [];
        channel.on('data', chunk => chunks.push(chunk));
        channel.on('end', () => {
          const input = Buffer.concat(chunks).toString();
          if (!input) return;
          if (command !== 'bash -s --') {
            calls.push('managed-probe');
            if (state === 'missing') return reply(0, 'NOT_INSTALLED\n');
            if (state === 'incompatible') return reply(11, 'CODEX_INSTALL_INCOMPATIBLE\n');
            return reply(0, `READY ${PINNED_CODEX_RELEASE_VERSION}\n`);
          }
          assert.match(input, /'app-server' 'daemon' 'bootstrap' '--remote-control'/);
          assert.ok(!input.includes('agent-proxy.env'));
          calls.push('bootstrap');
          starts++;
          state = bootstrapState;
          void (async () => {
            if (beforeBootstrapReply && await beforeBootstrapReply(channel)) return;
            reply(0, DAEMON_PREPARE_DISPATCHED);
          })().catch(error => channel.destroy(error));
        });
        return;
      }
      const args = command.slice(command.lastIndexOf(" _ ") + 3);
      assert.ok(!command.includes('agent-proxy.env'), 'catalog must not source the proxy configuration');
      calls.push(args);
      if (args === "'app-server' 'daemon' 'version' '--help'") {
        await beforeStatus?.();
        return reply(state === 'missing' ? 127 : state === 'incompatible' ? 2 : 0);
      }
      if (args === "'app-server' 'daemon' 'version'") {
        if (state === 'status-unknown') { channel.close(); return; }
        if (state === 'daemon-down') {
          channel.stderr.write('No such file or directory (os error 2)\n');
          return reply(1);
        }
        return reply(0, JSON.stringify({ socketPath: '/fixture/codex.sock' }));
      }
      if (args === "'app-server' 'proxy' '--sock' '/fixture/codex.sock'") {
        const socket = createConnection({ host: '127.0.0.1', port: daemon.address().port });
        socket.on('error', () => channel.close());
        channel.on('close', () => socket.destroy());
        channel.pipe(socket).pipe(channel);
        return;
      }
      if (args === "'app-server' 'daemon' 'bootstrap' '--remote-control'") return reply(1);
      assert.fail('catalog requested an unexpected SSH command');
    },
  };
}

test('Host SSH Codex catalog reads a ready daemon and the embedded model projection', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  const before = await profileFingerprint(f.profileDir);
  const [provider] = await f.listCodexModels();
  assert.equal(provider.id, 'openai');
  assert.deepEqual(provider.models.codex.map(item => item.id), ['fixture-default', 'fixture-other']);
  assert.equal(provider.models.codex[0].defaultEffort, 'xhigh');
  assert.equal(provider.models.codex[0].supportsFastMode, true);
  assert.equal(provider.models.codex[0].supportsUltrafastMode, true);
  assert.equal(provider.models.codex[1].defaultEffort, null);
  assert.equal(provider.models.codex[1].discoveredMetadata.defaultEffort, 'minimal');
  assert.ok(!JSON.stringify(provider).includes('fixture@example.invalid'));
  assert.deepEqual(remote.calls.filter(value => typeof value === 'object').map(value => value.method),
    ['initialize', 'account/read', 'model/list', 'model/list']);
  assert.deepEqual(remote.calls.find(value => value.method === 'account/read').params, { refreshToken: false });
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
  assert.equal(f.connects.length, 1);
  assert.ok(!f.logs.some(item => item.outcome === 'result_mismatch'));
});

test('pending non-interactive SSH reads share one dial without sharing caller cancellation', { timeout: 20_000 }, async t => {
  const authenticating = Promise.withResolvers();
  const releaseAuth = Promise.withResolvers();
  const f = await fixture(t, { async beforeAuthenticate() { authenticating.resolve(); await releaseAuth.promise; } });
  await f.pinHost();
  const cancelled = new AbortController();
  const first = assert.rejects(f.pool.connectForCatalog('fixture', cancelled.signal), { name: 'AbortError' });
  try {
    await authenticating.promise;
    const remaining = Promise.all([f.pool.connectForCatalog('fixture'), f.pool.connectForCatalog('fixture')]);
    void remaining.catch(() => {});
    await assert.rejects(f.pool.connect('fixture'), { code: 'PRECONDITION_FAILED' });
    cancelled.abort();
    await first;
    releaseAuth.resolve();
    const [second, third] = await remaining;
    assert.equal(second, third);
    assert.equal(second, f.pool.get('fixture'));
    assert.equal(second.getStatus(), 'ready');
    assert.equal(f.connects.length, 1);
  } finally {
    cancelled.abort();
    releaseAuth.resolve();
  }
});

test('SSH catalog reports a client start failure as an execution error', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  const start = t.mock.method(CodexAppServerClient.prototype, 'start', () => {
    throw new Error('fixture client startup failed');
  });
  await assert.rejects(f.listCodexModels(), { code: 'SSH_EXEC_FAILED' });
  assert.equal(start.mock.callCount(), 1);
  assert.equal(remote.starts, 0);
});

test('a catalog read does not replace a scheduled SSH reconnect', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.pinHost();
  assert.equal((await f.connect()).host.status, 'ready');
  const host = f.pool.get('fixture');
  const reconnecting = Promise.withResolvers();
  const recovered = Promise.withResolvers();
  t.after(host.onStatus(snapshot => {
    if (snapshot.status === 'reconnecting') reconnecting.resolve();
    if (snapshot.status === 'ready' || snapshot.status === 'failed') recovered.resolve(snapshot.status);
  }));
  f.connects[0].end();
  await reconnecting.promise;
  await assert.rejects(f.listCodexModels(), { code: 'PRECONDITION_FAILED' });
  assert.equal(await recovered.promise, 'ready');
  assert.equal(f.connects.length, 2);
});

test('reading another SSH alias leaves an accepted exec running after its alias is removed', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec });
  const first = await fs.readFile(f.config, 'utf8');
  const second = first.replace('Host fixture', 'Host other');
  await fs.writeFile(f.config, first + second);
  await f.pinHost();
  await f.connect();
  const host = f.pool.get('fixture');
  const running = host.exec('fixture-action');
  await f.inCommand;
  try {
    await fs.writeFile(f.config, second);
    assert.equal((await f.listCodexModels('other'))[0].models.codex[0].id, 'fixture-default');
    assert.equal(host.getStatus(), 'ready');
    await assert.rejects(f.listCodexModels(), /SSH_HOST_NOT_FOUND/);
    await assert.rejects(f.connect(), /SSH_HOST_NOT_FOUND/);
    assert.equal(f.connects.length, 2);
  } finally {
    f.finishCommand();
    const result = await running;
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'fixture-completed');
  }
});

test('a borrowed catalog connection rejects endpoint or pin changes without disconnecting', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  await f.connect();
  const host = f.pool.get('fixture');
  const config = await fs.readFile(f.config, 'utf8');
  await fs.writeFile(f.config, config.replace('User fixture', 'User another-user'));
  await assert.rejects(f.listCodexModels(), { code: 'PRECONDITION_FAILED' });
  await fs.writeFile(f.config, config);
  await fs.writeFile(f.knownHosts, '{}');
  await assert.rejects(f.listCodexModels(), { code: 'SSH_HOST_UNVERIFIED' });
  assert.equal(host.getStatus(), 'ready');
  assert.equal(f.connects.length, 1);
  assert.deepEqual(remote.calls, []);
});

test('SSH catalog diagnostics leave the profile unchanged while connect remains logged', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec, ipcDiagnostics: true });
  await f.pinHost();
  await f.connect();
  const logPath = path.join(f.profileDir, 'ipc-diagnostics.log');
  const before = await fs.readFile(logPath, 'utf8');
  assert.equal(before, sshEntry('connect').channel + '\n');
  await f.listCodexModels();
  remote.setState('daemon-down');
  await assert.rejects(f.listCodexModels(), /REMOTE_CODEX_DAEMON_UNAVAILABLE/);
  assert.equal(await fs.readFile(logPath, 'utf8'), before);
});

for (const [state, code, allowedCommands] of [
  ['missing', 'REMOTE_CODEX_NOT_INSTALLED', 1],
  ['incompatible', 'REMOTE_CODEX_INCOMPATIBLE', 1],
  ['daemon-down', 'REMOTE_CODEX_DAEMON_UNAVAILABLE', 2],
  ['signed-out', 'REMOTE_CODEX_NOT_SIGNED_IN', 3],
]) {
  test(`SSH catalog reports ${state} without install or daemon start`, { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t);
    remote.setState(state);
    const f = await fixture(t, { onRemoteExec: remote.exec });
    await f.pinHost();
    const before = await profileFingerprint(f.profileDir);
    await assert.rejects(f.listCodexModels(), { code });
    assert.equal(remote.calls.filter(value => typeof value === 'string').length, allowedCommands);
    assert.ok(!remote.calls.some(value => value.method === 'model/list'));
    assert.deepEqual(await profileFingerprint(f.profileDir), before);
  });
}

test('held SSH catalog does not dial even with an existing pin', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { onRemoteExec() { assert.fail('held catalog reached the remote'); } });
  await f.pinHost();
  const before = await profileFingerprint(f.profileDir);
  f.hold();
  await assert.rejects(f.listCodexModels(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.connects.length, 0);
  assert.equal(f.runtimeRequests, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
});

for (const encrypted of [false, true]) {
  const code = encrypted ? 'SSH_PASSPHRASE_REQUIRED' : 'SSH_HOST_UNVERIFIED';
  test(`catalog reports ${code} without requesting interactive approval or writing a pin`, { timeout: 20_000 }, async t => {
    const f = await fixture(t, { encrypted, onRemoteExec(channel) { channel.exit(1); channel.end(); } });
    if (encrypted) await f.pinHost();
    let prompted = 0;
    await f.attachWindow(() => { prompted++; return encrypted ? FIXTURE_PASSPHRASE : true; });
    const before = await profileFingerprint(f.profileDir);
    await assert.rejects(f.listCodexModels(), { code });
    assert.equal(prompted, 0);
    assert.equal(f.connects.length, encrypted ? 0 : 1);
    assert.deepEqual(await profileFingerprint(f.profileDir), before);
  });
}

for (const boundary of ['hold', 'owner']) {
  test(`SSH catalog drops the first probe response after the ${boundary} boundary`, { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t);
    const f = await fixture(t, { onRemoteExec: remote.exec });
    await f.pinHost();
    remote.pauseStatus(() => boundary === 'hold' ? f.hold() : f.switchOwner());
    await assert.rejects(f.listCodexModels(), { code: boundary === 'hold' ? 'PRECONDITION_FAILED' : 'OWNER_CHANGED' });
    assert.equal(remote.calls.length, 1);
    assert.equal(f.logs.at(-1).outcome, boundary === 'hold' ? 'PRECONDITION_FAILED' : 'owner_scope_changed');
  });
}

test('late SSH model pages after A→B→A are rejected on the production HTTP route', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  remote.pauseModelPage(() => { requested.resolve(); return release.promise; });
  const rejected = assert.rejects(f.listCodexModels(), { code: 'OWNER_CHANGED' });
  await requested.promise;
  f.switchOwner();
  f.switchOwner(OWNER.dataOwnerId);
  release.resolve();
  await rejected;
  assert.ok(f.logs.some(event => event.outcome === 'owner_scope_changed'));
  assert.equal(remote.calls.filter(call => call.method === 'model/list').length, 1);
});

function remoteInstaller(state = 'missing') {
  const calls = [];
  let onProbe;
  let onInstall;
  return {
    calls,
    get installs() { return calls.filter(call => call.phase === 'install'); },
    pauseProbe(action) { onProbe = action; },
    afterInstall(action) { onInstall = action; },
    exec(channel, command) {
      const chunks = [];
      channel.on('data', chunk => chunks.push(chunk));
      channel.on('end', () => {
        const input = Buffer.concat(chunks).toString();
        if (!input) return;
        const phase = command.split(' ').length === 8 ? 'probe' : 'install';
        calls.push({ phase, command, input });
        void (async () => {
          if (phase === 'probe') {
            await onProbe?.();
            switch (state) {
              case 'ready': channel.exit(0); return channel.end(`READY ${PINNED_CODEX_RELEASE_VERSION}\n`);
              case 'incompatible': channel.exit(11); return channel.end('CODEX_INSTALL_INCOMPATIBLE\n');
              case 'missing': channel.exit(0); return channel.end('NOT_INSTALLED\n');
              default: channel.exit(0); return channel.end('unexpected output\n');
            }
          }
          if (onInstall && await onInstall(channel)) return;
          channel.exit(0);
          return channel.end(`INSTALL_DIR /synthetic/private/path\nINSTALL_LOG fixture-secret\nREADY codex-cli ${PINNED_CODEX_RELEASE_VERSION}\n`);
        })().catch(error => channel.destroy(error));
      });
    },
  };
}

test('Host explicit Codex install merges two requests and returns only display data', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const f = await fixture(t, { onRemoteExec: remote.exec });
  const prompts = [];
  await f.attachWindow(request => { prompts.push(request.method); return true; });
  const dispatched = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  remote.afterInstall(async () => { dispatched.resolve(); await release.promise; });
  const first = f.installCodex();
  await dispatched.promise;
  const borrowed = whenInstallTargetChecked(t, f.pool);
  const second = f.installCodex();
  await borrowed;
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { ok: true, result: { agentKind: 'codex', installed: true, ready: true,
    installedVersion: PINNED_CODEX_RELEASE_VERSION, nodeReady: false, nodeVersion: null,
    installDir: '', binaryPath: null, error: null } });
  assert.deepEqual(remote.calls.map(call => call.phase), ['probe', 'install']);
  assert.deepEqual(prompts, ['ssh.hostKey']);
  assert.deepEqual(JSON.parse(await fs.readFile(f.knownHosts, 'utf8')), { [f.pin]: f.fingerprint });
  assert.match(remote.installs[0].command, /'0' '1'$/);
  assert.ok(remote.installs[0].input.includes('COPY_CODEX_LOGIN'));
});

for (const state of ['ready', 'incompatible', 'ambiguous']) {
  test(`Host explicit Codex install only acts on a confirmed missing installation (${state})`, { timeout: 20_000 }, async t => {
    const remote = remoteInstaller(state);
    const f = await fixture(t, { onRemoteExec: remote.exec });
    await f.pinHost();
    if (state === 'ready') {
      assert.equal((await f.installCodex()).result.installedVersion, PINNED_CODEX_RELEASE_VERSION);
    } else {
      await assert.rejects(f.installCodex(), { code: state === 'incompatible' ? 'REMOTE_CODEX_INCOMPATIBLE' : 'SSH_INSTALL_FAILED' });
    }
    assert.deepEqual(remote.calls.map(call => call.phase), ['probe']);
  });
}

test('Host explicit Codex install requires the Codex branch and makes no writes or dial in hold', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const f = await fixture(t, { onRemoteExec: remote.exec, ipcDiagnostics: true });
  const before = await profileFingerprint(f.profileDir);
  await assert.rejects(f.installCodex('fixture', 'claude-code'), { code: 'INVALID_PARAMS' });
  f.hold();
  await assert.rejects(f.installCodex(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.runtimeRequests, 0);
  assert.equal(f.connects.length, 0);
  assert.equal(remote.calls.length, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
});

test('Host explicit Codex install never sends a command after declining the native fingerprint', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const f = await fixture(t, { onRemoteExec: remote.exec });
  const requests = [];
  await f.attachWindow(request => { requests.push(request.method); return false; });
  await assert.rejects(f.installCodex(), { code: 'SSH_HOST_UNVERIFIED' });
  assert.deepEqual(requests, ['ssh.hostKey']);
  assert.equal(remote.calls.length, 0);
  await assert.rejects(fs.access(f.knownHosts), { code: 'ENOENT' });
});

for (const boundary of ['owner A→B→A', 'hold generation', 'target changed']) {
  test(`Host explicit Codex install sends no script after ${boundary} while the SSH acknowledgement is pending`, { timeout: 20_000 }, async t => {
    const remote = remoteInstaller();
    const received = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      async beforeRemoteExec(command) {
        if (!command.endsWith("'0' '1'")) return;
        received.resolve();
        await release.promise;
      },
    });
    await f.pinHost();
    const outcome = f.installCodex().then(() => 'unexpected success', error => error.code);
    await received.promise;
    if (boundary === 'owner A→B→A') {
      f.switchOwner();
      f.switchOwner(OWNER.dataOwnerId);
    } else if (boundary === 'hold generation') {
      f.hold();
      f.releaseHold();
    } else {
      await fs.writeFile(f.config, (await fs.readFile(f.config, 'utf8')).replace('User fixture', 'User changed'));
    }
    release.resolve();
    const code = await outcome;
    assert.equal(remote.installs.length, 0);
    assert.equal(code, boundary === 'owner A→B→A' ? 'OWNER_CHANGED' : 'PRECONDITION_FAILED');
    if (boundary === 'owner A→B→A') assert.ok(f.logs.some(event => event.outcome === 'owner_scope_changed'));
  });
}

test('Host explicit Codex install never replays a dispatched script after losing the exit receipt', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  remote.afterInstall(channel => { channel.close(); return true; });
  await assert.rejects(f.installCodex(), { code: 'RESULT_UNKNOWN' });
  assert.deepEqual(remote.calls.map(call => call.phase), ['probe', 'install']);
});

test('Host explicit Codex install cancels before sending a script when the document closes', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  const routed = Promise.withResolvers();
  t.after(() => release.resolve());
  const f = await fixture(t, {
    onRemoteExec: remote.exec,
    async beforeRemoteExec(command) {
      if (!command.endsWith("'0' '1'")) return;
      received.resolve();
      await release.promise;
    },
    afterRoute(channel, reply) {
      if (channel === INSTALL_ENTRY.channel) routed.resolve(reply);
    },
  });
  await f.pinHost();
  const document = new AbortController();
  const rejected = assert.rejects(f.installCodex('fixture', 'codex', { id: 'fixture-doc', signal: document.signal }),
    { code: 'RESULT_UNKNOWN' });
  await received.promise;
  document.abort();
  await rejected;
  assert.equal((await routed.promise).status, 499);
  release.resolve();
  assert.equal(remote.installs.length, 0);
});

for (const [change, expected] of [['hold', 'READY'], ['hold cycle', 'READY'], ['owner switch', 'OWNER_CHANGED']]) {
  test('Host explicit Codex install replies after ' + change + ' at the HTTP boundary', { timeout: 20_000 }, async t => {
    const remote = remoteInstaller();
    const received = Promise.withResolvers();
    const release = Promise.withResolvers();
    const responses = [];
    t.after(() => release.resolve());
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      onInstallResponse: response => responses.push(response),
      async afterRoute(channel, reply) {
        if (channel !== INSTALL_ENTRY.channel) return;
        received.resolve(reply.body);
        await release.promise;
      },
    });
    await f.pinHost();
    const result = installDisposition(f.installCodex());
    await Promise.race([received.promise.then(body => assert.equal(body.ok, true)),
      result.then(outcome => assert.fail('reply escaped latch: ' + outcome))]);
    if (change === 'owner switch') f.switchOwner();
    else {
      f.hold();
      if (change === 'hold cycle') f.releaseHold();
    }
    release.resolve();
    assert.equal(await result, expected);
    assert.equal(responses.length, 1);
    if (change === 'owner switch') {
      assert.equal(responses[0].status, 409);
      assert.equal(responses[0].body.error.code, 'owner_scope_changed');
    } else {
      assert.deepEqual(responses[0], { status: 200, body: await received.promise });
    }
    assert.equal(remote.installs.length, 1);
  });
}

test('Host explicit Codex install preserves the receipt when hold cycles after script input', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  remote.afterInstall(() => { f.hold(); f.releaseHold(); });
  assert.equal(await installDisposition(f.installCodex()), 'READY');
  assert.equal(remote.installs.length, 1);
});

function whenInstallTargetChecked(t, pool) {
  const borrowed = Promise.withResolvers();
  const capture = pool.captureActionTarget;
  t.mock.method(pool, 'captureActionTarget', async config => {
    const assertCurrent = await capture(config);
    return () => { assertCurrent(); borrowed.resolve(); };
  });
  return borrowed.promise;
}

async function installDisposition(promise) {
  try {
    const value = await promise;
    return value.result.ready ? 'READY' : 'NOT_READY';
  } catch (error) {
    return error.code ?? error.name;
  }
}

for (const change of ['none', 'hold cycle', 'owner switch']) {
  test(`Install r2: exit receipt lost during ${change}`, { timeout: 20_000 }, async t => {
    const remote = remoteInstaller();
    const f = await fixture(t, { onRemoteExec: remote.exec });
    await f.pinHost();
    remote.afterInstall(channel => {
      if (change === 'hold cycle') { f.hold(); f.releaseHold(); }
      if (change === 'owner switch') f.switchOwner();
      channel.close();
      return true;
    });
    assert.equal(await installDisposition(f.installCodex()), change === 'owner switch' ? 'OWNER_CHANGED' : 'RESULT_UNKNOWN');
    assert.equal(remote.installs.length, 1);
  });
}

test('Install r2: a second window can complete a shared install after the first closes', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const execRequested = Promise.withResolvers();
  const routedClosed = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const f = await fixture(t, {
    onRemoteExec: remote.exec,
    afterRoute(channel, reply) {
      if (channel === INSTALL_ENTRY.channel && reply.status === 499) routedClosed.resolve();
    },
    async beforeRemoteExec(command) {
      if (command.endsWith("'0' '1'")) { execRequested.resolve(); await release.promise; }
    },
  });
  await f.pinHost();
  const doc = new AbortController();
  const first = installDisposition(f.installCodex('fixture', 'codex', { id: 'review-a', signal: doc.signal }));
  await execRequested.promise;
  const borrowed = whenInstallTargetChecked(t, f.pool);
  const second = installDisposition(f.installCodex('fixture', 'codex', {
    id: 'review-b', signal: new AbortController().signal,
  }));
  await borrowed;
  doc.abort();
  assert.equal(await first, 'RESULT_UNKNOWN');
  await routedClosed.promise;
  release.resolve();
  assert.equal(await second, 'READY');
  assert.deepEqual(remote.calls.map(call => call.phase), ['probe', 'install']);
});

test('Install r2: a second window keeps the pending first-trust prompt alive', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const prompted = Promise.withResolvers();
  const approved = Promise.withResolvers();
  const joined = Promise.withResolvers();
  const firstClosed = Promise.withResolvers();
  t.after(() => approved.resolve(false));
  const f = await fixture(t, {
    onRemoteExec: remote.exec,
    onRuntimeRequest(count) { if (count === 2) joined.resolve(); },
    afterRoute(channel, reply) {
      if (channel === INSTALL_ENTRY.channel && reply.status === 499) firstClosed.resolve();
    },
  });
  const prompts = [];
  await f.attachWindow(request => {
    prompts.push(request.method);
    prompted.resolve();
    return approved.promise;
  });
  const doc = new AbortController();
  const first = installDisposition(f.installCodex('fixture', 'codex', { id: 'trust-a', signal: doc.signal }));
  await prompted.promise;
  const second = installDisposition(f.installCodex('fixture', 'codex', {
    id: 'trust-b', signal: new AbortController().signal,
  }));
  await joined.promise;
  doc.abort();
  assert.equal(await first, 'RESULT_UNKNOWN');
  await firstClosed.promise;
  approved.resolve(true);
  assert.equal(await second, 'READY');
  assert.deepEqual(prompts, ['ssh.hostKey']);
  assert.equal(remote.installs.length, 1);
});

for (const shape of ['plain', 'symlink', 'reference-only', 'marker-failure']) {
  test(`Install r2: shared bootstrap handles ${shape}`, { timeout: 20_000 }, async t => {
    if (shape === 'symlink' && process.platform === 'win32') {
      t.skip('fixture symlink requires POSIX permissions');
      return;
    }
    const bash = resolvePosixShell('bash');
    assert.ok(bash);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-bootstrap-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const release = path.join(dir, 'release');
    const physicalHome = await fs.realpath(dir);
    for (const name of ['bin', 'codex-path', 'codex-resources']) {
      await fs.mkdir(path.join(release, name), { recursive: true });
    }
    for (const name of ['codex', 'bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg', 'codex-resources/bwrap']) {
      await fs.writeFile(path.join(release, name),
        `#!/bin/sh
printf "%s\n" "codex-cli ${PINNED_CODEX_RELEASE_VERSION}"
`, { mode: 0o755 });
    }
    await fs.writeFile(path.join(release, 'codex-package.json'), '{}');
    const rc = path.join(dir, '.zshrc');
    const original = shape === 'symlink' ? path.join(dir, 'dotfiles', 'zshrc') : rc;
    if (shape === 'symlink') await fs.mkdir(path.dirname(original));
    const userBlock = [
      '# personal setting', '# >>> Codex installer >>>', 'export PATH="$HOME/native-codex/bin:$PATH"',
      '# <<< Codex installer <<<', '# another personal setting',
      ...(shape === 'reference-only' ? [`# Managed directory: ${physicalHome}/.xdt-server/v1/codex-home/bin`] : []), '',
    ].join('\n');
    await fs.writeFile(original, userBlock);
    if (shape === 'symlink') await fs.symlink(original, rc);
    await fs.writeFile(path.join(dir, 'fixture-installer'), [
      '#!/bin/sh', 'set -e', 'mkdir -p "$CODEX_HOME/packages/standalone/current"',
      'cp -R "$FIXTURE_RELEASE/." "$CODEX_HOME/packages/standalone/current/"',
      ...(shape === 'reference-only' ? [] : [
        String.raw`printf '%s\n' '# >>> Codex installer >>>' "export PATH=$CODEX_INSTALL_DIR:\$PATH" '# <<< Codex installer <<<' >> "$HOME/.zshrc"`,
      ]),
      '',
    ].join('\n'));
    let installs = 0;
    const f = await fixture(t, { onRemoteExec(channel, command) {
      const chunks = [];
      channel.on('data', chunk => chunks.push(chunk));
      channel.on('end', () => {
        if (!chunks.length) return;
        if (command.endsWith("'0' '1'")) installs++;
        const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
        const prefix = [
          'export HOME="$PWD" FIXTURE_INSTALLER="$PWD/fixture-installer" FIXTURE_RELEASE="$PWD/release"',
          'awk() { if [ "$#" -eq 1 ]; then return 0; else command awk "$@"; fi; }',
          'curl() { while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then cp "$FIXTURE_INSTALLER" "$2"; return; fi; shift; done; return 1; }',
          ...(shape === 'marker-failure' ? [
            'touch() { case "$1" in */.installed-codex) return 1;; *) command touch "$@";; esac; }',
          ] : []),
          '',
        ].join('\n');
        const shell = spawnSync(bash, ['-s', '--', ...args], {
          cwd: dir, input: prefix + Buffer.concat(chunks).toString(), encoding: 'utf8', timeout: 9_000,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: 'zh_CN.UTF-8' },
        });
        if (shell.error) { channel.destroy(shell.error); return; }
        channel.exit(shell.status);
        channel.end(shell.stdout);
      });
    } });
    await f.pinHost();
    if (shape === 'marker-failure') {
      await assert.rejects(f.installCodex(), { code: 'SSH_INSTALL_FAILED', message: /completion marker/ });
      assert.equal(await installDisposition(f.installCodex()), 'REMOTE_CODEX_INCOMPATIBLE');
      const managed = path.join(dir, '.xdt-server', 'v1');
      await fs.access(path.join(managed, 'codex-home', 'packages', 'standalone', 'current', 'codex-package.json'));
      await assert.rejects(fs.access(path.join(managed, '.installed-codex')), { code: 'ENOENT' });
    } else {
      assert.equal(await installDisposition(f.installCodex()), 'READY');
      assert.equal(await installDisposition(f.installCodex()), 'READY');
    }
    assert.equal(installs, 1);
    assert.equal(await fs.readFile(rc, 'utf8'), userBlock);
    assert.equal(await fs.readFile(original, 'utf8'), userBlock);
    assert.equal((await fs.lstat(rc)).isSymbolicLink(), shape === 'symlink');
  });
}

for (const phase of ['install receipt', 'HTTP reply']) {
  test(`Install r2: target change at the ${phase} cannot deliver READY`, { timeout: 20_000 }, async t => {
    const remote = remoteInstaller();
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      async afterRoute(channel, reply) {
        if (phase === 'HTTP reply' && channel === INSTALL_ENTRY.channel && reply.body.ok) {
          const config = await fs.readFile(f.config, 'utf8');
          await fs.writeFile(f.config, config.replace('User fixture', 'User other'));
        }
      },
    });
    if (phase === 'install receipt') remote.afterInstall(() => fs.writeFile(f.config, '# no saved hosts\n'));
    await f.pinHost();
    assert.equal(await installDisposition(f.installCodex()), 'RESULT_UNKNOWN');
    assert.equal(remote.installs.length, 1);
    assert.equal(await installDisposition(f.installCodex()),
      phase === 'install receipt' ? 'SSH_HOST_NOT_FOUND' : 'PRECONDITION_FAILED');
  });
}

for (const [edit, change, expected] of [
  ['SSH comment', f => fs.appendFile(f.config, '# unrelated comment\n'), 'READY'],
  ['unrelated pin', f => fs.writeFile(f.knownHosts, JSON.stringify({ [f.pin]: f.fingerprint, other: f.fingerprint })), 'READY'],
  ['target pin removal', f => fs.writeFile(f.knownHosts, '{}'), 'RESULT_UNKNOWN'],
  ['identity file replacement', f => fs.writeFile(f.keyPath, HOST_KEY.private), 'RESULT_UNKNOWN'],
]) {
  test(`Install r2: ${edit} before HTTP delivery yields ${expected}`, { timeout: 20_000 }, async t => {
    const remote = remoteInstaller();
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      async afterRoute(channel, reply) {
        if (channel === INSTALL_ENTRY.channel && reply.body.ok) await change(f);
      },
    });
    await f.pinHost();
    assert.equal(await installDisposition(f.installCodex()), expected);
    assert.equal(remote.installs.length, 1);
  });
}

test('Install r2: a dropped connection after a ready probe is not an internal error', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller('ready');
  const f = await fixture(t, {
    onRemoteExec: remote.exec,
    async afterRoute(channel, reply) {
      if (channel === INSTALL_ENTRY.channel && reply.body.ok) await f.disconnect();
    },
  });
  await f.pinHost();
  await assert.rejects(f.installCodex(), { code: 'SSH_NOT_CONNECTED' });
  assert.equal(remote.installs.length, 0);
});

test('Install r2: host key identities with the same address do not share a receipt', { timeout: 20_000 }, async t => {
  const remote = remoteInstaller();
  const f = await fixture(t, { onRemoteExec: remote.exec });
  const firstConfig = await fs.readFile(f.config, 'utf8');
  await fs.writeFile(f.managedConfig, MANAGED_CONFIG_MARKER + '\n' +
    firstConfig.replace('Host fixture', 'Host other') + '  HostKeyAlias other-identity\n');
  await fs.writeFile(f.config, 'Include managed.conf\n' + firstConfig);
  await f.pinHost();
  await fs.writeFile(f.knownHosts, JSON.stringify({ [f.pin]: f.fingerprint, 'other-identity': f.fingerprint }));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  remote.afterInstall(() => { entered.resolve(); return release.promise; });
  const first = installDisposition(f.installCodex());
  await entered.promise;
  const secondBorrowed = whenInstallTargetChecked(t, f.pool);
  const second = installDisposition(f.installCodex('other'));
  await secondBorrowed;
  assert.equal(f.pool.get('other').config.hostKeyAlias, 'other-identity');
  release.resolve(false);
  assert.deepEqual(await Promise.all([first, second]), ['READY', 'READY']);
  assert.equal(remote.installs.length, 2);
});

test('Host explicit daemon preparation uses an existing daemon without bootstrapping', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  assert.deepEqual(await f.prepareDaemon(), { ready: true });
  assert.equal(remote.starts, 0);
  assert.deepEqual(remote.calls.filter(call => typeof call === 'object'), [
    { method: 'initialize', params: { clientInfo: { name: 'cindy', version: '0.0.0' } } },
    { method: 'account/read', params: { refreshToken: false } },
  ]);
});

test('Host explicit daemon preparation is the only path to start and shares the pending result', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  remote.setState('daemon-down');
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  await assert.rejects(f.listCodexModels(), { code: 'REMOTE_CODEX_DAEMON_UNAVAILABLE' });
  assert.equal(remote.starts, 0);
  remote.calls.length = 0;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  remote.pauseBootstrapReply(() => { entered.resolve(); return release.promise; });
  const first = f.prepareDaemon();
  await entered.promise;

  const borrowed = whenInstallTargetChecked(t, f.pool);
  const second = f.prepareDaemon();
  await borrowed;
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), [{ ready: true }, { ready: true }]);
  assert.equal(remote.starts, 1);
  const version = "'app-server' 'daemon' 'version'";
  assert.deepEqual(remote.calls.filter(call => call === version || call === 'bootstrap'), [version, 'bootstrap', version]);
  assert.deepEqual(remote.calls.filter(call => call.method === 'account/read').map(call => call.params), [{ refreshToken: false }]);
});

for (const [state, code] of [
  ['missing', 'REMOTE_CODEX_NOT_INSTALLED'],
  ['incompatible', 'REMOTE_CODEX_INCOMPATIBLE'],
  ['status-unknown', 'SSH_EXEC_FAILED'],
]) {
  test(`Host explicit daemon preparation refuses ${state} without bootstrapping`, { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t);
    remote.setState(state);
    const f = await fixture(t, { onRemoteExec: remote.exec });
    await f.pinHost();
    await assert.rejects(f.prepareDaemon(), { code });
    assert.equal(remote.starts, 0);
  });
}

test('Host explicit daemon preparation neither dials nor writes under hold', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  const f = await fixture(t, { onRemoteExec: remote.exec, ipcDiagnostics: true });
  const before = await profileFingerprint(f.profileDir);
  f.hold();
  await assert.rejects(f.prepareDaemon(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.connects.length, 0);
  assert.equal(remote.starts, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
});

for (const boundary of ['hold generation', 'alias removed']) {
  test(`Host explicit daemon preparation sends no script after ${boundary} during SSH acknowledgement`, { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t);
    remote.setState('daemon-down');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      async beforeRemoteExec(command) {
        if (command !== 'bash -s --') return;
        entered.resolve();
        await release.promise;
      },
    });
    await f.pinHost();
    const outcome = f.prepareDaemon().then(() => 'unexpected success', error => error.code);
    await entered.promise;
    if (boundary === 'hold generation') {
      f.hold();
      f.releaseHold();
    } else {
      await fs.writeFile(f.config, '');
    }
    release.resolve();
    const code = await outcome;
    assert.equal(remote.starts, 0);
    assert.equal(code, 'PRECONDITION_FAILED');
  });
}

test('Host explicit daemon preparation rechecks login after bootstrap', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t, { bootstrapState: 'signed-out' });
  remote.setState('daemon-down');
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  await assert.rejects(f.prepareDaemon(), { code: 'REMOTE_CODEX_NOT_SIGNED_IN' });
  assert.equal(remote.starts, 1);
  assert.deepEqual(remote.calls.filter(call => call.method === 'account/read').map(call => call.params), [{ refreshToken: false }]);
});

test('Host explicit daemon preparation does not retry a missing bootstrap receipt', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  remote.setState('daemon-down');
  const f = await fixture(t, { onRemoteExec: remote.exec });
  await f.pinHost();
  remote.pauseBootstrapReply(channel => {
    f.hold();
    f.releaseHold();
    channel.close();
    return true;
  });
  await assert.rejects(f.prepareDaemon(), { code: 'RESULT_UNKNOWN' });
  assert.equal(remote.starts, 1);
});

test('Host explicit daemon preparation checks the verified target at HTTP delivery', { timeout: 20_000 }, async t => {
  const remote = await codexFixture(t);
  remote.setState('daemon-down');
  const f = await fixture(t, {
    onRemoteExec: remote.exec,
    async afterRoute(channel, reply) {
      if (channel === PREPARE_ENTRY.channel && reply.body.ok) await fs.writeFile(f.config, '');
    },
  });
  await f.pinHost();
  await assert.rejects(f.prepareDaemon(), { code: 'RESULT_UNKNOWN' });
  assert.equal(remote.starts, 1);
  await assert.rejects(f.prepareDaemon(), { code: 'SSH_HOST_NOT_FOUND' });
  assert.equal(remote.starts, 1);
});

for (const timing of ['bootstrap receipt', 'account reply', 'HTTP reply', 'HTTP hold cycle']) {
  test(`Host explicit daemon preparation settles a successful start through hold at the ${timing}`,
    { timeout: 20_000 }, async t => {
      const remote = await codexFixture(t);
      remote.setState('daemon-down');
      const f = await fixture(t, {
        onRemoteExec: remote.exec,
        afterRoute(channel, reply) {
          if (!timing.startsWith('HTTP') || channel !== PREPARE_ENTRY.channel || !reply.body.ok) return;
          f.hold();
          if (timing === 'HTTP hold cycle') f.releaseHold();
        },
      });
      if (timing === 'bootstrap receipt') remote.pauseBootstrapReply(() => { f.hold(); });
      if (timing === 'account reply') remote.pauseAccount(() => { f.hold(); });
      await f.pinHost();
      assert.deepEqual(await f.prepareDaemon(), { ready: true });
      assert.equal(remote.starts, 1);
    });
}

for (const boundary of ['account reply', 'HTTP reply']) {
  test(`Host explicit daemon preparation discards a success crossing A→B→A at the ${boundary}`, { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    const wait = () => { entered.resolve(); return release.promise; };
    if (boundary === 'account reply') remote.pauseAccount(wait);
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      async afterRoute(channel, reply) {
        if (boundary !== 'HTTP reply' || channel !== PREPARE_ENTRY.channel) return;
        assert.equal(reply.body.ok, true);
        await wait();
      },
    });
    await f.pinHost();
    const rejected = assert.rejects(f.prepareDaemon(), { code: 'OWNER_CHANGED' });
    await entered.promise;
    f.switchOwner();
    f.switchOwner(OWNER.dataOwnerId);
    release.resolve();
    await rejected;
    assert.equal(remote.starts, 0);
  });
}

for (const [state, diagnostic] of [
  ['permission-denied', 'Permission denied (os error 13)'],
  ['invalid-socket-parent', 'Not a directory (os error 20)'],
]) {
  test(`Host explicit daemon preparation rejects ${state} at the first probe`, { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t);
    remote.setState('daemon-down');
    const f = await fixture(t, {
      onRemoteExec(channel, command) {
        if (command.endsWith("'app-server' 'daemon' 'version'") && remote.starts === 0) {
          channel.stderr.write(diagnostic + '\n');
          channel.exit(1);
          channel.end();
          return;
        }
        return remote.exec(channel, command);
      },
    });
    await f.pinHost();
    await assert.rejects(f.prepareDaemon(), {
      code: 'SSH_EXEC_FAILED',
      ...(state === 'permission-denied' ? { message: /permission/i } : {}),
    });
    assert.equal(remote.starts, 0);
  });
}

for (const boundary of ['bootstrap receipt', 'account reply']) {
  test(`Host explicit daemon preparation reports an unknown result when the alias is removed at ${boundary}`,
    { timeout: 20_000 }, async t => {
      const remote = await codexFixture(t);
      remote.setState('daemon-down');
      const f = await fixture(t, { onRemoteExec: remote.exec });
      const removeAlias = async () => { await fs.writeFile(f.config, '# no saved aliases\n'); };
      if (boundary === 'bootstrap receipt') remote.pauseBootstrapReply(removeAlias);
      else remote.pauseAccount(removeAlias);
      await f.pinHost();
      await assert.rejects(f.prepareDaemon(), { code: 'RESULT_UNKNOWN' });
      assert.equal(remote.starts, 1);
      await assert.rejects(f.prepareDaemon(), { code: 'SSH_HOST_NOT_FOUND' });
      assert.equal(remote.starts, 1);
    });
}

test('Host explicit daemon preparation rechecks the target before delivering a post-start error',
  { timeout: 20_000 }, async t => {
    const remote = await codexFixture(t, { bootstrapState: 'signed-out' });
    remote.setState('daemon-down');
    const f = await fixture(t, {
      onRemoteExec: remote.exec,
      async afterRoute(channel, reply) {
        if (channel === PREPARE_ENTRY.channel && reply.body.error?.code === 'REMOTE_CODEX_NOT_SIGNED_IN') {
          await fs.writeFile(f.config, '# no saved aliases\n');
        }
      },
    });
    await f.pinHost();
    await assert.rejects(f.prepareDaemon(), { code: 'RESULT_UNKNOWN' });
    assert.equal(remote.starts, 1);
  });

const FIXTURE_MACHINE_ID = '0123456789abcdef0123456789abcdef';

async function hostMachineId() {
  if (process.platform === 'linux') {
    const id = (await fs.readFile('/etc/machine-id', 'utf8').catch(() => '')).trim();
    return /^[0-9a-f]{32}$/.test(id) ? id : '';
  }
  const out = spawnSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' }).stdout ?? '';
  return out.match(/"IOPlatformUUID" = "([0-9A-F-]{36})"/)?.[1] ?? '';
}

async function isolatedDaemonShell(t, { linux = false } = {}) {
  const bash = resolvePosixShell('bash');
  assert.ok(bash);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-prepare-process-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const install = path.join(root, '.xdt-server', REMOTE_SERVER_SCHEMA_VERSION);
  const current = path.join(install, 'codex-home', 'packages', 'standalone', 'current');
  const starts = path.join(root, 'starts');
  const simulateLinux = linux && process.platform === 'darwin';
  let linuxPreamble = '';
  if (simulateLinux) {
    const boot = path.join(root, 'proc', 'sys', 'kernel', 'random');
    const namespace = path.join(root, 'proc', 'self', 'ns');
    const liveProcess = path.join(root, 'proc', String(process.pid));
    for (const dir of [boot, namespace, liveProcess]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(boot, 'boot_id'), '25c56640-26f9-48ea-9938-4a81c946b6f6\n');
    await fs.mkdir(path.join(root, 'etc'));
    await fs.writeFile(path.join(root, 'etc', 'machine-id'), FIXTURE_MACHINE_ID + '\n');
    await fs.symlink('pid:[123]', path.join(namespace, 'pid'));
    const stat = '(fixture) S ' + '0 '.repeat(18) + '123';
    await fs.writeFile(path.join(liveProcess, 'stat'), process.pid + ' ' + stat + '\n');
    linuxPreamble = [
      'uname() { printf "Linux\\n"; }',
      'flock() { lockf -s -t 0 "$2"; }',
      'ln() { shift; command ln -h "$@"; }',
      'mkdir "./proc/$$"',
      'printf "%s %s\\n" "$$" ' + "'" + stat + "'" + ' > "./proc/$$/stat"',
      '',
    ].join('\n');
  }
  await fs.mkdir(current, { recursive: true });
  await fs.writeFile(path.join(current, 'codex'), `#!/bin/sh
case "$*" in
  --version)
    if [ "$PAUSE_AT" = version ]; then
      printf 'version\\n' >&3
      IFS= read -r line <&4
    fi
    printf 'codex-cli %s\\n' "$FIXTURE_VERSION"
    ;;
  'app-server daemon version')
    if [ -f "$HOME/ready" ]; then exit 0; fi
    printf '%s\\n' "$FIXTURE_STATUS" >&2
    exit 1
    ;;
  'app-server daemon bootstrap --remote-control')
    printf 'start\\n' >> "$HOME/starts"
    printf '%s\\n' "${'$'}{LC_ALL-unset}" "${'$'}{TZ-unset}" > "$HOME/bootstrap-environment"
    if [ "$PAUSE_AT" = bootstrap ]; then
      printf 'bootstrap\\n' >&3
      IFS= read -r line <&4
    fi
    touch "$HOME/ready"
    ;;
  *) exit 90 ;;
esac
`, { mode: 0o755 });

  function start({ pause, status = 'No such file or directory (os error 2)' } = {}) {
    let proc;
    const entered = Promise.withResolvers();
    const receipt = startSshCodexDaemonIfStopped({
      exec(_command, options) {
        return new Promise((resolve, reject) => {
          proc = spawn(bash, ['-s', '--'], {
            cwd: root,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
              HOME: root, LANG: 'zh_CN.UTF-8', TZ: 'Pacific/Auckland',
              FIXTURE_VERSION: PINNED_CODEX_RELEASE_VERSION, FIXTURE_STATUS: status,
              PAUSE_AT: pause ?? '' },
            stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
          });
          const output = [];
          proc.stdout.on('data', chunk => output.push(chunk));
          proc.stderr.resume();
          proc.stdio[3].once('data', chunk => entered.resolve(chunk.toString().trim()));
          proc.once('error', reject);
          proc.once('close', (exitCode, signal) => resolve({
            exitCode, signal, stdout: Buffer.concat(output).toString(), stderr: '',
          }));
          proc.stdin.end(simulateLinux ? linuxPreamble + options.input.replaceAll('/proc/', './proc/').replaceAll('/etc/machine-id', './etc/machine-id') : options.input);
        });
      },
    });
    t.after(async () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      proc.stdio[4].end();
      await receipt;
    });
    return {
      entered: entered.promise,
      receipt,
      kill() { proc.kill('SIGKILL'); proc.stdio[4].end(); },
      resume() { proc.stdio[4].end('continue\n'); },
    };
  }
  const startCount = async () => (await fs.readFile(starts, 'utf8').catch(() => '')).split('start\n').length - 1;
  return { start, startCount, install, bootstrapEnvironment: path.join(root, 'bootstrap-environment') };
}

test('Host explicit daemon preparation refuses an ambiguous status inside the remote lock', { timeout: 20_000, skip: process.platform === 'win32' }, async t => {
  const fixture = await isolatedDaemonShell(t);
  for (const [status, code] of [
    ['Permission denied (os error 13)', 77],
    ['Not a directory (os error 20)', 74],
  ]) {
    assert.equal((await fixture.start({ status }).receipt).exitCode, code);
    assert.equal(await fixture.startCount(), 0);
  }
});

test('Host explicit daemon preparation recovers an interrupted lock and starts at most once', { timeout: 20_000, skip: process.platform === 'win32' }, async t => {
  const f = await isolatedDaemonShell(t);
  const interrupted = f.start({ pause: 'version' });
  assert.equal(await interrupted.entered, 'version');
  assert.equal((await f.start().receipt).exitCode, 73);
  interrupted.kill();
  assert.equal((await interrupted.receipt).signal, 'SIGKILL');

  const winner = f.start({ pause: 'bootstrap' });
  const progress = await Promise.race([winner.entered, winner.receipt.then(value => value.exitCode)]);
  assert.equal(progress, 'bootstrap', 'an interrupted probe must not strand the lock');
  assert.equal((await f.start().receipt).exitCode, 73);
  winner.resume();
  assert.equal((await winner.receipt).exitCode, 0);
  assert.equal((await f.start().receipt).exitCode, 0);
  assert.equal(await f.startCount(), 1);
  assert.equal(await fs.readFile(f.bootstrapEnvironment, 'utf8'), 'unset\nPacific/Auckland\n');
});

test('Host explicit daemon preparation reclaims a dead bootstrap owner before the next explicit start',
  { timeout: 20_000, skip: process.platform === 'win32' }, async t => {
    const f = await isolatedDaemonShell(t);
    const interrupted = f.start({ pause: 'bootstrap' });
    assert.equal(await interrupted.entered, 'bootstrap');
    const owner = path.join(f.install, '.codex-daemon-prepare', 'owner');
    assert.match(await fs.readFile(owner, 'utf8'), /^\d+\n\S.*\n\S.*\n[0-9A-Fa-f-]*\n$/);
    assert.equal((await f.start().receipt).exitCode, 73);
    interrupted.kill();
    assert.equal((await interrupted.receipt).signal, 'SIGKILL');

    const retry = await f.start().receipt;
    assert.equal(retry.exitCode, 0);
    assert.equal((await f.start().receipt).exitCode, 0);
    assert.equal(await f.startCount(), 2, 'the interrupted and explicitly retried starts never overlapped');
  });

for (const recorded of ['another lock domain', 'unverified legacy owner']) {
  test(`Host explicit daemon preparation preserves a live shared reservation from ${recorded}`,
    { timeout: 20_000, skip: process.platform === 'win32' }, async t => {
      const first = await isolatedDaemonShell(t);
      const second = await isolatedDaemonShell(t);
      const running = first.start({ pause: 'bootstrap' });
      assert.equal(await running.entered, 'bootstrap');
      const reservation = '.codex-daemon-prepare/owner';
      const [pid] = (await fs.readFile(path.join(first.install, reservation), 'utf8')).split('\n');
      const seenFromSecond = path.join(second.install, reservation);
      await fs.mkdir(path.dirname(seenFromSecond));
      const otherStart = process.platform === 'darwin' ? 'Sun Jan  1 00:00:00 2023' : 'foreign-boot:100';
      const owner = `${pid}\n${otherStart}\n${recorded === 'another lock domain' ? 'foreign-domain\n' : ''}`;
      await fs.writeFile(seenFromSecond, owner);
      const outcome = await second.start().receipt;
      const started = await second.startCount();
      const preserved = await fs.readFile(seenFromSecond, 'utf8');
      assert.equal(await first.startCount(), 1);
      running.resume();
      assert.equal((await running.receipt).exitCode, 0);
      assert.equal(outcome.exitCode, 75);
      assert.equal(started, 0);
      assert.equal(preserved, owner);
    });
}

test('Host explicit daemon preparation preserves a malformed start identity in its own lock domain',
  { timeout: 20_000, skip: process.platform === 'win32' }, async t => {
    const reference = await isolatedDaemonShell(t);
    const f = await isolatedDaemonShell(t);
    assert.equal((await reference.start().receipt).exitCode, 0);
    const reservation = path.join('.codex-daemon-prepare', 'owner');
    const [, start, domain] = (await fs.readFile(path.join(reference.install, reservation), 'utf8')).split('\n');
    assert.ok(domain);
    const owner = path.join(f.install, reservation);
    await fs.mkdir(path.dirname(owner));
    const invalid = `${process.pid}\n?\n${domain}\n`;
    await fs.writeFile(owner, invalid);
    const receipt = await f.start().receipt;
    assert.deepEqual({
      status: receipt.exitCode,
      starts: await f.startCount(),
      record: await fs.readFile(owner, 'utf8'),
    }, { status: 73, starts: 0, record: invalid });

    const oldStart = process.platform === 'darwin'
      ? 'Sun Jan  1 00:00:00 2023' : start.replace(/:[0-9]+$/, ':0');
    await fs.writeFile(owner, `${process.pid}\n${oldStart}\n${domain}\n`);
    assert.equal((await f.start().receipt).exitCode, 0);
    assert.equal(await f.startCount(), 1);
  });

for (const linux of [false, true]) {
  test(`Host explicit daemon preparation reclaims a reservation left by an earlier boot of this computer${linux ? ' on Linux' : ''}`,
    { timeout: 20_000, skip: linux ? !['darwin', 'linux'].includes(process.platform) : process.platform === 'win32' }, async t => {
      const reference = await isolatedDaemonShell(t, { linux });
      const f = await isolatedDaemonShell(t, { linux });
      assert.equal((await reference.start().receipt).exitCode, 0);
      const reservation = path.join('.codex-daemon-prepare', 'owner');
      const [, start, domain, written] = (await fs.readFile(path.join(reference.install, reservation), 'utf8')).split('\n');
      const machine = linux && process.platform === 'darwin' ? FIXTURE_MACHINE_ID : await hostMachineId();
      assert.equal(written, machine);
      const node = domain.slice(0, domain.indexOf(':'));
      const rest = domain.slice(node.length + 1);
      const boot = rest.slice(0, rest.indexOf(':'));
      const namespace = rest.slice(boot.length + 1);
      const earlierBoot = '00000000-0000-4000-8000-000000000000';
      const linuxStart = start.startsWith(boot + ':');
      const earlierStart = linuxStart ? earlierBoot + start.slice(boot.length) : start;
      const owner = path.join(f.install, reservation);
      await fs.mkdir(path.dirname(owner));
      const record = (fields) => [process.pid, fields.start ?? earlierStart,
        `${node}:${earlierBoot}:${fields.namespace ?? namespace}`, ...('machine' in fields ? [fields.machine] : [machine]), ''].join('\n');

      const kept = [
        record({ namespace: 'other-namespace' }),
        record({ machine: 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF' }),
        [process.pid, earlierStart, `${node}:${earlierBoot}:${namespace}`, ''].join('\n'),
        ...(linuxStart ? [record({ start })] : []),
      ];
      for (const saved of kept) {
        await fs.writeFile(owner, saved);
        assert.equal((await f.start().receipt).exitCode, 75);
        assert.equal(await fs.readFile(owner, 'utf8'), saved);
      }
      assert.equal(await f.startCount(), 0);

      await fs.writeFile(owner, record({}));
      assert.equal((await f.start().receipt).exitCode, machine ? 0 : 75);
      assert.equal(await f.startCount(), machine ? 1 : 0);
    });
}

for (const { tick, valid } of [
  { tick: '18446744073709551616', valid: false },
  { tick: '18446744073709551615', valid: true },
  { tick: '0123', valid: false },
]) {
  test('Host explicit daemon preparation checks the Linux start tick ' + tick,
    { timeout: 20_000, skip: !['darwin', 'linux'].includes(process.platform) }, async t => {
      const reference = await isolatedDaemonShell(t, { linux: true });
      const f = await isolatedDaemonShell(t, { linux: true });
      assert.equal((await reference.start().receipt).exitCode, 0);
      const reservation = path.join('.codex-daemon-prepare', 'owner');
      const [, start, domain] = (await fs.readFile(path.join(reference.install, reservation), 'utf8')).split('\n');
      const boot = start.slice(0, start.lastIndexOf(':'));
      assert.ok(boot && domain);
      const owner = path.join(f.install, reservation);
      await fs.mkdir(path.dirname(owner));
      const saved = [process.pid, boot + ':' + tick, domain, ''].join('\n');
      await fs.writeFile(owner, saved);
      const result = await f.start().receipt;
      assert.deepEqual({
        status: result.exitCode,
        starts: await f.startCount(),
        preserved: (await fs.readFile(owner, 'utf8')) === saved,
      }, valid ? { status: 0, starts: 1, preserved: false } : { status: 73, starts: 0, preserved: true });
    });
}

test('Host explicit daemon preparation shell rechecks remote races before bootstrap', { timeout: 20_000, skip: process.platform === 'win32' }, async t => {
  const bash = resolvePosixShell('bash');
  assert.ok(bash);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-prepare-shell-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const current = path.join(root, '.xdt-server', REMOTE_SERVER_SCHEMA_VERSION, 'codex-home', 'packages', 'standalone', 'current');
  await fs.mkdir(current, { recursive: true });
  const started = path.join(root, 'bootstrap-ran');
  await fs.writeFile(path.join(current, 'codex'), `#!/bin/sh
case "$*" in
  --version) printf 'codex-cli %s\\n' "$FIXTURE_VERSION" ;;
  'app-server daemon version')
    [ "$FIXTURE_RUNNING" = "yes" ] && exit 0
    printf 'No such file or directory (os error 2)\\n' >&2
    exit 1
    ;;
  'app-server daemon bootstrap --remote-control') touch "$HOME/bootstrap-ran" ;;
  *) exit 90 ;;
esac
`, { mode: 0o755 });
  function run(version, running) {
    return startSshCodexDaemonIfStopped({
      async exec(command, options) {
        assert.equal(command, 'bash -s --');
        const result = spawnSync(bash, ['-s', '--'], {
          cwd: root, encoding: 'utf8', timeout: 10_000,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
            FIXTURE_VERSION: version, FIXTURE_RUNNING: running },
          input: 'export HOME="$PWD"\n' + options.input,
        });
        assert.equal(result.error, undefined);
        return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
      },
    });
  }
  assert.equal((await run(PINNED_CODEX_RELEASE_VERSION, 'yes')).exitCode, 0);
  await assert.rejects(fs.access(started), { code: 'ENOENT' });
  assert.equal((await run('0.0.1', 'no')).exitCode, 76);
  await assert.rejects(fs.access(started), { code: 'ENOENT' });
  assert.equal((await run(PINNED_CODEX_RELEASE_VERSION, 'no')).exitCode, 0);
  await fs.access(started);
});

const SSH_PROJECT = '/tmp';
const SAVED_TASK_ID = 'fixture-saved-project';
const TASK_DRAFT = {
  remoteHostId: 'fixture', agentKind: 'codex', workingDir: SSH_PROJECT,
  model: 'fixture-default', providerId: 'openai',
};

async function sshTaskFixture(t, {
  closedGate = false, beforeDirectory, physicalDirectory = SSH_PROJECT, afterReply, beforeDispatch, localEnqueue,
  observeQueue, observeEvent,
} = {}) {
  const events = [];
  const created = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const remote = await codexFixture(t, {
    onRpc(method, params) {
      assert.equal(method, 'turn/start');
      sent.resolve(params);
      return { turn: { id: 'fixture-turn' } };
    },
  });
  const maker = createFakeMaker();
  const f = await fixture(t, {
    async onRemoteExec(channel, command) {
      if (command.startsWith("bash -c 'cd -P")) {
        events.push({ type: 'fixture_directory_check' });
        await beforeDirectory?.();
        channel.exit(0);
        channel.end(physicalDirectory + '\n');
      } else {
        await remote.exec(channel, command);
      }
    },
    taskFixture: {
      publish(event) { events.push(event); observeEvent?.(event); },
      afterReply,
      async open(profileDir) {
        configureHostOwner({ userDataDir: profileDir, ownerId: OWNER.dataOwnerId });
        configureAppDataDir(path.join(profileDir, 'application'));
        const layout = hostRuntimeLayout();
        const db = await openOwnerDatabase({ userDataDir: profileDir, ownerId: OWNER.dataOwnerId,
          isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
        const database = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => db.db.close() });
        setCurrentDbClient(database, OWNER.dataOwnerId);
        setSessionOpeningModelAdmission(() => assert.fail('SSH creation must not admit a local model'));
        const readSession = createHostSessionReader(() => false);
        const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
        return {
          db: db.db,
          queue: (observeQueue ?? (ports => ports))({
            getMaker: () => maker, readSession, persistQueueSnapshot: saveAgentInputQueueSnapshot,
            persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => events.push(event) }),
            admitLocalRoute: () => assert.fail('SSH input must not use a local model'),
            statDirectory: () => assert.fail('SSH input must not stat the local directory'),
          }, profileDir),
          assemble(runtime, queue, hub) {
            const create = maker.createSession;
            maker.createSession = async opts => {
              assert.equal(opts.remoteHostId, 'fixture', 'no local or alternate runtime');
              checkSshDispatch(opts.id, opts)?.assertCurrent();
              await runtime.codex.prepareRemote(opts.remoteHostId);
              const session = await create(opts);
              const nativeSend = session.send.bind(session);
              session.send = async (message, options) => {
                const client = new CodexAppServerClient({
                  createTransport: () => runtime.codex.getRemoteCodexTransport(opts.remoteHostId),
                  logger,
                });
                try {
                  client.start();
                  await client.request('initialize', { clientInfo: { name: 'fixture', version: '1.0.0' } });
                  const accepted = await nativeSend(message, {
                    ...options,
                    async onAccepted(signal) {
                      await options.onAccepted?.(signal);
                      await beforeDispatch?.();
                    },
                  });
                  await client.request('turn/start', { cwd: session.workDir, model: session.model,
                    text: typeof message === 'string' ? message : message.content });
                  session.emit({ type: 'done' });
                  return accepted;
                } finally {
                  await client.close();
                }
              };
              return session;
            };
            const enqueue = createUserInputEnqueue({ getOwner: getCurrentDbClientSnapshot,
              enqueue: (id, item, options) => queue.enqueue(id, item, undefined, options) });
            return {
              ...(closedGate ? {} : { sshTaskPort: createHostSshTaskPort({ runtime: () => localEnqueue ? null : runtime,
                profileDir, enqueue: localEnqueue ?? enqueue, isProvisional: () => false, publishCreated: created.resolve }) }),
              createSession(input) { assertHostSshTaskUnsupported(input); assert.fail('unexpected local create'); },
              input: { enqueue, updateText: queue.updateText, updateContent: queue.updateContent, retryLastError: queue.retryLastError },
              getSession: (id, ordinaryOnly) => readHostSession(database.drizzle, id, ordinaryOnly),
              events: hub,
            };
          },
          addProject(id) {
            database.drizzle.insert(sessions).values(sessionCreateToRow(SAVED_TASK_ID, {
              ...TASK_DRAFT, remoteHostId: id, workspaceKind: 'project',
            }, Date.now())).run();
            database.drizzle.insert(projectAliases).values({
              projectKey: projectIdentityKey('remote', SSH_PROJECT, id), alias: 'Saved project', updatedAt: 1,
            }).run();
          },
          close() { clearCurrentDbClient(); db.db.close(); },
        };
      },
    },
  });
  const handlers = new Map();
  registerHostDelegatedIpc({ client: f.legacyProxy, assertTrusted() {}, readOwnerStamp: () => OWNER, ipcMain: {
    handle(channel, handler) { handlers.set(channel, handler); },
    removeHandler(channel) { handlers.delete(channel); },
  } });
  const create = (body = {}) => handlers.get('local-db:sessions:create')({}, { ...TASK_DRAFT, ...body });
  const send = (id, item = {}) => handlers.get('maker:input:enqueue')({}, id, {
    clientId: 'fixture-input', text: 'hello from SSH', ...item,
  });
  const get = id => handlers.get('local-db:sessions:get')({}, id, OWNER);
  const rows = () => f.taskOptions.db.prepare(
    'select id, remote_host_id, working_dir from sessions where id != ?',
  ).all(SAVED_TASK_ID);
  const connectSaved = async () => { f.taskOptions.addProject('fixture'); await f.pinHost(); await f.connect(); };
  return { ...f, create, send, get, rows, connectSaved, created: created.promise, sent: sent.promise, remote, maker, events };
}

test('Host SSH create/send: uses the saved alias, remote cwd and persisted model', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  await f.connectSaved();
  const row = await f.create();
  assert.equal((await f.created).id, row.id);
  assert.deepEqual(f.rows(), [{ id: row.id, remote_host_id: 'fixture', working_dir: SSH_PROJECT }]);
  await f.send(row.id, { model: 'untrusted-model', workingDir: '/untrusted', remoteHostId: 'other' });
  const request = await f.sent;
  assert.equal(request.cwd, SSH_PROJECT);
  assert.equal(request.model, 'fixture-default');
  assert.match(JSON.stringify(request.text), /hello from SSH/);
  assert.equal(f.remote.starts, 0);
  assert.equal(f.connects.length, 1);
});

test('Host SSH create/send: production gate still refuses creation', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t, { closedGate: true });
  await assert.rejects(f.create(), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.rows(), []);
  assert.equal(f.connects.length, 0);
});

test('Host SSH create/send: wrong harness, provisional and other aliases are refused before dialing', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  f.taskOptions.addProject('fixture');
  await assert.rejects(f.create({ agentKind: 'pi' }), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(f.create({ provisional: true }), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.create({ remoteHostId: 'other' }), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.create({ writableDirs: ['/private'] }), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(f.rows(), []);
  assert.equal(f.connects.length, 0);
});

test('Host SSH create/send: a remote symlink target cannot borrow the saved directory grant', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t, { physicalDirectory: '/private/other' });
  await f.connectSaved();
  await assert.rejects(f.create(), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(f.rows(), []);
});

test('Host SSH create/send: hold refuses before dialing and leaves the profile unchanged', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  f.taskOptions.addProject('fixture');
  f.hold();
  const before = await profileFingerprint(f.profileDir);
  await assert.rejects(f.create(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.connects.length, 0);
  assert.deepEqual(await profileFingerprint(f.profileDir), before);
  assert.deepEqual(f.rows(), []);
});

for (const boundary of ['hold', 'owner']) {
  test('Host SSH create/send: ' + boundary + ' while resolving the directory forbids commit', { timeout: 25_000 }, async t => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    const f = await sshTaskFixture(t, { beforeDirectory: () => { entered.resolve(); return resume.promise; } });
    await f.connectSaved();
    const rejected = assert.rejects(f.create(), { code: boundary === 'hold' ? 'PRECONDITION_FAILED' : 'OWNER_CHANGED' });
    await entered.promise;
    if (boundary === 'hold') { f.hold(); f.releaseHold(); }
    else { f.switchOwner(); f.switchOwner(OWNER.dataOwnerId); }
    resume.resolve();
    await rejected;
    assert.deepEqual(f.rows(), []);
  });
}

test('Host SSH create/send: late creation reply after a switch gives 409', { timeout: 25_000 }, async t => {
  let f;
  f = await sshTaskFixture(t, {
    afterReply(channel, response) {
      if (channel === '/api/sessions/create' && response.status === 201) f.switchOwner();
    },
  });
  await f.connectSaved();
  await assert.rejects(f.create(), { code: 'OWNER_CHANGED' });
  assert.equal(f.rows().length, 1, 'already committed to the original owner');
});

test('Host SSH create/send: refuses attachments before queue acceptance', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  await f.connectSaved();
  const row = await f.create();
  await assert.rejects(f.send(row.id, { files: [{ path: '/untrusted/local.png' }] }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.maker.sessions.size, 0);
  assert.equal(f.remote.calls.filter(call => call.method === 'turn/start').length, 0);
});

registerSshQueueAdmissionCases(sshTaskFixture);

for (const boundary of ['stored alias', 'hold', 'owner']) {
  test('Host SSH create/send: ' + boundary + ' invalidates a queued turn before remote dispatch', { timeout: 25_000 }, async t => {
    const waiting = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const failed = Promise.withResolvers();
    t.after(() => proceed.resolve());
    const f = await sshTaskFixture(t, { beforeDispatch() { waiting.resolve(); return proceed.promise; } });
    const row = await (async () => { await f.connectSaved(); return f.create(); })();
    const session = f.maker;
    const original = session.createSession;
    t.mock.method(session, 'createSession', async opts => {
      const live = await original(opts);
      const send = live.send;
      live.send = async (...args) => {
        try { return await send(...args); }
        catch (error) { failed.resolve(error); throw error; }
      };
      return live;
    });
    await f.send(row.id);
    await waiting.promise;
    if (boundary === 'stored alias') {
      f.taskOptions.db.prepare('update sessions set remote_host_id = ? where id = ?').run('other', row.id);
    } else if (boundary === 'hold') {
      f.hold();
      f.releaseHold();
    } else {
      f.switchOwner();
      f.switchOwner(OWNER.dataOwnerId);
    }
    proceed.resolve();
    const error = await Promise.race([
      failed.promise, f.sent.then(() => assert.fail('stale turn was dispatched')),
    ]);
    assert.equal(error.code, boundary === 'owner' ? 'OWNER_CHANGED' : 'PRECONDITION_FAILED');
    assert.equal(f.remote.calls.filter(call => call.method === 'turn/start').length, 0);
    assert.equal(f.connects.length, 1);
  });
}


function workerSessionCreator(f, runInsert) {
  const { db } = f.taskOptions;
  const proxy = createDrizzleProxy({
    async send(op, { sql, params }) {
      const statement = db.prepare(sql);
      if (op === 'run') return runInsert(() => statement.run(...params));
      if (op === 'rawAll') return statement.raw().all(...params);
      throw new Error('Unexpected worker operation: ' + op);
    },
  });
  const { client, userId } = getCurrentDbClientSnapshot();
  setCurrentDbClient({ ...client, drizzle: proxy }, userId);
  setSessionOpeningModelAdmission(async body => body);
  return ({ title = 'original', id = 'worker-proxy-fixture' } = {}) => createUserSession({
    id, title, agentKind: 'codex', model: 'fixture', workspaceKind: 'dialogue', workingDir: f.profileDir,
  }, { userDataDir: f.profileDir, senderId: 0, notifyPluginSessionCreated() {} });
}

test('Host SSH create/send: Desktop worker creation waits for the insert receipt', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  const create = workerSessionCreator(f, async run => {
    const result = run();
    started.resolve();
    await released.promise;
    return result;
  });
  const created = create();
  try {
    await started.promise;
    const result = await Promise.race([
      created.then(() => 'completed'),
      new Promise(resolve => setImmediate(() => resolve('pending'))),
    ]);
    assert.equal(result, 'pending');
  } finally {
    released.resolve();
    await created;
  }
});

test('Host SSH create/send: Desktop worker rejects a duplicate ID and keeps the original row', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  const failure = Promise.withResolvers();
  const create = workerSessionCreator(f, run => {
    try { return run(); }
    catch (error) { failure.resolve(error); throw error; }
  });
  const first = await create();
  await assert.rejects(create({ id: first.id, title: 'duplicate' }), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
  assert.equal((await failure.promise).code, 'SQLITE_CONSTRAINT_PRIMARYKEY');
  assert.equal(f.taskOptions.db.prepare('select title from sessions where id = ?').get(first.id).title, 'original');
});

test('Host SSH create/send: Desktop worker surfaces a failed insert', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  const rejected = new Error('fixture worker insert failed');
  const create = workerSessionCreator(f, () => { throw rejected; });
  await assert.rejects(create(), error => error === rejected);
  assert.deepEqual(f.rows(), []);
});

test('Host SSH create/send: hold after INSERT preserves the creation receipt and the scoped read', { timeout: 25_000 }, async t => {
  const f = await sshTaskFixture(t);
  await f.connectSaved();
  const { db } = f.taskOptions;
  db.function('enter_hold_after_insert', () => { queueMicrotask(() => f.hold()); return 0; });
  db.exec('CREATE TEMP TRIGGER observe_insert AFTER INSERT ON sessions BEGIN SELECT enter_hold_after_insert(); END');
  const row = await f.create();
  assert.deepEqual(f.rows(), [{ id: row.id, remote_host_id: 'fixture', working_dir: SSH_PROJECT }]);
  assert.equal((await f.get(row.id)).id, row.id);
  assert.equal((await f.created).id, row.id);
});

test('Host SSH create/send: another worktree cannot use a saved project grouping key', { timeout: 25_000 }, async t => {
  const otherWorktree = SSH_PROJECT + '/.worktrees/topic';
  const f = await sshTaskFixture(t, { physicalDirectory: otherWorktree });
  await f.connectSaved();
  assert.equal(projectIdentityKey('remote', otherWorktree, 'fixture'), projectIdentityKey('remote', SSH_PROJECT, 'fixture'));
  await assert.rejects(f.create({ workingDir: otherWorktree }), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(f.rows(), []);
  assert.equal(f.events.filter(event => event.type === 'fixture_directory_check').length, 0);
});

test('Host SSH create/send: local send still forwards while SSH runtime is unavailable', { timeout: 25_000 }, async t => {
  const calls = [];
  const f = await sshTaskFixture(t, {
    localEnqueue: async (id, item) => { calls.push({ id, item }); return { accepted: true }; },
  });
  setSessionOpeningModelAdmission(async body => body);
  const local = await createUserSession({
    agentKind: 'codex', model: 'fixture', workspaceKind: 'dialogue', workingDir: f.profileDir,
  }, { userDataDir: f.profileDir, senderId: 0, notifyPluginSessionCreated() {} });
  assert.deepEqual(await f.send(local.id, { text: 'local fixture' }), { accepted: true });
  assert.deepEqual(calls, [{ id: local.id, item: { text: 'local fixture', clientId: 'fixture-input' } }]);
  assert.equal(f.connects.length, 0);
});

test('SSH owner handoff uses the connected pool, real manager producers and the native bindings', { timeout: 20_000 }, async t => {
  const events = [];
  const banners = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const draining = Promise.withResolvers();
  const drained = Promise.withResolvers();
  const active = { remoteHostId: 'fixture', agentKind: 'pi', id: 'live-pi-fixture', isTurnRunning: () => false };
  let admitted = true;
  let blockProbe = false;
  let commands = 0;
  const f = await fixture(t, {
    managementFixture: (profileDir, homeDir) => ({
      homeDir, profileDir, deviceRecord: path.join(profileDir, 'devices.json'),
      controlDisabled: () => false, gateway: () => null, busy: () => false,
      maker: () => ({ listActiveSessions: () => [active], async closeSessionIfCurrent(session) {
        assert.equal(session, active); draining.resolve(); await drained.promise;
      } }),
      publish(channel, event) {
        if (channel.endsWith('upgrade-available') && event.available) {
          events.push(event);
          if (events.length === 2) banners.resolve();
        }
      },
      bundle: { cc: import.meta.filename, pi: import.meta.filename }, logger: { debug() {}, info() {}, warn() {}, error() {} },
    }),
    onRemoteExec(channel, command) {
      commands++;
      const send = stdout => { channel.exit(0); channel.end(stdout); };
      if (command.includes('bash -l -s')) {
        let script = '';
        channel.on('data', data => { script += data; });
        channel.on('end', async () => {
          const pi = script.includes('pi-manager.mjs');
          if (script.includes('MGR_READY')) {
            const version = { managerVersion: 'old-fixture', protocolVersion: pi ? PI_PROTOCOL : CC_PROTOCOL };
            send('NODE_READY 22\nMGR_READY ' + JSON.stringify(version) + '\n');
          } else {
            if (blockProbe) { waiting.resolve(); await resume.promise; }
            if (!channel.destroyed) send('INSTALL_DIR /fixture\nREADY 1\n');
          }
        });
      } else send(command.includes("bash -c 'cat") ? '' : 'ALIVE\n');
    },
  });
  const bindings = closedSshManagementBindings({ getSshRuntime: () => f.sshRuntime });
  const retired = new AbortController();
  const checks = [];
  const ctx = { caller: 'local', owner: OWNER, signal: new AbortController().signal, registerReplyCheck: check => checks.push(check) };
  const invoke = (key, ...args) => bindings['maker:remote-ssh:' + key](args, ctx);
  assert.deepEqual(Object.keys(bindings).sort(), CLOSED_REMOTE_SSH_MANAGEMENT_IPC.map(e => e.channel).sort());
  for (const e of CLOSED_REMOTE_SSH_MANAGEMENT_IPC) {
    assert.ok(e.nativeOnly && !REMOTE_SSH_IPC.some(published => published.channel === e.channel));
    await assert.rejects(async () => bindings[e.channel]([{ id: 'fixture', hostId: 'fixture', agentKind: 'pi', prompt: 'test' }], ctx), /admitted/);
  }
  await f.pinHost();
  await f.pool.connect('fixture');
  f.sshRuntime.takeOwnership({ profile: await fs.realpath(f.profileDir), assertCurrent() { if (!admitted) throw Error('fixture lease retired'); retired.signal.throwIfAborted(); } }, retired.signal);
  const original = f.pool.get('fixture');
  const list = await invoke('list');
  assert.equal(checkHostIpcValue(CLOSED_REMOTE_SSH_MANAGEMENT_IPC[0].result, list), null);
  assert.equal(list.hosts[0].status, 'ready');
  assert.equal((await invoke('reload-config')).hosts[0].config.id, 'fixture');
  assert.equal(f.pool.get('fixture'), original);
  await banners.promise;
  assert.deepEqual(invoke('cc-mgr-list-pending-upgrades').pending.map(x => x.agent).sort(), ['cc', 'pi']);
  invoke('cc-mgr-dismiss-pending-upgrade', { hostId: 'fixture', agent: 'pi' });
  assert.deepEqual(invoke('cc-mgr-list-pending-upgrades').pending.map(x => x.agent), ['cc']);
  const probed = await invoke('probe-agent', { id: 'fixture', agentKind: 'codex' });
  assert.equal(checkHostIpcValue(CLOSED_REMOTE_SSH_MANAGEMENT_IPC[2].result, probed), null);
  const response = await invoke('run-agent-one-shot', { id: 'fixture', agentKind: 'codex', prompt: 'fixture' });
  assert.equal(response.result.stdout.trim(), 'ALIVE');
  assert.equal(checkHostIpcValue(CLOSED_REMOTE_SSH_MANAGEMENT_IPC[3].result, response), null);
  assert.deepEqual(await invoke('uninstall-agent', { id: 'fixture', agentKind: 'codex' }), { ok: true });
  blockProbe = true;
  const controller = new AbortController();
  const pending = bindings['maker:remote-ssh:probe-agent']([{ id: 'fixture', agentKind: 'codex' }], { ...ctx, signal: controller.signal });
  await waiting.promise;
  controller.abort();
  resume.resolve();
  await assert.rejects(pending);
  const upgrade = invoke('cc-mgr-force-upgrade', { hostId: 'fixture', agent: 'pi' });
  await draining.promise;
  try {
    await assert.rejects(async () => invoke('uninstall-agent', { id: 'fixture', agentKind: 'codex' }), /already in progress/);
    admitted = false;
    assert.throws(() => invoke('cc-mgr-list-pending-upgrades'), /fixture lease retired/);
    const beforeRetire = commands;
    drained.resolve();
    await assert.rejects(upgrade, /fixture lease retired/);
    assert.equal(commands, beforeRetire);
  } finally {
    retired.abort();
    drained.resolve();
    await upgrade.catch(() => {});
  }
  assert.ok(checks.length && checks.every(check => !check()));
  assert.throws(() => invoke('cc-mgr-list-pending-upgrades'));
});
