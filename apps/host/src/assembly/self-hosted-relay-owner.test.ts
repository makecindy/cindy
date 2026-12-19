import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createRelaySigningKey, issueRelayDeviceCert } from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  createDeviceCredential,
  initializeRelay,
  startRelayServer,
  type RelayServerHandle,
} from '../../../../packages/device-link-relay/src/index.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { readRelayHandover, writeRelayHandover } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import {
  createHostRelayHost,
  relayHandoverFile,
  relayHostDataDir,
  relayHostLockFile,
} from '../device-link/selfHostedRelayHostCore.js';
import { createRequestDocumentRegistry } from './request-document.js';
import { assembleHostRelayOwner } from './self-hosted-relay-owner.js';
import type { HostRelayPush } from '../device-link/selfHostedRelayStateCore.js';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FETCH_MS = 30_000;
const CHILD_MS = 30_000;
const profiles: string[] = [];
const lockHandles = new Set<Database.Database>();

after(async () => {
  for (const handle of lockHandles) if (handle.open) handle.close();
  lockHandles.clear();
  for (const profileDir of profiles.splice(0)) await fs.promises.rm(profileDir, { recursive: true, force: true });
});

function openLockDatabase(file: string) {
  const handle = new Database(file, { timeout: 0 });
  lockHandles.add(handle);
  return handle;
}

async function setUpRelay(owner: string) {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-owner-'));
  profiles.push(profileDir);
  const ownerKey = createRelaySigningKey(crypto);
  const relayId = randomUUID();
  await initializeRelay({
    dataDir: relayHostDataDir(profileDir, owner), name: 'Synthetic relay', ownerUserId: 'user-synthetic',
    ownerDeviceId: 'synthetic-desktop', ownerDeviceName: 'Synthetic Mac', ownerCredentialHash: createDeviceCredential().credentialHash,
    relayId, ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(crypto, ownerKey.seed, { relayId, deviceId: 'synthetic-desktop', publicKey: ownerKey.publicKey,
      role: 'owner', issuedAt: 1 }),
  });
  return { profileDir, relayId };
}

async function serving(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/device-link/relay/info`, { signal: AbortSignal.timeout(FETCH_MS) })
    .catch((error: Error) => error);
  if (response instanceof Error) {
    assert.notEqual(response.name, 'TimeoutError', `the relay neither answered nor refused within ${FETCH_MS} ms`);
    return null;
  }
  assert.equal(response.status, 200);
  return ((await response.json()) as { relayId: string }).relayId;
}

function competingProcess(file: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
    const lock = createSqliteExclusiveFileLock(process.argv[1], name => new Database(name, { timeout: 0 }));
    const acquired = lock.tryAcquire();
    try { console.log(JSON.stringify({ pid: process.pid, acquired })); } finally { lock.release(); }
  `, file], { cwd: HOST_ROOT, timeout: CHILD_MS, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, `the competing process failed (${String(child.stderr).length} bytes of stderr)`);
  const result = JSON.parse(child.stdout) as { pid: number; acquired: boolean };
  assert.notEqual(result.pid, process.pid);
  return result.acquired;
}

function released(profileDir: string, owner: string, handoverId: string) {
  const releasedAt = Date.now();
  writeRelayHandover(relayHandoverFile(profileDir, owner), { version: 1, handoverId, owner, phase: 'released',
    desktopInstance: 'synthetic-desktop', hostInstance: null, updatedAt: releasedAt });
  return { status: 'released' as const, handoverId, owner, lockFile: relayHostLockFile(profileDir, owner), releasedAt };
}

function phase(profileDir: string, owner: string) {
  const read = readRelayHandover(relayHandoverFile(profileDir, owner));
  return read.status === 'record' ? `${read.record.phase}:${read.record.handoverId}` : read.status;
}

async function rejects(promise: Promise<unknown> | (() => unknown), code: string) {
  await assert.rejects(async () => (typeof promise === 'function' ? promise() : promise), (error: { code?: string }) => error.code === code);
}

