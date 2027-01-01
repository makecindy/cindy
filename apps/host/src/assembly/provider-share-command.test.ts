import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { providerShareGuestPeer } from '@cindy/device-link';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { recordPluginHarnessActivity } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { providerShareAgentDeviceId } from '../../../desktop/src/main/device-link/providerShareGuestCore.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { PROVIDER_SHARE_COMMAND_ACTIONS } from '../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.ts';
import type { ProviderGroupSharePorts } from '../agent/wave4/providerGroup/hostRuntimeCore.ts';
import { providerShareLocalRoute } from '../agent/wave4/providerShareCommandRoutesCore.ts';
import { createShareQuotaInputs } from '../agent/wave4/providerShareQuotaInputsCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.ts';
import { createHostGroupStorage } from './provider-group-storage.ts';
import { createHostProviderShareCommand, type HostProviderShareCommandDeps } from './provider-share-command.ts';

const deviceId = 'host-command-device';
const joined = '2026-12-01T00:00:00.000Z';
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const ownedRow = {
  shareId: 'share-a', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: deviceId, createdAt: joined,
  members: [{ ...person, memberId: 'member-a', status: 'active', joinedAt: joined }], requests: [],
};
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };
const changed = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /scope changed/.test(error.message ?? '');
const held = (error: { code?: string; message?: string }) => error.code === 'PRECONDITION_FAILED' && /no longer available/.test(error.message ?? '');

