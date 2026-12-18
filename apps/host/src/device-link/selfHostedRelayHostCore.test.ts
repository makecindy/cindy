import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createRelaySigningKey, issueRelayDeviceCert } from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import {
  createDeviceCredential,
  initializeRelay,
  startRelayServer,
  type RelayServerHandle,
} from '../../../../packages/device-link-relay/src/index.ts';
import { createRelayHostRunner } from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import { assembleHostRelayHost } from '../assembly/self-hosted-relay-host.js';
import { createHostRelayHost, RelayHostNotInitialized, relayHostDataDir, relayHostLockFile } from './selfHostedRelayHostCore.js';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHILD = path.join(HOST_ROOT, 'src/test-support/self-hosted-relay-host-child.ts');

async function profile(t: TestContext) {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-runner-'));
  t.after(() => fs.promises.rm(profileDir, { recursive: true, force: true }));
  return profileDir;
}

async function setUpRelay(profileDir: string, owner: string) {
  const ownerKey = createRelaySigningKey(crypto);
  const relayId = randomUUID();
  await initializeRelay({
    dataDir: relayHostDataDir(profileDir, owner), name: 'Synthetic relay', ownerUserId: 'user-synthetic',
    ownerDeviceId: 'synthetic-desktop', ownerDeviceName: 'Synthetic Mac', ownerCredentialHash: createDeviceCredential().credentialHash,
    relayId, ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(crypto, ownerKey.seed, { relayId, deviceId: 'synthetic-desktop', publicKey: ownerKey.publicKey,
      role: 'owner', issuedAt: 1 }),
  });
  return relayId;
}

async function relayInfo(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/device-link/relay/info`);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ relayId: string; name: string }>;
}

async function refused(port: number) {
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/device-link/relay/info`));
}

function desktop(t: TestContext, profileDir: string, owner: string, mode = 'normal') {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD, profileDir, owner, mode], { cwd: HOST_ROOT }) as ChildProcessWithoutNullStreams;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<{ event: string; resolve: (value: Record<string, unknown>) => void }> = [];
  readline.createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line) as Record<string, unknown>;
    events.push(event);
    for (const waiter of waiters.splice(0)) {
      if (waiter.event === event.event) waiter.resolve(event);
      else waiters.push(waiter);
    }
  });
  const next = (event: string) => {
    const seen = events.find(item => item.event === event);
    if (seen) return Promise.resolve(seen);
    return Promise.race([
      new Promise<Record<string, unknown>>(resolve => waiters.push({ event, resolve })),
      once(child, 'exit').then(() => { throw new Error(`Desktop stand-in exited before ${event}: ${stderr}`); }),
    ]);
  };
  return {
    child,
    events,
    next,
    send: (line: string) => child.stdin.write(line + '\n'),
    async kill() {
      child.kill('SIGKILL');
      await once(child, 'exit');
    },
  };
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function lockAvailable(file: string) {
  const probe = createSqliteExclusiveFileLock(file, name => new Database(name, { timeout: 0 }));
  const free = probe.tryAcquire();
  probe.release();
  return free;
}

test('Host stays out while Desktop runs the relay and takes over only after Desktop confirms its stop', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-a';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner);
  const { port: deskPort } = await desk.next('running') as { port: number };
  assert.equal((await relayInfo(deskPort)).relayId, relayId);

  const host = assembleHostRelayHost({ profileDir, owner });
  t.after(() => host.stop());
  assert.deepEqual(await host.start({ port: 0 }), { status: 'busy' });
  assert.deepEqual(host.state(), { status: 'idle' });
  assert.equal(host.holdsLock(), false);
  assert.equal(host.server(), null);
  assert.equal((await relayInfo(deskPort)).relayId, relayId);

  desk.send('stop');
  assert.deepEqual(await desk.next('stopped'), { event: 'stopped', result: 'stopped', holdsLock: false });
  await refused(deskPort);

  const started = await host.start({ port: 0 });
  assert.equal(started.status, 'running');
  const hostPort = host.server()!.port;
  assert.equal((await relayInfo(hostPort)).relayId, relayId);
  assert.equal(host.holdsLock(), true);

  const second = desktop(t, profileDir, owner);
  assert.deepEqual(await second.next('busy'), { event: 'busy' });
  assert.equal((await relayInfo(hostPort)).relayId, relayId);

  assert.equal(await host.stop(), 'stopped');
  assert.equal(host.holdsLock(), false);
  await refused(hostPort);
  assert.equal(lockAvailable(host.lockFile), true);
});