function harness(t: TestContext, profileDir: string, owner: string, options: { realHost?: boolean } = {}) {
  const session = { owner: { dataOwnerId: owner, ownerGeneration: 1 } as HostIpcOwnerStamp, boundary: false, hold: 1, held: false,
    deviceLink: true, onSettingsRead: null as (() => void) | null };
  const registry = createRequestDocumentRegistry();
  const holds = createProfileHoldNotifier();
  const gates = { launch: null as PromiseWithResolvers<void> | null, close: null as PromiseWithResolvers<void> | null,
    closeFails: false, launches: 0, hosts: 0 };
  const servers: RelayServerHandle[] = [];
  const retirements: string[] = [];
  const invalidations = new Set<() => void>();
  const published: HostRelayPush[] = [];
  const relay = assembleHostRelayOwner({
    profileDir,
    readOwnerStamp: () => (session.boundary ? null : session.owner),
    isAppSessionBoundaryPending: () => session.boundary,
    isHeldForDesktop: () => session.held,
    profileHoldGeneration: () => session.hold,
    onHold: holds.subscribe,
    onSessionInvalidated(listener) {
      invalidations.add(listener);
      return () => { invalidations.delete(listener); };
    },
    captureDocument: ctx => registry.capture(ctx, () => (session.boundary ? null : session.owner), { assertCurrent() {} }),
    stateSources: {
      authenticated: () => true,
      deviceLinkSettings: () => (session.onSettingsRead?.(), session.deviceLink ? { agentNetEnabled: false, agentNetOnlyEncrypted: false, agentNetChangedBy: null,
        agentNetRemoved: false } : null),
      publish: event => published.push(event),
      watchFile: () => () => {},
    },
    log: { info: (_message, fields) => retirements.push(String(fields?.reason)), warn() {} },
    ...(options.realHost ? {} : {
      createHost: input => {
        gates.hosts += 1;
        return createHostRelayHost<RelayServerHandle>({
          profileDir,
          owner: input.owner,
          admission: input.admission,
          onRetired: input.onRetired,
          lock(file) {
            fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
            return createSqliteExclusiveFileLock(file, openLockDatabase);
          },
          isInitialized: dataDir => fs.existsSync(path.join(dataDir, 'relay-state.json')),
          async startServer(serverOptions) {
            gates.launches += 1;
            if (gates.launch) await gates.launch.promise;
            const server = await startRelayServer(serverOptions);
            servers.push(server);
            return {
              get relayId() { return server.relayId; },
              get localUrl() { return server.localUrl; },
              get port() { return server.port; },
              updateTls: tls => server.updateTls(tls),
              async close(closeOptions) {
                if (gates.close) await gates.close.promise;
                if (gates.closeFails) throw new Error('synthetic close was not confirmed');
                await server.close(closeOptions);
              },
            };
          },
        });
      },
    }),
  });
  t.after(async () => {
    gates.close?.resolve();
    await relay.dispose();
    await Promise.all(servers.map(server => server.close().catch(() => {})));
  });

  function open(name = 'relay-window', connection = Symbol(name)) {
    const lifetime = new AbortController();
    const registration = { connection, document: name, owner: { ...session.owner }, signal: lifetime.signal };
    let authorized = true;
    const request = (overrides: Partial<HostIpcHandlerContext> = {}) => {
      const ctx = {
        caller: 'local', callerDocument: name, owner: { ...registration.owner }, signal: new AbortController().signal,
        assertCallerAuthorized() { if (!authorized) throw Object.assign(new Error('caller revoked'), { code: 'PERMISSION_DENIED' }); },
        registerReplyCheck() {},
        onReplyFinished() {},
        ...overrides,
      } as unknown as HostIpcHandlerContext;
      registry.bindAuthenticatedRequest(ctx, registration);
      return ctx;
    };
    return { request, connection, close: () => lifetime.abort(), revoke: () => { authorized = false; } };
  }

  const credentials = { relayRecord: async () => { throw new Error('no relay record in this synthetic profile'); } };
  const stateReader = relay.state({
    authenticated: () => true,
    credentialStore: () => credentials,
    deviceLinkSettings: () => ({ agentNetEnabled: false, agentNetOnlyEncrypted: false, agentNetChangedBy: null, agentNetRemoved: false }),
    publish() {},
  });

  return {
    relay,
    session,
    holds,
    gates,
    servers,
    retirements,
    open,
    lockFile: relayHostLockFile(profileDir, owner),
    takeOver: (ctx: HostIpcHandlerContext, proof: ReturnType<typeof released>) => relay.owner.takeOver(ctx, proof, { port: 0 }),
    readState: (window: ReturnType<typeof open>) => stateReader.invoke(window.request(), { type: 'state' }),
    nextGeneration() { session.owner = { ...session.owner, ownerGeneration: session.owner.ownerGeneration + 1 }; },
    invalidateSession() { for (const listener of [...invalidations]) listener(); },
    published,
    credentials,
  };
}