let counter = 0;
function setup(t: TestContext, overrides: Partial<HostProviderShareCommandDeps> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-command-'));
  const owner = 'share-command-owner-' + ++counter;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', owner, true);
  const state = { connected: true, authenticated: true, held: false, hold: 0, boundary: false, policy: 0, revoked: false, online: true };
  const calls: string[] = [];
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    calls.push((request.method ?? 'GET') + ' ' + new URL(url).pathname);
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (url.endsWith('/members/member-a/pause')) return Response.json({ memberId: 'member-a', status: 'paused' });
    if (request.method && request.method !== 'GET') throw new Error('Unexpected request ' + url);
    return Response.json({ shares: [ownedRow] });
  });
  const lease = { profile: 'p1', assertCurrent() { if (state.revoked) throw Object.assign(new Error('lease'), { code: 'WRITE_LEASE_LOST' }); } };
  const deps: HostProviderShareCommandDeps = {
    lifecycle: {
      userDataDir: root, connected: () => state.connected,
      effects: {
        activeControllers: () => [],
        async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {},
        async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked(_roster, check) { check(); },
        async withWriter(work) { await work(() => undefined); },
      },
      onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
      onMembershipChange: () => () => undefined,
      lists: {
        serverApi: createHostServerApi({ token: () => 'synthetic-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
        endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
        ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
        shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global',
        isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary,
        isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => state.policy,
      },
      owned: { selfDeviceId: () => deviceId, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
      directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
    },
    authority: { lease: () => lease, leaseProfile: () => 'p1' },
    quota: { quota: { result: async providerId => ({ providerId }) as never, accounts: async () => [] } },
    relay: {
      online: () => state.online,
      onChanged(listener) { relayListeners.add(listener); return () => { relayListeners.delete(listener); }; },
    },
    ...overrides,
  } as HostProviderShareCommandDeps;
  const command = createHostProviderShareCommand(deps);
  const notify = () => { for (const listener of boundaries) listener(); };
  const relay = (online: boolean) => { state.online = online; for (const listener of [...relayListeners]) listener(); };
  t.after(async () => {
    await command.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { command, state, calls, notify, relay, deps, relayListeners };
}

async function quota(command: ReturnType<typeof setup>['command']) {
  const port = command.local(registration, 'quota-account');
  assert.ok(port);
  const prepared = await port.prepare({ action: 'quota-account', providerId: 'anthropic' }, scope);
  assert.ok('result' in prepared);
  return { port, result: prepared.result };
}

test('the share command composition is loaded only by the activation, and its contract is not registered', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-command|createHostProviderShareCommand/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  const typeOnly: Record<string, string> = {
    [path.join('assembly', 'provider-share-local-ports.ts')]: "import type { wireHostShares } from './provider-share-command.js';",
    [path.join('assembly', 'provider-share-local-domain.ts')]: "import type { HostProviderShareCommand, wireHostShares } from './provider-share-command.js';",
    [path.join('assembly', 'provider-share-deletion.ts')]: "import type { HostProviderShareCommand } from './provider-share-command.js';",
    [path.join('assembly', 'provider-share-session-hooks.ts')]: "import type { HostProviderShareCommand, HostProviderShareCommandDeps } from './provider-share-command.js';",
  };
  assert.deepEqual(users.sort(), [...['provider-share-activation.ts', 'provider-share-command.ts'].map(file => path.join('assembly', file)), ...Object.keys(typeOnly)].sort());
  for (const [file, line] of Object.entries(typeOnly)) {
    assert.deepEqual(fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/).filter(row => /provider-share-command|createHostProviderShareCommand/.test(row)), [line]);
  }
  assert.equal(findHostIpcEntry('provider-share:command'), undefined);
  const cores = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /providerShare(?:CommandRoutes|WriteAuthority|AvailabilityGate)Core/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(cores.sort(), [
    path.join('assembly', 'provider-share-command.ts'),
    path.join('assembly', 'provider-share-executor-proof.ts'),
  ]);
});

test('one owner generation feeds the access port, the group view and every local port through one write authority', async t => {
  const f = setup(t);
  await f.command.start();
  assert.deepEqual(f.command.group.ownedShares()?.map(share => share.shareId), ['share-a']);
  assert.ok(f.command.lifecycle.runtimeKey());
  assert.equal(f.command.authority.current(), true);
  assert.deepEqual((await quota(f.command)).result, { providerId: 'anthropic' });
  const received = f.command.group.receivedShares();
  assert.ok(received);
  received.list();
  const owner = f.command.owner.capture();
  owner();
  const { port } = await quota(f.command);
  f.state.hold++;
  assert.equal(f.command.lifecycle.live(), null);
  assert.throws(owner, changed);
  assert.throws(() => port.assertCurrent(), changed);
  assert.throws(() => received.list(), changed);
  assert.equal(received.state(), 'unavailable');
  assert.equal(f.command.group.receivedShares(), null);
  assert.equal(f.command.group.ownedShares(), null);
  assert.ok(f.calls.includes('GET /api/device-link/provider-shares'));
  assert.ok(f.calls.includes('GET /api/device-link/provider-shares/received'));
});

test('the group ports are what the provider group runtime reads, and follow the owner generation', async t => {
  const f = setup(t);
  const ports: ProviderGroupSharePorts = f.command.group;
  let changes = 0;
  const off = ports.onReceivedChanged(() => { changes++; });
  assert.equal(ports.receivedShares(), null);
  assert.equal(ports.shareDirectory(), null);
  await f.command.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(changes > 0);
  const received = ports.receivedShares();
  assert.ok(received);
  assert.equal(typeof received.requests().refresh, 'function');
  assert.ok(ports.shareDirectory());
  const before = changes;
  f.state.connected = false;
  f.notify();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(changes > before);
  assert.equal(ports.receivedShares(), null);
  assert.equal(ports.shareDirectory(), null);
  assert.equal(received.state(), 'unavailable');
  off();
});

test('a local operation admitted in one share runtime is refused after the runtime is replaced, even with the same lease and hold', async t => {
  const decided: string[] = [];
  const f = setup(t, { reshare: {
    reshares: { decide: async (id, decision) => { decided.push(`${id}:${decision}`); return { ok: true } as never; } },
    abortRuns: async () => undefined,
  } });
  await f.command.start();
  const before = f.command.lifecycle.runtimeKey();
  const port = f.command.local(registration, 'reshare-decide');
  assert.ok(port);
  const prepared = await port.prepare({ action: 'reshare-decide', id: 'r1', decision: 'reject' }, scope);
  assert.ok('commit' in prepared);
  const { port: read } = await quota(f.command);
  read.assertCurrent();
  f.state.connected = false;
  f.notify();
  f.state.connected = true;
  f.notify();
  await f.command.lifecycle.refresh();
  assert.ok(f.command.lifecycle.runtimeKey());
  assert.notEqual(f.command.lifecycle.runtimeKey(), before);
  assert.equal(f.command.authority.current(), true);
  await assert.rejects(prepared.commit(() => undefined), changed);
  assert.deepEqual(decided, []);
  assert.throws(() => port.assertCurrent(), changed);
  assert.throws(() => read.assertCurrent(), changed);
  const fresh = f.command.local(registration, 'reshare-decide');
  assert.ok(fresh);
  fresh.assertCurrent();
});

test('a new owner generation does not revive grants captured in the previous one', async t => {
  const f = setup(t);
  await f.command.start();
  const owner = f.command.owner.capture();
  f.state.connected = false;
  f.notify();
  assert.throws(owner, changed);
  f.state.connected = true;
  f.notify();
  await f.command.lifecycle.refresh();
  assert.ok(f.command.lifecycle.live());
  f.command.owner.capture()();
  assert.throws(owner, changed);
});

test('the write authority reports a lost lease and a hold through every composed port', async t => {
  const f = setup(t);
  await f.command.start();
  const owner = f.command.owner.capture();
  f.state.revoked = true;
  assert.throws(owner, (error: { code?: string }) => error.code === 'WRITE_LEASE_LOST');
  assert.throws(() => f.command.owner.assertCurrent(), (error: { code?: string }) => error.code === 'WRITE_LEASE_LOST');
  f.state.revoked = false;
  const grant = f.command.authority.capture();
  f.state.held = true;
  f.notify();
  assert.equal(f.command.lifecycle.live(), null);
  assert.throws(() => f.command.owner.assertCurrent(), held);
  assert.throws(() => f.command.owner.capture(), held);
  assert.throws(() => grant.deliver(), held);
  assert.throws(() => grant.check(), held);
  assert.equal(f.command.authority.current(), false);
});

test('only the provided routes answer', t => {
  const f = setup(t);
  assert.deepEqual([...f.command.routes], ['quota']);
  for (const action of ['insights', 'received', 'approve', 'set-member', 'get-visibility', 'get-owner-token-limit']) {
    assert.equal(f.command.local(registration, action), undefined, action);
  }
});

test('the guest read route reads the same received shares and stops with the owner generation', async t => {
  const f = setup(t, { guestRead: {} });
  assert.deepEqual([...f.command.routes], ['quota', 'guest-read']);
  const read = async () => {
    const port = f.command.local(registration, 'received');
    assert.ok(port);
    return port.prepare({ action: 'received' }, scope);
  };
  await assert.rejects(read(), changed, 'without a live share runtime there is no grant to pin');
  await f.command.start();
  await new Promise(resolve => setImmediate(resolve));
  const prepared = await read();
  assert.ok('result' in prepared);
  assert.deepEqual(prepared.result, f.command.group.receivedShares()?.list());
  const port = f.command.local(registration, 'retry-model-catalog');
  assert.ok(port);
  f.state.revoked = true;
  await assert.rejects(port.prepare({ action: 'retry-model-catalog', agentDeviceId: providerShareAgentDeviceId('share-x') }, scope),
    (error: { code?: string }) => error.code === 'WRITE_LEASE_LOST');
  f.state.revoked = false;
  f.state.held = true;
  f.notify();
  await assert.rejects(read(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.throws(() => port.assertCurrent(), held);
});

const legacyNet = (route: (shareId: string) => unknown = () => null) => ({
  active: () => false, allowsLegacy: () => true, selectedRoute: () => null, alias: () => null, route,
});

test('with every port provided, each local action is answered and every port follows the one write authority', async t => {
  const f = setup(t, {
    agentNet: legacyNet(),
    ownerView: {},
    ownerWrite: { authEndpoint: () => PARITY_ENDPOINT, deviceId: () => deviceId },
    policy: {
      remoteModelAccess: { read: () => ({}) as never, set: async () => undefined, setTokenLimit: async () => undefined } as never,
      pluginEngines: () => [],
    },
    guestRequest: { authApiBaseUrl: () => PARITY_ENDPOINT },
    reshare: {},
    custody: {
      isOrgMember: () => true,
      authEndpoint: () => PARITY_ENDPOINT,
      serverApi: (async () => ({})) as never,
      readiness: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => false,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
      },
      deviceName: () => 'TestHost',
      resolveConsoleUrl: async () => null,
      ownedChanged: () => undefined,
    },
    guestRead: {},
  });
  assert.deepEqual([...f.command.routes].sort(), ['custody', 'guest-read', 'guest-request', 'owner-view', 'owner-write', 'policy', 'quota', 'reshare']);
  const ports = PROVIDER_SHARE_COMMAND_ACTIONS.flatMap(action => {
    const port = f.command.local(registration, action);
    assert.equal(port !== undefined, providerShareLocalRoute(action) !== undefined, action);
    return port ? [[action, port] as const] : [];
  });
  assert.equal(ports.length, PROVIDER_SHARE_COMMAND_ACTIONS.filter(action => providerShareLocalRoute(action)).length);
  await f.command.start();
  for (const [action, port] of ports) port.assertCurrent();
  f.state.revoked = true;
  for (const [action, port] of ports) {
    assert.throws(() => port.assertCurrent(), (error: { code?: string }) => error.code === 'WRITE_LEASE_LOST', action);
  }
  f.state.revoked = false;
  f.state.held = true;
  f.notify();
  for (const [action, port] of ports) assert.throws(() => port.assertCurrent(), held, action);
});

test('without the guest request port there is no remote receive port', t => {
  assert.equal(setup(t).command.guestReceive, null);
});

test('the remote receive port pins the same write authority as the local guest commands', async t => {
  const f = setup(t, { guestRequest: { authApiBaseUrl: () => PARITY_ENDPOINT } });
  const port = f.command.guestReceive;
  assert.ok(port);
  const status = () => port.receive('phone-device', { action: 'receive-share', operation: 'status', requestId: 'r1' }, () => undefined);
  await assert.rejects(status(), changed, 'without a live share runtime there is no grant to pin');
  await f.command.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await status(), { status: 'unknown' });
  f.state.revoked = true;
  await assert.rejects(status(), (error: { code?: string }) => error.code === 'WRITE_LEASE_LOST');
  f.state.revoked = false;
  assert.deepEqual(await status(), { status: 'unknown' });
  f.state.held = true;
  f.notify();
  await assert.rejects(status(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.ok(!f.calls.some(call => call.startsWith('POST ')));
});

test('the G1 list source is where the live owner generation listed the row', async t => {
  const f = setup(t, { agentNet: legacyNet(), availability: {
    deviceId: () => deviceId, publish: async () => undefined, resetPublishBackoff: () => undefined, resetUsageBackoff: () => undefined,
    warn: () => undefined, timers: { setInterval: () => 1, clearInterval: () => undefined, setTimeout: () => 1, clearTimeout: () => undefined },
    evidence: { executorProof: () => 'legacy' },
  } });
  assert.equal(f.command.lifecycle.listSource('share-a'), 'unknown');
  assert.equal(f.command.availability.gate.blocked('share-a'), 'list');
  await f.command.start();
  assert.equal(f.command.lifecycle.listSource('share-a'), 'legacy');
  assert.equal(f.command.lifecycle.listSource('share-x'), 'unknown');
  assert.equal(f.command.availability.gate.blocked('share-a'), null);
  assert.equal(f.command.availability.gate.blocked('share-x'), 'list');
  f.state.hold++;
  assert.equal(f.command.lifecycle.listSource('share-a'), 'unknown');
  assert.equal(f.command.availability.gate.blocked('share-a'), 'list');
});

test('a share hosted on a local Agent-Net route keeps its unaliased member writes and legacy availability off the server', async t => {
  let hosted = true;
  const published: string[] = [];
  const f = setup(t, {
    agentNet: legacyNet(shareId => hosted && shareId === 'share-a' ? { resourceId: shareId } : null),
    ownerWrite: { authEndpoint: () => PARITY_ENDPOINT, deviceId: () => deviceId },
    availability: {
      deviceId: () => deviceId, publish: async rows => { published.push(rows.map(row => row.shareId).join(',')); },
      resetPublishBackoff: () => undefined, resetUsageBackoff: () => undefined, warn: () => undefined,
      timers: { setInterval: () => 1, clearInterval: () => undefined, setTimeout: () => 1, clearTimeout: () => undefined },
      evidence: { executorProof: () => 'legacy' },
    },
  });
  await f.command.start();
  const pause = async () => {
    const port = f.command.local(registration, 'set-member');
    assert.ok(port);
    const prepared = await port.prepare({ action: 'set-member', memberId: 'member-a', status: 'pause' }, scope);
    assert.ok('commit' in prepared);
    return prepared.commit(() => undefined);
  };
  const writes = () => f.calls.filter(call => !call.startsWith('GET'));
  await assert.rejects(pause(), (error: { code?: string }) => error.code === 'UNSUPPORTED_CAPABILITY');
  assert.deepEqual(writes(), []);
  assert.equal(f.command.availability.gate.blocked('share-a'), 'route');
  assert.equal(f.command.availability.start(), true);
  await f.command.availability.idle();
  assert.equal(published.some(row => row.includes('share-a')), false);
  assert.ok(f.command.availability.unsupported().includes('share-a'));
  hosted = false;
  assert.deepEqual(await pause(), { ok: true });
  assert.deepEqual(writes(), ['POST /api/device-link/provider-shares/members/member-a/pause']);
});

test('an owner write prepared in one generation sends nothing once a hold retires it', async t => {
  const f = setup(t, { agentNet: legacyNet(), ownerWrite: { authEndpoint: () => PARITY_ENDPOINT, deviceId: () => deviceId } });
  await f.command.start();
  const port = f.command.local(registration, 'set-member');
  assert.ok(port);
  const prepared = await port.prepare({ action: 'set-member', memberId: 'member-a', status: 'pause' }, scope);
  assert.ok('commit' in prepared);
  f.state.held = true;
  f.notify();
  await assert.rejects(prepared.commit(() => undefined), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.throws(() => port.assertCurrent(), held);
  assert.deepEqual(f.calls.filter(call => !call.startsWith('GET')), []);
});

test('availability never starts without the G1 route store and executor proof, and stops with the command', async t => {
  const published: string[] = [];
  const timers = { setInterval: () => 1, clearInterval: () => undefined, setTimeout: () => 1, clearTimeout: () => undefined };
  const base = {
    deviceId: () => deviceId, publish: async (rows: readonly { shareId: string }[]) => { published.push(rows.map(row => row.shareId).join(',')); },
    resetPublishBackoff: () => undefined, resetUsageBackoff: () => undefined, warn: () => undefined, timers,
  };
  const missing = setup(t, { agentNet: legacyNet(), availability: { ...base, evidence: {} } });
  await missing.command.start();
  assert.equal(missing.command.availability.start(), false);
  assert.equal(missing.command.availability.running(), false);
  assert.equal(missing.command.availability.gate.blocked('share-a'), 'proof');
  assert.equal(setup(t).command.availability.start(), false);
  const routeless = setup(t, { availability: { ...base, evidence: { executorProof: () => 'legacy' } } });
  await routeless.command.start();
  assert.equal(routeless.command.availability.start(), false);
  assert.equal(routeless.command.availability.gate.blocked('share-a'), 'route');

  const complete = setup(t, { agentNet: legacyNet(), availability: { ...base, evidence: { executorProof: () => 'legacy' } } });
  await complete.command.start();
  assert.equal(complete.command.availability.start(), true);
  assert.equal(complete.command.availability.running(), true);
  await complete.command.availability.idle();
  assert.deepEqual(published, ['share-a']);
  await complete.command.stop();
  assert.equal(complete.command.availability.running(), false);
  assert.equal(complete.command.availability.start(), false);
  assert.throws(() => complete.command.owner.capture(), changed);
  assert.throws(() => complete.command.start(), /stopped/);
});

test('availability writes stop with the owner generation that listed the shares', async t => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const published: string[] = [];
  const usage: string[] = [];
  const warnings: string[] = [];
  const f = setup(t, {
    availability: {
      deviceId: () => deviceId,
      publish: async rows => { published.push(rows.map(row => row.shareId).join(',')); await blocked; },
      usage: { flush: async () => { usage.push('flush'); }, import: async shareId => { usage.push(shareId); } },
      resetPublishBackoff: () => undefined, resetUsageBackoff: () => undefined,
      warn: (_message, details) => { warnings.push(String(details.error)); },
      timers: { setInterval: () => 1, clearInterval: () => undefined, setTimeout: () => 1, clearTimeout: () => undefined },
      evidence: { executorProof: () => 'legacy' },
    },
    agentNet: legacyNet(),
  });
  await f.command.start();
  assert.equal(f.command.availability.start(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(published, ['share-a']);
  f.state.held = true;
  f.notify();
  release();
  await f.command.availability.idle();
  assert.deepEqual(usage, []);
  assert.equal(f.command.availability.running(), true);
  assert.equal(warnings.length, 1, '旧代次剩下的用量请求随重启丢弃，只剩新一轮的一次拒绝');
  assert.match(warnings[0]!, /scope changed/);
});

const guestPeer = providerShareGuestPeer('share-a', 'member-a', 'guest-device');
const admitted = (f: ReturnType<typeof setup>) => 'access' in f.command.lifecycle.guestAccess(guestPeer);
async function until(done: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!done() && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  return done();
}

for (const semantics of ['the link object stays', 'the link follows the socket'] as const) {
  test(`a relay drop shuts guest admission until the owner list is read again (${semantics})`, async t => {
    const f = setup(t);
    const aborted: boolean[] = [];
    t.mock.method(f.deps.lifecycle.effects, 'abortControllers', async (match: (peer: string) => boolean) => {
      aborted.push(match(guestPeer), match('not-a-share-peer'));
    });
    await f.command.start();
    assert.ok(await until(() => admitted(f)));
    const grant = f.command.lifecycle.captureGuest(guestPeer);
    const execution = f.command.lifecycle.captureExecutionGuest(guestPeer);
    const owner = f.command.owner.capture();
    const stamp = f.command.lifecycle.accessStamp();
    const owned = () => f.calls.filter(call => call === 'GET /api/device-link/provider-shares').length;
    const reads = owned();
    const abortsBefore = aborted.length;

    if (semantics === 'the link follows the socket') { f.state.connected = false; f.notify(); }
    f.relay(false);
    assert.equal(admitted(f), false);
    assert.equal(f.command.lifecycle.accessStamp(), null);
    assert.throws(() => grant.assertCurrent(), /expired/);
    assert.throws(() => execution.assertCurrent(), /expired/);
    const after = aborted.slice(abortsBefore);
    assert.ok(after.some((hit, i) => i % 2 === 0 && hit && after[i + 1] === false), 'guest runs are aborted, and only guest runs');
    if (semantics === 'the link object stays') owner();

    if (semantics === 'the link follows the socket') { f.state.connected = true; f.notify(); }
    f.relay(true);
    assert.equal(admitted(f), false, 'nothing is admitted on the old list');
    assert.ok(await until(() => admitted(f)));
    assert.ok(owned() > reads, 'the owner list was read again after the reconnect');
    assert.throws(() => grant.assertCurrent(), /expired/);
    assert.notEqual(f.command.lifecycle.accessStamp(), stamp);
    f.command.lifecycle.captureGuest(guestPeer).assertCurrent();
    if (semantics === 'the link object stays') owner();
    else assert.throws(owner, changed);
  });
}

test('a member removed while the relay was down is refused after the reconnect', async t => {
  let members = ownedRow.members;
  const f = setup(t);
  await f.command.start();
  assert.ok(await until(() => admitted(f)));
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    f.calls.push((request.method ?? 'GET') + ' ' + new URL(url).pathname);
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    return Response.json({ shares: [{ ...ownedRow, members }] });
  });
  f.relay(false);
  members = [];
  f.relay(true);
  assert.ok(await until(() => f.calls.filter(call => call === 'GET /api/device-link/provider-shares').length >= 3));
  assert.ok(await until(() => f.command.reconnect.open()));
  assert.equal(admitted(f), false);
  const check = f.command.lifecycle.guestAccess(guestPeer);
  assert.ok('denied' in check && check.denied !== 'host-not-running', JSON.stringify(check));
});

test('the gate stays shut while the first owner read after a reconnect is still in flight', async t => {
  const f = setup(t);
  await f.command.start();
  assert.ok(await until(() => admitted(f)));
  const held: Array<() => void> = [];
  let hold = false;
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    f.calls.push((request.method ?? 'GET') + ' ' + new URL(url).pathname);
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (hold) await new Promise<void>(resolve => { held.push(resolve); });
    return Response.json({ shares: [ownedRow] });
  });
  hold = true;
  f.relay(false);
  f.relay(true);
  assert.ok(await until(() => held.length > 0), 'a read started after the reconnect');
  assert.equal(f.command.reconnect.open(), false, 'a read that has only started does not open the gate');
  assert.equal(admitted(f), false);
  hold = false;
  for (const release of held.splice(0)) release();
  assert.ok(await until(() => admitted(f)));
});

test('stopping the command detaches it from the relay', async t => {
  const f = setup(t);
  await f.command.start();
  assert.equal(f.relayListeners.size, 1);
  await f.command.stop();
  assert.equal(f.relayListeners.size, 0);
});

test('a reconnect republishes availability and refreshes received shares at once, without a generation change', async t => {
  const published: string[] = [];
  const f = setup(t, { agentNet: legacyNet(), availability: {
    deviceId: () => deviceId, publish: async rows => { published.push(rows.map(row => row.shareId).join(',')); },
    resetPublishBackoff: () => undefined, resetUsageBackoff: () => undefined, warn: () => undefined,
    timers: { setInterval: () => 1, clearInterval: () => undefined, setTimeout: () => 1, clearTimeout: () => undefined },
    evidence: { executorProof: () => 'legacy' },
  } });
  await f.command.start();
  assert.equal(f.command.availability.start(), true);
  await f.command.availability.idle();
  assert.deepEqual(published, ['share-a']);
  const key = f.command.lifecycle.runtimeKey();
  const received = () => f.calls.filter(call => call === 'GET /api/device-link/provider-shares/received').length;
  assert.ok(await until(() => received() > 0));
  const before = received();
  f.relay(false);
  await f.command.availability.idle();
  assert.deepEqual(published, ['share-a'], 'a drop alone publishes nothing');
  f.relay(true);
  assert.ok(await until(() => received() > before), 'received shares are read again right away');
  await f.command.availability.idle();
  assert.deepEqual(published, ['share-a', 'share-a']);
  assert.equal(f.command.lifecycle.runtimeKey(), key, 'the owner generation did not change');
});

test('command start syncs active custodies and schedules quota reports through createShareQuotaInputs, and stop cancels scheduled timers', async t => {
  const scheduled: Array<{ id: number; fn: () => void; cancelled: boolean }> = [];
  let nextTimerId = 1;
  const custodyCalls: Array<{ method: string; path: string; body?: unknown }> = [];
  const claudeReadOptions: Array<{ fresh?: boolean; background?: boolean } | undefined> = [];
  const claudeProvider = {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    connected: true,
    auth: { method: 'oauth', native: 'claude' },
  } as unknown as ProviderView;
  const quotaLifecycle = {
    runtimeKey: () => 'r1',
    complete: () => [],
    refresh: async () => {},
    memberExists: () => false,
    captureMemberWrite() { throw new Error('unexpected member access'); },
  };
  const realQuota = createShareQuotaInputs({
    lifecycle: () => quotaLifecycle,
    capture: () => ({ scope: 'r1', check() {} }),
    quotaGeneration: () => 0,
    prepareLogins: async () => {},
    liveUsage: () => undefined,
    standaloneLogin: () => ({ usageFingerprint: 'fp-claude', generation: 1 }),
    accountKind: () => 'org',
    deviceLinkApiBaseUrl: () => PARITY_ENDPOINT,
    modelAccessApiBaseUrl: () => PARITY_ENDPOINT,
    providers: { listProviders: async () => [claudeProvider] },
    usageService: {
      readClaudeSubscription: async (_id, options) => {
        claudeReadOptions.push(options);
        return { updatedAt: Date.now(), fiveHour: { utilization: 20, resetsAt: null } };
      },
      readXaiSubscription: async () => null,
      readCodexRateLimits: async () => { throw new Error('unexpected codex live read'); },
    },
    enterpriseQuota: {
      triggerRefresh: async () => {},
      readSnapshot: () => null,
      readQuotaClear: () => null,
    },
    serverApi: (async () => { throw new Error('unexpected credit read'); }) as never,
    pluginEngineSuspended: () => false,
    pluginEnginePoolUsages: async () => [],
    pool: () => undefined,
    readUsage: async () => null,
    legacyCodexProvider: () => undefined,
  });
  const f = setup(t, {
    quota: { quota: realQuota },
    custody: {
      isOrgMember: () => true,
      authEndpoint: () => PARITY_ENDPOINT,
      serverApi: (async (reqPath: string, init: { method?: string; body?: unknown; beforeHop?: (url: string) => void; beforeDispatch?: () => void }) => {
        init.beforeHop?.(PARITY_ENDPOINT);
        init.beforeDispatch?.();
        custodyCalls.push({ method: init.method ?? 'GET', path: reqPath, ...(init.body !== undefined ? { body: init.body } : {}) });
        if (reqPath === '/api/me/provider-shares/custody') {
          return {
            enabled: true,
            consoleUrlPath: '/personal/provider-shares',
            items: [{
              custodyId: 'custody-restart',
              providerId: 'anthropic',
              providerLabel: 'Anthropic',
              deviceLinkShareId: 'share-a',
              status: 'active',
              collaboratorsCount: 1,
              collaboratorPreview: [],
              updatedAt: '2026-12-29T00:00:00.000Z',
            }],
          };
        }
        return {};
      }) as never,
      readiness: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => false,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
      },
      deviceName: () => 'TestHost',
      resolveConsoleUrl: async () => null,
      ownedChanged: () => undefined,
      timers: {
        random: () => 0,
        scheduleTimer: fn => {
          const entry = { id: nextTimerId++, fn, cancelled: false };
          scheduled.push(entry);
          return entry.id as unknown as ReturnType<typeof setTimeout>;
        },
        cancelTimer: handle => {
          const found = scheduled.find(item => item.id === (handle as unknown as number));
          if (found) found.cancelled = true;
        },
      },
    },
  });

  await f.command.start();
  assert.ok(await until(() => scheduled.length === 1), 'starting command fetches active custodies and schedules quota report');
  assert.deepEqual(custodyCalls, [{ method: 'GET', path: '/api/me/provider-shares/custody' }]);
  scheduled[0]!.fn();
  assert.ok(await until(() => custodyCalls.some(call => call.path === '/api/me/provider-shares/custody/custody-restart/quota')));
  const quotaPut = custodyCalls.find(call => call.path === '/api/me/provider-shares/custody/custody-restart/quota')!;
  const snapshot = quotaPut.body as { accounts: Array<{ state: string; windows: Array<{ remainingPercent: number }> }> };
  assert.equal(snapshot.accounts.length, 1);
  assert.equal(snapshot.accounts[0]!.state, 'ready');
  assert.equal(snapshot.accounts[0]!.windows[0]!.remainingPercent, 80);
  assert.deepEqual(claudeReadOptions, [{ cacheOnly: true }]);
  assert.ok(await until(() => scheduled.length === 2), 'completed quota report reschedules next interval timer');
  await f.command.stop();
  assert.equal(scheduled[1]!.cancelled, true);
});

test('Host custody requests fence every retry hop against hold and org-account drift', async t => {
  let orgMember = true;
  let capturedHop: { baseUrl: () => string; beforeHop?: (url: string) => void; beforeDispatch?: () => void; signal?: AbortSignal } | null = null;
  const f = setup(t, {
    custody: {
      isOrgMember: () => orgMember,
      authEndpoint: () => PARITY_ENDPOINT,
      serverApi: (async (_reqPath: string, init: { baseUrl: string | (() => string); beforeHop?: (url: string) => void; beforeDispatch?: () => void; signal?: AbortSignal }) => {
        const rawBase = init.baseUrl;
        const resolveBase = typeof rawBase === 'function' ? rawBase : () => rawBase;
        assert.equal(resolveBase(), PARITY_ENDPOINT);
        init.beforeHop?.(PARITY_ENDPOINT);
        init.beforeDispatch?.();
        capturedHop = { baseUrl: resolveBase, beforeHop: init.beforeHop, beforeDispatch: init.beforeDispatch, signal: init.signal };
        f.state.held = true;
        f.notify();
        assert.equal(init.signal?.aborted, true);
        assert.throws(() => resolveBase(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
        assert.throws(() => init.beforeHop?.(PARITY_ENDPOINT), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
        assert.throws(() => init.beforeDispatch?.(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
        init.beforeHop?.(PARITY_ENDPOINT);
        return {};
      }) as never,
      readiness: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => false,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
      },
      deviceName: () => 'TestHost',
      resolveConsoleUrl: async () => null,
      ownedChanged: () => undefined,
    },
  });

  await f.command.start();
  await until(() => capturedHop !== null);
  assert.ok(capturedHop);
  orgMember = false;
  assert.throws(() => capturedHop!.beforeHop?.(PARITY_ENDPOINT), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
});

test('Host custody resolves local provider group members from provider-groups.json and marks group snapshots', async t => {
  const scheduled: Array<{ id: number; fn: () => void; cancelled: boolean }> = [];
  let nextTimerId = 1;
  const quotaReadIds: string[] = [];
  let uploadedBody: unknown = null;
  const groupStorage = createHostGroupStorage(() => null);
  const f = setup(t, {
    quota: {
      quota: {
        result: async () => ({ state: 'ready', updatedAt: 1, balance: null, windows: [] }),
        accounts: async providerId => {
          quotaReadIds.push(providerId);
          return [{
            state: 'ready',
            updatedAt: providerId === 'anthropic' ? 1000 : 2000,
            balance: null,
            windows: [{ kind: 'session', label: `${providerId} 5h`, remainingPercent: providerId === 'anthropic' ? 70 : 90, resetsAt: null, windowMinutes: 300 }],
          }];
        },
      },
    },
    custody: {
      isOrgMember: () => true,
      authEndpoint: () => PARITY_ENDPOINT,
      readProviderGroup: providerId => groupStorage.groups.readProviderGroup(providerId),
      serverApi: (async (reqPath: string, init: { method?: string; body?: unknown; beforeHop?: (url: string) => void; beforeDispatch?: () => void }) => {
        init.beforeHop?.(PARITY_ENDPOINT);
        init.beforeDispatch?.();
        if (reqPath === '/api/me/provider-shares/custody') {
          return {
            enabled: true,
            consoleUrlPath: '/personal/provider-shares',
            items: [{
              custodyId: 'custody-group',
              providerId: 'anthropic',
              providerLabel: 'Anthropic',
              deviceLinkShareId: 'share-a',
              status: 'active',
              collaboratorsCount: 1,
              collaboratorPreview: [],
              updatedAt: '2026-12-29T00:00:00.000Z',
            }],
          };
        }
        uploadedBody = init.body;
        return {};
      }) as never,
      readiness: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => false,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
      },
      deviceName: () => 'TestHost',
      resolveConsoleUrl: async () => null,
      ownedChanged: () => undefined,
      timers: {
        random: () => 0,
        scheduleTimer: fn => {
          const entry = { id: nextTimerId++, fn, cancelled: false };
          scheduled.push(entry);
          return entry.id as unknown as ReturnType<typeof setTimeout>;
        },
        cancelTimer: handle => {
          const found = scheduled.find(item => item.id === (handle as unknown as number));
          if (found) found.cancelled = true;
        },
      },
    },
  });

  const groupsFile = ownerScopedUserDataPath('provider-group-prefs.json');
  fs.mkdirSync(path.dirname(groupsFile), { recursive: true });
  fs.writeFileSync(groupsFile, JSON.stringify({
    groups: {
      anthropic: {
        strategy: 'balanced',
        localAccountIds: ['anthropic-2'],
        members: [
          { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 2, weight: 1, paused: false },
          { key: 'device:remote-host:anthropic', kind: 'device', agentDeviceId: 'remote-host', providerId: 'anthropic', limit: 2, weight: 1, paused: false },
        ],
      },
    },
  }));

  await f.command.start();
  assert.ok(await until(() => scheduled.length === 1));
  scheduled[0]!.fn();
  assert.ok(await until(() => uploadedBody !== null));
  assert.deepEqual(quotaReadIds, ['anthropic', 'anthropic-2']);
  const snapshot = uploadedBody as { group: boolean; partial: boolean; totalAccounts: number; accounts: Array<{ updatedAt: number }> };
  assert.equal(snapshot.group, true);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.totalAccounts, 2);
  assert.deepEqual(snapshot.accounts.map(item => item.updatedAt), [1000, 2000]);
});

test('Host custody subscribes to activity signals for active quota refreshes and stops listening on stop()', async t => {
  const scheduled: Array<{ id: number; fn: () => void; cancelled: boolean }> = [];
  let nextTimerId = 1;
  const readOptions: Array<{ cacheOnly?: boolean } | undefined> = [];
  let quotaPuts = 0;
  const f = setup(t, {
    quota: {
      quota: {
        result: async () => ({ state: 'ready', updatedAt: 1, balance: null, windows: [] }),
        accounts: async (_providerId, options) => {
          readOptions.push(options);
          return [{
            state: 'ready',
            updatedAt: 1,
            balance: null,
            windows: [{ kind: 'session', label: '5h', remainingPercent: 75, resetsAt: null, windowMinutes: 300 }],
          }];
        },
      },
    },
    custody: {
      isOrgMember: () => true,
      authEndpoint: () => PARITY_ENDPOINT,
      serverApi: (async (reqPath: string, init: { beforeHop?: (url: string) => void; beforeDispatch?: () => void }) => {
        init.beforeHop?.(PARITY_ENDPOINT);
        init.beforeDispatch?.();
        if (reqPath === '/api/me/provider-shares/custody') {
          return {
            enabled: true,
            consoleUrlPath: '/personal/provider-shares',
            items: [{
              custodyId: 'custody-plugin',
              providerId: 'acp-plugin:ag:main',
              providerLabel: 'Antigravity',
              deviceLinkShareId: 'share-a',
              status: 'active',
              collaboratorsCount: 1,
              collaboratorPreview: [],
              updatedAt: '2026-12-29T00:00:00.000Z',
            }],
          };
        }
        quotaPuts += 1;
        return {};
      }) as never,
      readiness: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => true,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
      },
      deviceName: () => 'TestHost',
      resolveConsoleUrl: async () => null,
      ownedChanged: () => undefined,
      timers: {
        random: () => 0,
        scheduleTimer: fn => {
          const entry = { id: nextTimerId++, fn, cancelled: false };
          scheduled.push(entry);
          return entry.id as unknown as ReturnType<typeof setTimeout>;
        },
        cancelTimer: handle => {
          const found = scheduled.find(item => item.id === (handle as unknown as number));
          if (found) found.cancelled = true;
        },
      },
    },
  });

  await f.command.start();
  assert.ok(await until(() => scheduled.length === 1));
  scheduled[0]!.fn();
  assert.ok(await until(() => quotaPuts === 1 && scheduled.length === 2));
  assert.deepEqual(readOptions, [{ cacheOnly: true }]);

  recordPluginHarnessActivity('ag:main');
  scheduled[1]!.fn();
  assert.ok(await until(() => quotaPuts === 2 && scheduled.length === 3));
  assert.deepEqual(readOptions, [{ cacheOnly: true }, { cacheOnly: false }]);
  await f.command.stop();
  assert.equal(scheduled[2]!.cancelled, true);
});

test('Host command wires custody V1 routing into owner-write create-link even after custody is stopped', async t => {
  let custodyLoaded = false;
  const f = setup(t, {
    agentNet: {
      active: () => true,
      allowsLegacy: () => false,
      selectedRoute: () => ({ v: 3, kind: 'provider-share', resourceId: '', server: PARITY_ENDPOINT }),
      alias: () => null,
      route: () => null,
    },
    ownerWrite: {
      authEndpoint: () => PARITY_ENDPOINT,
      deviceId: () => deviceId,
      link: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => false,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
        linkFor: invitation => `${PARITY_ENDPOINT}/share/${invitation}`,
      },
      approvalWindows: { clearRequestQuiet: async () => undefined },
    },
    custody: {
      isOrgMember: () => true,
      authEndpoint: () => PARITY_ENDPOINT,
      serverApi: (async (reqPath: string, init: { beforeHop?: (url: string) => void; beforeDispatch?: () => void }) => {
        init.beforeHop?.(PARITY_ENDPOINT);
        init.beforeDispatch?.();
        if (reqPath === '/api/me/provider-shares/custody') {
          custodyLoaded = true;
          return {
            enabled: true,
            consoleUrlPath: '/personal/provider-shares',
            items: [{
              custodyId: 'custody-stopped',
              providerId: 'anthropic',
              providerLabel: 'Anthropic',
              deviceLinkShareId: 'share-a',
              status: 'stopped',
              collaboratorsCount: 0,
              collaboratorPreview: [],
              updatedAt: '2026-12-29T00:00:00.000Z',
            }],
          };
        }
        return {};
      }) as never,
      readiness: {
        remoteControlEnabled: () => true,
        remoteInvocationAllowed: () => true,
        pluginEngineOffered: () => false,
        pluginEngineView: () => undefined,
        listProviders: async () => [],
        deviceId: () => deviceId,
      },
      deviceName: () => 'TestHost',
      resolveConsoleUrl: async () => null,
      ownedChanged: () => undefined,
    },
  });

  await f.command.start();
  assert.ok(await until(() => custodyLoaded));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(['anthropic', 'openai'].map(f.command.owner.forcesLegacy), [true, false]);
  const createLinkPort = f.command.local(registration, 'create-link');
  assert.ok(createLinkPort);
  await assert.rejects(
    createLinkPort.prepare({ action: 'create-link', providerId: 'anthropic' }, scope),
    (error: { code?: string }) => error.code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
  );
  await assert.rejects(
    createLinkPort.prepare({ action: 'create-link', providerId: 'openai' }, scope),
    (error: { code?: string }) => error.code === 'UNSUPPORTED_CAPABILITY',
  );
});