test('an unconfirmed Desktop stop keeps Host out until the Desktop process has exited', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-b';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner, 'hang-close');
  const { port: deskPort } = await desk.next('running') as { port: number };
  desk.send('stop');
  await desk.next('stopping');
  const host = assembleHostRelayHost({ profileDir, owner });
  t.after(() => host.stop());
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await host.start({ port: 0 }), { status: 'busy' });
    assert.equal((await relayInfo(deskPort)).relayId, relayId);
  }
  assert.equal(desk.events.some(event => event.event === 'stopped'), false);
  await desk.kill();
  await refused(deskPort);
  assert.equal((await host.start({ port: 0 })).status, 'running');
  assert.equal((await relayInfo(host.server()!.port)).relayId, relayId);
});

function gated(profileDir: string, owner: string, overrides: { closeFails?: boolean } = {}) {
  const launches: Array<{ release: () => void; server?: RelayServerHandle }> = [];
  const servers: RelayServerHandle[] = [];
  let gate = false;
  let closeGate: PromiseWithResolvers<void> | null = null;
  const host = createHostRelayHost<RelayServerHandle>({
    profileDir,
    owner,
    lock(file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      return createSqliteExclusiveFileLock(file, name => new Database(name, { timeout: 0 }));
    },
    isInitialized: dataDir => fs.existsSync(path.join(dataDir, 'relay-state.json')),
    async startServer(options) {
      const entry: { release: () => void; server?: RelayServerHandle } = { release: () => {} };
      launches.push(entry);
      if (gate) await new Promise<void>(resolve => { entry.release = resolve; });
      const server = await startRelayServer(options);
      servers.push(server);
      entry.server = server;
      return {
        get relayId() { return server.relayId; },
        get localUrl() { return server.localUrl; },
        get port() { return server.port; },
        updateTls: tls => server.updateTls(tls),
        async close(closeOptions) {
          if (closeGate) await closeGate.promise;
          if (overrides.closeFails) throw new Error('close was not confirmed');
          await server.close(closeOptions);
        },
      };
    },
  });
  return {
    host,
    launches,
    servers,
    gate(value: boolean) { gate = value; },
    holdClose() { closeGate = Promise.withResolvers<void>(); return closeGate; },
    async closeAll() { await Promise.all(servers.map(server => server.close().catch(() => {}))); },
  };
}

test('a start that finishes after a stop is closed and never becomes the running relay', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-c';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner);
  t.after(() => g.closeAll());
  g.gate(true);
  const starting = g.host.start({ port: 0 });
  while (g.launches.length === 0) await new Promise(resolve => setImmediate(resolve));
  assert.equal(g.host.state().status, 'starting');
  const stopping = g.host.stop();
  g.launches[0]!.release();
  assert.deepEqual(await starting, { status: 'superseded' });
  assert.equal(await stopping, 'idle');
  await refused(g.servers[0]!.port);
  assert.deepEqual(g.host.state(), { status: 'idle' });
  assert.equal(g.host.holdsLock(), false);

  const other = assembleHostRelayHost({ profileDir, owner });
  t.after(() => other.stop());
  assert.equal((await other.start({ port: 0 })).status, 'running');
  assert.equal((await relayInfo(other.server()!.port)).relayId, relayId);
});

test('a late start never replaces the newer start that superseded it', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-d';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner);
  t.after(() => g.closeAll());
  t.after(() => g.host.stop());
  g.gate(true);
  const first = g.host.start({ port: 0 });
  while (g.launches.length === 0) await new Promise(resolve => setImmediate(resolve));
  g.gate(false);
  const second = g.host.start({ port: await freePort() });
  g.launches[0]!.release();
  assert.deepEqual(await first, { status: 'superseded' });
  const next = await second;
  assert.equal(next.status, 'running');
  assert.equal(g.launches.length, 2);
  await refused(g.servers[0]!.port);
  assert.equal(g.host.server()!.port, g.servers[1]!.port);
  assert.equal((await relayInfo(g.host.server()!.port)).relayId, relayId);
  assert.equal(g.host.state().status, 'running');
  assert.equal(g.host.holdsLock(), true);
});