async function settled(done: () => boolean) {
  for (let turn = 0; turn < 5_000 && !done(); turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(done(), true, 'the relay was not handed back');
}

async function launched(h: { gates: { launches: number } }, count: number) {
  while (h.gates.launches < count) await new Promise(resolve => setImmediate(resolve));
}

test('the production assembly starts nothing on its own and serves the relay only for a takeover from the original window', async t => {
  const owner = 'synthetic-owner-assembly';
  const { profileDir, relayId } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner, { realHost: true });
  const window = h.open();
  assert.equal(h.relay.owner.runtime(owner), null);
  assert.deepEqual(h.relay.owner.status(), { status: 'none' });
  await rejects(h.readState(window), 'PRECONDITION_FAILED');
  assert.equal(competingProcess(h.lockFile), true);
  assert.equal(fs.existsSync(relayHandoverFile(profileDir, owner)), false);

  const taken = await h.takeOver(window.request(), released(profileDir, owner, 'first'));
  assert.equal(taken.status, 'running');
  assert.ok(taken.status === 'running');
  assert.equal(await serving(taken.server.port), relayId);
  assert.equal(competingProcess(h.lockFile), false, 'another process wrote the relay data while Host served it');
  const runtime = h.relay.owner.runtime(owner);
  assert.ok(runtime);
  assert.equal(runtime.generation, taken.lease.generation);
  assert.equal(runtime.facts().hostRunning, true);
  assert.equal(runtime.agentNet.active(), false);
  const { state } = await h.readState(window);
  assert.equal(state.host.running, true);
  assert.equal(phase(profileDir, owner), 'host-running:first');

  assert.deepEqual(await h.relay.owner.handBack(window.request(), 'first'), { status: 'returned', handoverId: 'first' });
  assert.equal(await serving(taken.server.port), null);
  assert.equal(runtime.signal.aborted, true);
  assert.equal(h.relay.owner.runtime(owner), null);
  await rejects(h.readState(window), 'PRECONDITION_FAILED');
  assert.equal(competingProcess(h.lockFile), true);
  assert.equal(phase(profileDir, owner), 'returned:first');

  const replay = await h.takeOver(window.request(), { status: 'released', handoverId: 'first', owner,
    lockFile: h.lockFile, releasedAt: Date.now() });
  assert.deepEqual(replay, { status: 'not-released' });
  assert.equal(competingProcess(h.lockFile), true);
  assert.equal(phase(profileDir, owner), 'returned:first');
});

test('a fake window, a remote device, another account or a revoked window never reach the relay', async t => {
  const owner = 'synthetic-owner-refused';
  const { profileDir } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner);
  const proof = released(profileDir, owner, 'refused');
  const window = h.open();
  const fake = { caller: 'local', callerDocument: 'relay-window', owner: { dataOwnerId: owner, ownerGeneration: 1 },
    signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} } as unknown as HostIpcHandlerContext;
  assert.deepEqual(await h.takeOver(fake, proof), { status: 'window-retired' });
  await rejects(() => runDeviceLinkInvokeContext({ controllerDeviceId: 'desk', channel: 'self-hosted-relay:command' },
    () => h.takeOver(window.request(), proof)), 'PERMISSION_DENIED');
  const other = h.open('other-account');
  const stale = other.request({ owner: { dataOwnerId: 'someone-else', ownerGeneration: 1 } } as Partial<HostIpcHandlerContext>);
  await rejects(h.takeOver(stale, proof), 'OWNER_CHANGED');
  window.revoke();
  assert.deepEqual(await h.takeOver(window.request(), proof), { status: 'window-retired' });
  assert.equal(h.gates.launches, 0);
  assert.equal(competingProcess(h.lockFile), true);
  assert.equal(phase(profileDir, owner), 'released:refused');

  const fresh = h.open('fresh-window');
  const taken = await h.takeOver(fresh.request(), proof);
  assert.equal(taken.status, 'running');
});

for (const event of ['window-closed', 'window-revoked', 'owner-generation', 'account-switch', 'boundary', 'hold', 'shutdown'] as const) {
  test(`a running relay is handed back once on ${event}, and only a newly released handover runs again`, async t => {
    const owner = 'synthetic-owner-retire';
    const { profileDir, relayId } = await setUpRelay(owner);
    const h = harness(t, profileDir, owner);
    const window = h.open();
    const taken = await h.takeOver(window.request(), released(profileDir, owner, 'first'));
    assert.ok(taken.status === 'running');
    const runtime = h.relay.owner.runtime(owner);
    assert.ok(runtime);

    if (event === 'window-closed') window.close();
    else if (event === 'window-revoked') {
      window.revoke();
      assert.equal(h.relay.owner.runtime(owner), null);
    } else if (event === 'hold') {
      h.session.held = true;
      h.session.hold += 1;
      h.holds.notify();
    } else if (event === 'shutdown') {
      await h.relay.dispose();
    } else {
      if (event === 'owner-generation') h.nextGeneration();
      else if (event === 'account-switch') h.session.owner = { dataOwnerId: 'synthetic-other-account', ownerGeneration: 1 };
      else h.session.boundary = true;
      if (event === 'boundary') await h.relay.retire();
      else h.invalidateSession();
    }
    await settled(() => runtime.signal.aborted && phase(profileDir, owner) === 'returned:first');
    assert.equal(await serving(taken.server.port), null);
    assert.equal(competingProcess(h.lockFile), true);
    assert.equal(h.relay.owner.runtime(owner), null);

    if (event === 'shutdown') {
      await rejects(h.takeOver(h.open('after').request(), released(profileDir, owner, 'late')), 'PRECONDITION_FAILED');
      h.holds.notify();
      assert.equal(phase(profileDir, owner), 'released:late');
      return;
    }
    if (event === 'account-switch') h.session.owner = { dataOwnerId: owner, ownerGeneration: 2 };
    if (event === 'boundary') { h.session.boundary = false; h.nextGeneration(); }
    if (event === 'hold') {
      await rejects(h.takeOver(window.request(), released(profileDir, owner, 'while-held')), 'PRECONDITION_FAILED');
      h.session.held = false;
      h.holds.notify();
    }
    const reopened = h.open('reopened');
    assert.deepEqual(await h.takeOver(reopened.request(), { status: 'released', handoverId: 'first', owner,
      lockFile: h.lockFile, releasedAt: Date.now() }), { status: 'not-released' });
    const next = await h.takeOver(reopened.request(), released(profileDir, owner, 'next'));
    assert.equal(next.status, 'running');
    assert.ok(next.status === 'running');
    assert.equal(await serving(next.server.port), relayId);
    assert.equal(competingProcess(h.lockFile), false);
    assert.equal((await h.readState(reopened)).state.host.running, true);
  });
}

test('a takeover still starting when the account generation changes is refused, handed back and leaves nothing serving', async t => {
  const owner = 'synthetic-owner-in-flight';
  const { profileDir, relayId } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner);
  const window = h.open();
  h.gates.launch = Promise.withResolvers<void>();
  const taking = h.takeOver(window.request(), released(profileDir, owner, 'in-flight'));
  await launched(h, 1);
  h.nextGeneration();
  const retiring = h.relay.retire();
  h.gates.launch.resolve();
  h.gates.launch = null;
  const taken = await taking;
  assert.equal(taken.status, 'window-retired');
  assert.deepEqual(await retiring, ['idle']);
  await Promise.all(h.servers.map(async server => assert.equal(await serving(server.port), null)));
  assert.equal(phase(profileDir, owner), 'returned:in-flight');
  assert.equal(competingProcess(h.lockFile), true);
  assert.equal(h.relay.owner.runtime(owner), null);

  const next = await h.takeOver(h.open('successor').request(), released(profileDir, owner, 'successor'));
  assert.ok(next.status === 'running');
  assert.equal(await serving(next.server.port), relayId);
  assert.equal(h.gates.hosts, 2);
});