test('a repeated stop returns at once but the lock is released only when the close is confirmed', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-e';
  await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner);
  t.after(() => g.closeAll());
  assert.equal((await g.host.start({ port: 0 })).status, 'running');
  const closing = g.holdClose();
  const first = g.host.stop();
  assert.equal(await g.host.stop(), 'idle');
  const other = assembleHostRelayHost({ profileDir, owner });
  t.after(() => other.stop());
  assert.deepEqual(await other.start({ port: 0 }), { status: 'busy' });
  assert.equal(g.host.holdsLock(), true);
  closing.resolve();
  assert.equal(await first, 'stopped');
  assert.equal(g.host.holdsLock(), false);
  assert.equal((await other.start({ port: 0 })).status, 'running');
});

test('a stop that is never confirmed keeps the relay data locked and refuses every later start', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-f';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner, { closeFails: true });
  t.after(() => g.closeAll());
  assert.equal((await g.host.start({ port: 0 })).status, 'running');
  const port = g.host.server()!.port;
  assert.equal(await g.host.stop(), 'unconfirmed');
  assert.deepEqual(g.host.state(), { status: 'stop-unconfirmed' });
  assert.equal(g.host.holdsLock(), true);
  assert.equal((await relayInfo(port)).relayId, relayId);
  assert.deepEqual(await g.host.start({ port: 0 }), { status: 'stop-unconfirmed' });
  const other = assembleHostRelayHost({ profileDir, owner });
  assert.deepEqual(await other.start({ port: 0 }), { status: 'busy' });
  assert.equal(g.launches.length, 1);
});

test('Host never sets up a relay itself: a missing data directory fails without writing relay data', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-g';
  const host = assembleHostRelayHost({ profileDir, owner });
  const result = await host.start({ port: 0 });
  assert.equal(result.status, 'failed');
  assert.ok(result.status === 'failed' && result.error instanceof RelayHostNotInitialized);
  assert.equal(host.holdsLock(), false);
  assert.equal(fs.existsSync(host.dataDir), false);
  assert.equal(host.lockFile, relayHostLockFile(profileDir, owner));
  assert.deepEqual(fs.readdirSync(path.dirname(host.lockFile)), ['host-runner.lock.db']);
  assert.equal(lockAvailable(host.lockFile), true);
  assert.throws(() => assembleHostRelayHost({ profileDir, owner: '' }));
});

test('the shared runner itself closes a late server even when a launch skips its own check', async t => {
  const profileDir = await profile(t);
  const owner = 'synthetic-owner-h';
  const relayId = await setUpRelay(profileDir, owner);
  const lockFile = relayHostLockFile(profileDir, owner);
  const runner = createRelayHostRunner<RelayServerHandle>({
    lock: () => createSqliteExclusiveFileLock(lockFile, name => new Database(name, { timeout: 0 })),
  });
  const started: RelayServerHandle[] = [];
  t.after(() => Promise.all(started.map(server => server.close().catch(() => {}))));
  const release = Promise.withResolvers<void>();
  const late = runner.start('first', async () => {
    await release.promise;
    const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port: 0 });
    started.push(server);
    return server;
  });
  while (runner.state().status !== 'starting') await new Promise(resolve => setImmediate(resolve));
  const successor = runner.start('second', async () => {
    const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port: 0 });
    started.push(server);
    return server;
  });
  release.resolve();
  assert.deepEqual(await late, { status: 'superseded' });
  const next = await successor;
  assert.equal(next.status, 'running');
  assert.equal(started.length, 2);
  await refused(started[0]!.port);
  assert.equal(runner.server(), started[1]);
  assert.equal((await relayInfo(started[1]!.port)).relayId, relayId);
  assert.equal(await runner.stop(), 'stopped');
  assert.equal(lockAvailable(lockFile), true);
});