test('an unconfirmed close on retirement keeps the data locked across processes, and a late confirmed close never disturbs the successor', async t => {
  const owner = 'synthetic-owner-unconfirmed';
  const { profileDir, relayId } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner);
  const window = h.open();
  const first = await h.takeOver(window.request(), released(profileDir, owner, 'first'));
  assert.ok(first.status === 'running');

  h.gates.closeFails = true;
  h.nextGeneration();
  assert.deepEqual(await h.relay.retire(), ['unconfirmed']);
  assert.equal(await serving(first.server.port), relayId);
  assert.equal(competingProcess(h.lockFile), false);
  assert.equal(phase(profileDir, owner), 'host-running:first');
  const blocked = await h.takeOver(h.open('blocked').request(), released(profileDir, owner, 'blocked'));
  assert.equal(blocked.status, 'busy');
  assert.equal(await serving(first.server.port), relayId);
  h.gates.closeFails = false;
  await h.servers[0]!.close();
  for (const handle of lockHandles) if (handle.open) handle.close();
  lockHandles.clear();
  assert.equal(competingProcess(h.lockFile), true);

  h.gates.close = Promise.withResolvers<void>();
  const successor = await h.takeOver(h.open('successor').request(), released(profileDir, owner, 'successor'));
  assert.ok(successor.status === 'running');
  h.nextGeneration();
  const late = h.relay.retire();
  const early = await h.takeOver(h.open('early').request(), { status: 'released', handoverId: 'successor', owner,
    lockFile: h.lockFile, releasedAt: Date.now() });
  assert.deepEqual(early, { status: 'busy' });
  assert.equal(phase(profileDir, owner), 'host-running:successor');
  assert.equal(await serving(successor.server.port), relayId);
  assert.equal(competingProcess(h.lockFile), false);
  h.gates.close.resolve();
  h.gates.close = null;
  assert.deepEqual(await late, ['stopped']);
  assert.equal(phase(profileDir, owner), 'returned:successor');
  assert.equal(competingProcess(h.lockFile), true);

  const replaced = await h.takeOver(h.open('replacement').request(), released(profileDir, owner, 'replacement'));
  assert.ok(replaced.status === 'running');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await serving(replaced.server.port), relayId);
  assert.equal(await serving(successor.server.port), null);
  assert.equal(h.relay.owner.runtime(owner)?.facts().hostRunning, true);
  assert.equal(competingProcess(h.lockFile), false);
});

async function turns(count = 50) {
  for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve));
}

test('the state feed publishes once per running takeover, never on its own, and never after handback, a newer generation, a hold or exit', async t => {
  const owner = 'synthetic-owner-feed';
  const { profileDir } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner);
  let current = true;
  const feed = h.relay.bindOwnerRuntime({ credentials: h.credentials, current: () => current });
  const published = () => h.published.map(event => `${event.ownerStamp.ownerGeneration}:${event.payload.host.running}`);
  await turns();
  await feed.settled();
  assert.deepEqual(published(), []);
  assert.equal(h.gates.launches, 0);
  assert.equal(h.relay.owner.retiring(), 0);

  const window = h.open();
  const first = await h.takeOver(window.request(), released(profileDir, owner, 'first'));
  assert.ok(first.status === 'running');
  await turns();
  await feed.settled();
  assert.deepEqual(published(), ['1:true']);
  h.relay.owner.revalidate();
  h.holds.notify();
  await turns();
  await feed.settled();
  assert.deepEqual(published(), ['1:true'], 'the same generation published twice');

  assert.deepEqual(await h.relay.owner.handBack(window.request(), 'first'), { status: 'returned', handoverId: 'first' });
  await turns();
  await feed.settled();
  assert.deepEqual(published(), ['1:true']);

  const second = await h.takeOver(window.request(), released(profileDir, owner, 'second'));
  assert.ok(second.status === 'running');
  h.session.onSettingsRead = () => {
    h.session.onSettingsRead = null;
    h.nextGeneration();
    h.invalidateSession();
  };
  await turns();
  await feed.settled();
  await settled(() => phase(profileDir, owner) === 'returned:second');
  assert.deepEqual(published(), ['1:true'], 'a reply read before the generation changed was still published');

  const reopened = h.open('reopened');
  const third = await h.takeOver(reopened.request(), released(profileDir, owner, 'third'));
  assert.ok(third.status === 'running');
  await turns();
  await feed.settled();
  assert.deepEqual(published(), ['1:true', '2:true']);

  h.session.held = true;
  h.session.hold += 1;
  h.holds.notify();
  await settled(() => phase(profileDir, owner) === 'returned:third');
  await feed.settled();
  assert.deepEqual(published(), ['1:true', '2:true']);
  h.session.held = false;
  h.holds.notify();

  current = false;
  const unowned = await h.takeOver(h.open('unowned').request(), released(profileDir, owner, 'unowned'));
  assert.ok(unowned.status === 'running');
  await turns();
  await feed.settled();
  assert.deepEqual(published(), ['1:true', '2:true'], 'a retired owner runtime still published');
  current = true;
  await h.relay.releaseOwnerRuntime();
  assert.equal(phase(profileDir, owner), 'returned:unowned');
  const orphan = await h.takeOver(h.open('orphan').request(), released(profileDir, owner, 'orphan'));
  assert.ok(orphan.status === 'running');
  await turns();
  await feed.settled();
  assert.deepEqual(published(), ['1:true', '2:true'], 'a released owner runtime still published');
  await h.relay.retire();
  assert.equal(phase(profileDir, owner), 'returned:orphan');

  const recovered = h.relay.bindOwnerRuntime({ credentials: h.credentials, current: () => current });
  const fourth = await h.takeOver(h.open('recovered').request(), released(profileDir, owner, 'fourth'));
  assert.ok(fourth.status === 'running');
  await turns();
  await recovered.settled();
  assert.deepEqual(published(), ['1:true', '2:true', '2:true']);

  await h.relay.dispose();
  await turns();
  await recovered.settled();
  assert.equal(phase(profileDir, owner), 'returned:fourth');
  assert.deepEqual(published(), ['1:true', '2:true', '2:true']);
  feed.stop();
  recovered.stop();
});

test('only the original window document can hand the relay back: another window, a navigated page or a wrong ID never stop it', async t => {
  const owner = 'synthetic-owner-handback-origin';
  const { profileDir, relayId } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner);
  const a = h.open('window-a');
  const first = await h.takeOver(a.request(), released(profileDir, owner, 'first'));
  assert.ok(first.status === 'running');

  const b = h.open('window-b');
  assert.deepEqual(await h.relay.owner.handBack(b.request(), 'first'), { status: 'not-found' });
  const lookalike = h.open('window-a');
  assert.deepEqual(await h.relay.owner.handBack(lookalike.request(), 'first'), { status: 'not-found' });
  const navigated = h.open('window-a-next', a.connection);
  assert.deepEqual(await h.relay.owner.handBack(navigated.request(), 'first'), { status: 'not-found' });
  assert.deepEqual(await h.relay.owner.handBack(a.request(), 'another-id'), { status: 'not-found' });
  await turns();
  assert.equal(first.lease.signal.aborted, false);
  assert.equal(await serving(first.server.port), relayId);
  assert.equal(phase(profileDir, owner), 'host-running:first');
  assert.equal(competingProcess(h.lockFile), false);
  assert.ok(h.relay.owner.runtime(owner));

  a.close();
  await settled(() => first.lease.signal.aborted && phase(profileDir, owner) === 'returned:first');
  assert.equal(await serving(first.server.port), null);
  assert.equal(competingProcess(h.lockFile), true);
});

test('a hand-back with a wrong ID or from another window while a takeover is starting never cancels it', async t => {
  const owner = 'synthetic-owner-handback-inflight';
  const { profileDir, relayId } = await setUpRelay(owner);
  const h = harness(t, profileDir, owner);
  const a = h.open('window-a');
  const b = h.open('window-b');
  h.gates.launch = Promise.withResolvers<void>();
  const taking = h.takeOver(a.request(), released(profileDir, owner, 'first'));
  await launched(h, 1);
  assert.deepEqual(await h.relay.owner.handBack(a.request(), 'wrong-id'), { status: 'not-found' });
  assert.deepEqual(await h.relay.owner.handBack(b.request(), 'first'), { status: 'not-found' });
  h.gates.launch.resolve();
  h.gates.launch = null;
  const first = await taking;
  assert.equal(first.status, 'running');
  assert.ok(first.status === 'running');
  assert.equal(await serving(first.server.port), relayId);
  assert.equal(phase(profileDir, owner), 'host-running:first');
  assert.deepEqual(await h.relay.owner.handBack(a.request(), 'first'), { status: 'returned', handoverId: 'first' });
  assert.equal(await serving(first.server.port), null);
});
