import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import {
  createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, type Delegation,
} from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';
import {
  createProviderShareLinkedInbound, type LinkedInboundNode, type LinkedInboundSources,
} from '../agent/wave4/providerShareLinkedInboundCore.js';
import { createHostProviderShareLinkedExecutor } from './provider-share-linked-executor.js';
import {
  composeHostProviderShareLinkedInbound, createHostProviderShareLinkedInbound,
} from './provider-share-linked-inbound.js';
import { createHostProviderShareLinkedHost } from './provider-share-linked-host.js';
import os from 'node:os';

const input = { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-1', executorDeviceId: 'worker-1' };
const base = 'https://relay.example';
const denied = /AGENT_NET_LINKED_EXECUTOR_UNAVAILABLE/;
const peer = providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);

function request(extra: Partial<DelegationRequest> = {}): DelegationRequest {
  return { kind: 'provider-share', resourceId: input.shareId, networkId: 'account:local', hostDeviceId: 'owner-1',
    guestDeviceId: input.guestDeviceId, scope: { memberId: input.memberId }, ...extra } as unknown as DelegationRequest;
}

function world() {
  const host = generateIdentity('owner-1'), worker = generateIdentity('worker-1'), guest = generateIdentity('guest-1');
  const stranger = generateIdentity('owner-2');
  const { root, bootstrap } = createPrivateNetwork('local', host);
  const { rootPublicKey } = bootstrap;
  const networkId = 'account:local';
  const issue = (identity: typeof worker) =>
    issueCertificate(root, { networkId, subject: 'local', identity, role: identity === host ? 'owner' : 'member' });
  const ownerCert = issue(host), workerCert = issue(worker), strangerCert = issue(stranger);
  const create = (issuer = host, cert = ownerCert) => createDelegation(issuer, cert, {
    kind: 'provider-share', resourceId: input.shareId, guest,
    scope: { memberId: input.memberId, guestSubject: 'guest', memberVersion: 1 }, lifetimeMs: 120_000,
  });
  const route = Object.freeze({ server: base, rootPublicKey, networkId, hostDeviceId: host.deviceId });
  const writes: Delegation[] = [];
  const shared = { grant: create(), visible: false };
  const send: typeof fetch = async (url, options) => {
    const resource = String(url).slice(base.length + '/api/agent-net'.length);
    if (options?.method === 'GET') {
      return Response.json(resource === '/grants' ? { grants: [shared.grant] } : { delegation: shared.grant });
    }
    const { delegation } = JSON.parse(String(options?.body));
    writes.push(delegation);
    shared.grant = delegation;
    return Response.json({ delegation });
  };
  const ownerClient = new AgentNetClient(base, host, ownerCert, rootPublicKey, undefined, { fetch: send });
  const workerClient = new AgentNetClient(base, worker, workerCert, rootPublicKey, undefined, { fetch: send });

  function side(client: AgentNetClient) {
    const listeners = new Set<() => void>();
    const warnings: string[] = [], reserved: Array<{ generation: string; hostDeviceId: string }> = [];
    const settled: Array<[string, string]> = [];
    const sourceCalls: unknown[] = [];
    const state = {
      key: 'owner:1' as string | null, device: client.identity.deviceId as string | null, revision: 1, held: false,
      authority: 1, member: client as AgentNetClient | null, connected: true, refreshes: 0, official: base as string | null,
      source: { route, guest: { signingKey: guest.signingKey, transportKey: guest.transportKey } } as
        { route: typeof route; guest: { signingKey: string; transportKey: string } | null } | null,
      admission: (_request: DelegationRequest): boolean | null => true,
      ownedGuest: async (_request: DelegationRequest) => true,
      otherDelegation: undefined as LinkedInboundSources['otherDelegation'],
      sharingRoute: undefined as LinkedInboundSources['sharingRoute'],
      captures: 0, now: 0,
    };
    const node: LinkedInboundNode = {
      currentMember: () => state.member,
      scopedPeerTarget: target => target === peer && shared.visible ? { delegation: shared.grant } : null,
      certificateFor: id => id === worker.deviceId ? workerCert : null,
      relayConnected: () => state.connected,
      onDelegationsChange(listener) {
        const wrapped = () => listener(null);
        listeners.add(wrapped);
        return () => { listeners.delete(wrapped); };
      },
      refreshDirectory() { state.refreshes++; },
    };
    const sources: LinkedInboundSources = {
      scope: () => state.key,
      device: () => state.device,
      official: () => state.official,
      policyRevision: () => state.revision,
      node: () => node,
      linked: () => ({
        admission: req => state.admission(req),
        executorSource(value) {
          sourceCalls.push(value);
          return state.source;
        },
      }),
      authority: { capture() {
        state.captures++;
        const held = state.authority;
        return { check() { if (state.held || held !== state.authority) throw new Error('HOLD'); } };
      } },
      reserve(task) {
        reserved.push({ generation: task.generation, hostDeviceId: task.route.hostDeviceId });
        return { settle(outcome) { settled.push([task.generation, outcome]); } };
      },
      ownedGuest: req => state.ownedGuest(req),
      get otherDelegation() { return state.otherDelegation; },
      get sharingRoute() { return state.sharingRoute; },
      log: { warn: message => { warnings.push(message); } },
      now: () => state.now,
    };
    const inbound = createProviderShareLinkedInbound(sources);
    const executor = createHostProviderShareLinkedExecutor(inbound.live);
    const changed = () => { for (const listener of listeners) listener(); };
    return { state, node, inbound, executor, warnings, reserved, settled, sourceCalls, changed, listeners };
  }
  const owner = side(ownerClient), exec = side(workerClient);
  return { host, worker, stranger, strangerCert, create, route, shared, writes, owner, exec, ownerClient, workerClient };
}

test('linked inbound is loaded only by the cutover, without a channel or timer of its own', () => {
  const root = path.join(import.meta.dirname, '..');
  const sources = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-linked-inbound|providerShareLinkedInboundCore|createProviderShareLinkedInbound|createHostProviderShareLinkedInbound/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  const own = ['agent/wave4/providerShareLinkedInboundCore.ts', 'assembly/provider-share-linked-inbound.ts'].map(file => path.normalize(file));
  assert.deepEqual(sources.sort(), [own[0], path.normalize('assembly/provider-share-cutover.ts'), own[1]]);
  for (const file of own) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|setTimeout|registerHost|hostIpcEntries|hostIpcDomains|ipcMain|provider-share-linked-executor/);
  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createHostProviderShareLinkedInbound({
    scope: eager, device: eager, official: eager, policyRevision: eager, node: eager, linked: eager,
    authority: { capture: eager }, reserve: eager, ownedGuest: eager,
  }));
});

test('a guest that wants to connect straight to the pool is refused even when everything else would allow it', async () => {
  const { owner } = world();
  const { state, inbound } = owner;
  const pool = request({ resourceId: 'pool-0c9f1b5e-6f0e-4d43-9f43-0a3c1d5b7e21' });
  let asked = 0;
  state.ownedGuest = async () => { asked++; return true; };
  state.sharingRoute = () => true;
  for (const verdict of [true, null, false]) {
    state.admission = () => verdict;
    assert.equal(await inbound.authorize(pool), false, String(verdict));
  }
  assert.equal(asked, 0);
  state.admission = () => true;
  assert.equal(await inbound.authorize(request()), true);
});

test('delegation admission composes the linked verdict with owned guest access and fails closed', async () => {
  const { owner } = world();
  const { state, inbound } = owner;
  const seen: string[] = [];
  state.ownedGuest = async () => { seen.push('owned'); return true; };
  assert.equal(await inbound.authorize(request()), true);
  state.admission = () => false;
  assert.equal(await inbound.authorize(request()), false);
  assert.deepEqual(seen, ['owned']);
  state.admission = () => true;
  state.ownedGuest = async () => false;
  assert.equal(await inbound.authorize(request()), false);
  state.ownedGuest = async () => { throw new Error('refresh failed'); };
  assert.equal(await inbound.authorize(request()), false);
  state.ownedGuest = async () => 'yes' as unknown as boolean;
  assert.equal(await inbound.authorize(request()), false);
  state.ownedGuest = async () => true;
  assert.equal(await inbound.authorize(request({ kind: 'task' } as unknown as Partial<DelegationRequest>)), false);
  state.admission = () => null;
  assert.equal(await inbound.authorize(request()), false);
  state.otherDelegation = async req => { seen.push(`other:${req.kind}`); return true; };
  assert.equal(await inbound.authorize(request()), false);
  const task = request({ kind: 'task' } as unknown as Partial<DelegationRequest>);
  assert.equal(await inbound.authorize(task), true);
  state.sharingRoute = () => true;
  assert.equal(await inbound.authorize(request()), true);
  state.ownedGuest = async () => false;
  assert.equal(await inbound.authorize(request()), false);
  state.ownedGuest = async () => { seen.push('owned'); return true; };
  state.sharingRoute = async () => 'yes' as unknown as boolean;
  assert.equal(await inbound.authorize(request()), false);
  state.sharingRoute = undefined;
  state.admission = () => true;
  assert.equal(await inbound.authorize(task), false);
  state.admission = () => null;
  state.otherDelegation = async () => false;
  assert.equal(await inbound.authorize(task), false);
  state.admission = () => { throw new Error('vault'); };
  assert.equal(await inbound.authorize(request()), false);
  state.admission = () => true;
  state.key = null;
  assert.equal(await inbound.authorize(request()), false);
  assert.deepEqual(seen, ['owned', 'other:task']);
});

test('admission waiting on owned guest access is refused when the owner scope changes', async () => {
  const { owner: { state, inbound } } = world();
  let release!: (value: boolean) => void;
  state.ownedGuest = () => new Promise(resolve => { release = resolve; });
  const pending = inbound.authorize(request());
  await new Promise(resolve => setImmediate(resolve));
  state.key = 'owner:2';
  release(true);
  assert.equal(await pending, false);
  state.admission = () => null;
  let other!: (value: boolean) => void;
  state.otherDelegation = () => new Promise(resolve => { other = resolve; });
  const second = inbound.authorize(request({ kind: 'task' } as unknown as Partial<DelegationRequest>));
  await new Promise(resolve => setImmediate(resolve));
  state.key = 'owner:3';
  other(true);
  assert.equal(await second, false);
  state.key = 'owner:1';
  let route!: (value: boolean) => void;
  let owned = 0;
  state.sharingRoute = () => new Promise(resolve => { route = resolve; });
  state.ownedGuest = async () => { owned++; return true; };
  const third = inbound.authorize(request());
  await new Promise(resolve => setImmediate(resolve));
  state.key = 'owner:4';
  route(true);
  assert.equal(await third, false);
  assert.equal(owned, 0);
});

test('admission re-checks the L1 verdict and policy revision after every wait', async () => {
  const { owner: { state, inbound } } = world();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const held = () => {
    let release!: (value: boolean) => void;
    state.ownedGuest = () => new Promise(resolve => { release = resolve; });
    return (value: boolean) => release(value);
  };
  for (const flip of [
    () => { state.admission = () => false; },
    () => { state.admission = () => null; },
    () => { state.admission = () => { throw new Error('vault'); }; },
    () => { state.revision++; },
  ]) {
    state.admission = () => true;
    const release = held();
    const pending = inbound.authorize(request());
    await tick();
    flip();
    release(true);
    assert.equal(await pending, false);
  }
  state.admission = () => true;
  const release = held();
  const steady = inbound.authorize(request());
  await tick();
  release(true);
  assert.equal(await steady, true);
  state.admission = () => null;
  let owned = 0;
  state.ownedGuest = async () => { owned++; return true; };
  for (const flip of [() => { state.admission = () => false; }, () => { state.revision++; }]) {
    state.admission = () => null;
    let route!: (value: boolean) => void;
    state.sharingRoute = () => new Promise(resolve => { route = resolve; });
    const pending = inbound.authorize(request());
    await tick();
    flip();
    route(true);
    assert.equal(await pending, false);
  }
  assert.equal(owned, 0);
  state.admission = () => null;
  state.sharingRoute = () => true;
  let late!: (value: boolean) => void;
  state.ownedGuest = () => new Promise(resolve => { late = resolve; });
  const routed = inbound.authorize(request());
  await tick();
  state.admission = () => false;
  late(true);
  assert.equal(await routed, false);
});

test('scope is stable per owner key, login generation and device and goes dark when replaced', () => {
  const { owner, ownerClient, workerClient } = world();
  const { state, inbound } = owner;
  const first = inbound.live();
  assert.ok(first);
  assert.equal(inbound.live(), first);
  const early = first.capture(input, 'revoke')!;
  assert.equal(early.current(), true);
  assert.equal(first.device, 'owner-1');
  assert.equal(first.client(), ownerClient);
  assert.equal(first.official(), base);
  assert.equal(first.connected(), true);
  assert.deepEqual(first.route(input, 'grant'), owner.state.source?.route);
  first.refresh();
  assert.equal(state.refreshes, 1);
  const delegated = Object.assign(Object.create(workerClient), { delegation: {} }) as AgentNetClient;
  state.member = delegated;
  assert.equal(first.client(), null);
  state.member = ownerClient;
  state.key = 'owner:2';
  const second = inbound.live();
  assert.ok(second && second !== first);
  assert.equal(first.client(), null);
  assert.equal(first.official(), null);
  assert.equal(first.connected(), false);
  assert.equal(first.target(peer), null);
  assert.equal(first.certificate('worker-1'), null);
  assert.equal(first.guest(input), null);
  assert.equal(first.route(input, 'grant'), null);
  assert.equal(first.capture(input, 'grant'), null);
  first.refresh();
  assert.equal(state.refreshes, 1);
  assert.throws(() => first.reserve({ generation: 'g', expiresAt: 1, input, route: owner.state.source!.route }), denied);
  let calls = 0;
  const off = first.subscribe(() => { calls++; });
  owner.changed();
  assert.equal(calls, 0);
  off();
  state.key = 'owner:1';
  const again = inbound.live();
  assert.ok(again && again !== first && again !== second);
  assert.equal(first.client(), null);
  assert.equal(early.current(), false);
  assert.equal(again.client(), ownerClient);
  state.device = 'owner-9';
  const third = inbound.live();
  assert.ok(third && third !== again && third.device === 'owner-9');
  assert.equal(again.client(), null);
  assert.equal(again.official(), null);
  state.device = null;
  assert.equal(inbound.live(), null);
  state.device = 'owner-1';
  state.key = null;
  assert.equal(inbound.live(), null);
});

test('scope reads come from the sharing node while current', () => {
  const { exec, shared, worker } = world();
  const scope = exec.inbound.live()!;
  assert.equal(scope.target(peer), null);
  shared.visible = true;
  assert.equal(scope.target(peer), shared.grant);
  assert.equal(scope.target('other-peer'), null);
  assert.ok(scope.certificate(worker.deviceId));
  assert.equal(scope.certificate('nobody'), null);
  exec.state.connected = false;
  assert.equal(scope.connected(), false);
  let calls = 0;
  const off = scope.subscribe(() => { calls++; });
  exec.changed();
  off();
  exec.changed();
  assert.equal(calls, 1);
  exec.state.connected = true;
  exec.state.key = 'owner:2';
  assert.equal(scope.target(peer), null);
  assert.equal(scope.connected(), false);
  assert.equal(scope.certificate(worker.deviceId), null);
});

test('grant and revoke use only the L1 executor source and reserve passes through', async () => {
  const { owner, writes, route } = world();
  const release = owner.inbound.bindExecutorOwner(input, 'owner-2');
  const forged = { ...input, hostDeviceId: 'owner-2', server: 'https://evil.example' } as typeof input;
  const lease = await owner.executor.grant(forged);
  release();
  assert.ok(lease);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.hostDeviceId, route.hostDeviceId);
  assert.deepEqual(owner.reserved, [{ generation: lease.generation, hostDeviceId: route.hostDeviceId }]);
  assert.deepEqual(owner.settled, [[lease.generation, 'delivered']]);
  for (const call of owner.sourceCalls) {
    assert.deepEqual(Object.keys(call as object).sort(), ['guestDeviceId', 'memberId', 'shareId']);
  }
  assert.equal(await owner.executor.revoke({ ...input, ...lease }), true);
  assert.equal(writes.length, 2);
  owner.state.source = null;
  assert.equal(await owner.executor.grant(input), null);
  assert.equal(owner.inbound.live()!.route(input, 'revoke'), null);
  await assert.rejects(owner.executor.revoke({ ...input, ...lease }), denied);
  assert.equal(writes.length, 2);
});

test('grant capture binds member certificate, policy, L1 link, guest keys and write authority', async () => {
  const { owner, worker, strangerCert, ownerClient } = world();
  const { state, inbound } = owner;
  const scope = inbound.live()!;
  const linkRoute = state.source!.route;
  const probe = (mutate: () => void, restore: () => void, action: 'grant' | 'revoke' = 'grant') => {
    const guard = scope.capture(input, action)!;
    assert.equal(guard.current(), true);
    guard.admit();
    mutate();
    assert.equal(guard.current(), false);
    assert.throws(() => guard.admit());
    restore();
  };
  probe(() => { state.revision = 2; }, () => { state.revision = 1; });
  probe(() => { state.held = true; }, () => { state.held = false; });
  probe(() => { state.authority = 2; }, () => undefined);
  probe(() => { state.source = { ...state.source!, guest: { signingKey: worker.signingKey, transportKey: worker.transportKey } }; },
    () => { state.source = { ...state.source!, guest: { signingKey: 'x', transportKey: 'y' } }; });
  const keyed = scope.capture(input, 'grant')!;
  state.source = { ...state.source!, route: { ...state.source!.route, hostDeviceId: 'owner-3' } };
  assert.equal(keyed.current(), false);
  state.source = { ...state.source!, route: linkRoute };
  const revoke = scope.capture(input, 'revoke')!;
  state.source = { ...state.source!, guest: null };
  assert.equal(revoke.current(), true);
  probe(() => { state.member = Object.assign(Object.create(ownerClient), { certificate: strangerCert }) as AgentNetClient; },
    () => { state.member = ownerClient; }, 'revoke');
  probe(() => { state.key = 'owner:2'; }, () => { state.key = 'owner:1'; }, 'revoke');
  assert.equal(scope.capture(input, 'revoke'), null);
  const renewed = inbound.live()!;
  const before = state.captures;
  assert.ok(renewed.capture(input, 'grant'));
  assert.equal(state.captures, before + 1);
  state.source = null;
  assert.equal(renewed.capture(input, 'grant'), null);
  state.source = { route: linkRoute, guest: null };
  const broken = createProviderShareLinkedInbound({
    scope: () => 'owner:1', device: () => 'owner-1', official: () => base, policyRevision: () => 1,
    node: () => owner.node, linked: () => ({ admission: () => null, executorSource: () => state.source }),
    authority: { capture() { throw new Error('NO_WRITER'); } },
    reserve: () => ({ settle() {} }), ownedGuest: async () => false, log: { warn() {} },
  });
  assert.equal(broken.live()!.capture(input, 'revoke'), null);
});

test('executor proof needs a link-authenticated owner and ignores payload host fields', async () => {
  const { owner, exec, shared, host } = world();
  const lease = await owner.executor.grant(input);
  assert.ok(lease);
  shared.visible = true;
  assert.equal(exec.inbound.executorOwner(input), null);
  assert.equal(exec.inbound.live()!.route(input, 'proof'), null);
  assert.equal(exec.executor.proof(input, lease.generation), null);
  const forged = { ...input, hostDeviceId: host.deviceId, ownerDeviceId: host.deviceId } as typeof input;
  assert.equal(exec.executor.proof(forged, lease.generation), null);
  assert.equal(exec.inbound.executorOwner(forged), null);
  assert.equal(exec.inbound.live()!.route(forged, 'proof'), null);
  assert.equal(exec.inbound.live()!.capture(forged, 'proof'), null);
  await assert.rejects(exec.executor.wait(forged, lease.generation), denied);
  const found = exec.inbound.proof(exec.executor, forged, host.deviceId, lease.generation);
  assert.equal(found?.ownerDeviceId, host.deviceId);
  assert.equal(found?.generation, lease.generation);
  assert.equal(exec.inbound.executorOwner(input), null);
  const waited = await exec.inbound.wait(exec.executor, input, host.deviceId, lease.generation);
  assert.equal(waited.active, true);
  assert.equal(waited.active && waited.ownerDeviceId, host.deviceId);
  assert.equal(exec.inbound.executorOwner(input), null);
  assert.deepEqual(exec.warnings, []);
  const tampered = exec.inbound.live()!;
  const release = exec.inbound.bindExecutorOwner(input, host.deviceId);
  assert.deepEqual(tampered.route(forged, 'proof'), {
    server: base, networkId: 'account:local', rootPublicKey: owner.state.source!.route.rootPublicKey, hostDeviceId: host.deviceId,
  });
  exec.state.official = 'https://other.example';
  assert.equal(tampered.route(input, 'proof'), null);
  exec.state.official = base;
  exec.state.member = null;
  assert.equal(tampered.route(input, 'proof'), null);
  release();
});

test('executor proof refuses a grant naming a different host and logs the mismatch', async t => {
  const { owner, exec, shared, host } = world();
  const lease = await owner.executor.grant(input);
  assert.ok(lease);
  shared.visible = true;
  assert.equal(exec.inbound.proof(exec.executor, input, 'owner-2', lease.generation), null);
  assert.equal(exec.warnings.length, 1);
  assert.match(exec.warnings[0]!, /grant names host owner-1.*caller is owner-2/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    exec.state.now += 60_000;
    const pending = exec.inbound.wait(exec.executor, input, 'owner-2', lease.generation);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(4000);
    assert.deepEqual(await pending, { active: false });
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(exec.warnings.length, 2);
  shared.visible = false;
  assert.equal(exec.inbound.proof(exec.executor, input, 'owner-2', lease.generation), null);
  assert.equal(exec.warnings.length, 2);
  const abort = new AbortController();
  abort.abort(new Error('stop'));
  shared.visible = true;
  exec.state.now += 60_000;
  await assert.rejects(exec.inbound.wait(exec.executor, input, 'owner-2', lease.generation, abort.signal), /stop/);
  assert.equal(exec.warnings.length, 3);
  assert.ok(exec.inbound.proof(exec.executor, input, host.deviceId, lease.generation));
  assert.equal(exec.inbound.proof(exec.executor, input, host.deviceId, 'other-generation'), null);
  assert.equal(exec.warnings.length, 3);
  const bad = { ...input, shareId: 'bad share/id' };
  exec.state.now += 60_000;
  assert.equal(exec.inbound.proof(exec.executor, bad, 'owner-2'), null);
  exec.state.now += 60_000;
  await assert.rejects(exec.inbound.wait(exec.executor, bad, 'owner-2'), /Invalid providerShare identifier/);
  assert.equal(exec.warnings.length, 5);
  assert.equal(exec.warnings[4], 'linked executor mismatch check skipped: stage=grant-lookup code=LOOKUP_FAILED');
  assert.ok(exec.warnings.every(line => !/Invalid|identifier|Error/.test(line)));
});

test('proof diagnostics are throttled per diagnostic and bounded overall', async () => {
  const { owner, exec, shared } = world();
  const lease = await owner.executor.grant(input);
  assert.ok(lease);
  shared.visible = true;
  for (let i = 0; i < 5; i++) assert.equal(exec.inbound.proof(exec.executor, input, 'owner-2', lease.generation), null);
  assert.equal(exec.warnings.length, 1);
  exec.state.now += 59_999;
  assert.equal(exec.inbound.proof(exec.executor, input, 'owner-2', lease.generation), null);
  assert.equal(exec.warnings.length, 1);
  exec.state.now += 1;
  assert.equal(exec.inbound.proof(exec.executor, input, 'owner-2', lease.generation), null);
  assert.equal(exec.warnings.length, 2);
  assert.match(exec.warnings[1]!, /caller is owner-2 \(suppressed 5\)$/);
  const bad = { ...input, shareId: 'bad share/id' };
  for (let i = 0; i < 4; i++) assert.equal(exec.inbound.proof(exec.executor, bad, 'owner-2'), null);
  assert.equal(exec.warnings.length, 3);
  assert.equal(exec.warnings[2], 'linked executor mismatch check skipped: stage=grant-lookup code=LOOKUP_FAILED');
  for (let i = 0; i < 30; i++) assert.equal(exec.inbound.proof(exec.executor, input, `caller-${i}`, lease.generation), null);
  assert.equal(exec.warnings.length, 9);
  assert.match(exec.warnings[3]!, /caller is caller-0 \(suppressed 3\)$/);
  exec.state.now += 60_000;
  assert.equal(exec.inbound.proof(exec.executor, input, 'caller-0', lease.generation), null);
  assert.equal(exec.warnings.length, 10);
  assert.match(exec.warnings[9]!, /caller is caller-0 \(suppressed 24\)$/);
  for (let round = 1; round <= 10; round++) {
    exec.state.now += 60_000;
    const before: number = exec.warnings.length;
    for (let i = 0; i < 9; i++) exec.inbound.proof(exec.executor, input, `wave-${round}-${i}`, lease.generation);
    assert.equal(exec.warnings.length, before + 8);
  }
  assert.ok(exec.warnings.every(line => !/Invalid|identifier|Error/.test(line)));
});

test('owner binding is reference counted, conflicting owners fail closed and proof capture follows it', () => {
  const { exec, host } = world();
  const { inbound } = exec;
  assert.throws(() => inbound.bindExecutorOwner(input, ''), denied);
  const a = inbound.bindExecutorOwner(input, host.deviceId);
  const b = inbound.bindExecutorOwner({ ...input }, host.deviceId);
  assert.throws(() => inbound.bindExecutorOwner(input, 'owner-2'), denied);
  assert.equal(inbound.executorOwner({ ...input, executorDeviceId: 'worker-2' }), null);
  const guard = inbound.live()!.capture(input, 'proof')!;
  assert.equal(guard.current(), true);
  a();
  a();
  assert.equal(inbound.executorOwner(input), host.deviceId);
  assert.equal(guard.current(), true);
  b();
  assert.equal(inbound.executorOwner(input), null);
  assert.equal(guard.current(), false);
  assert.throws(() => guard.admit(), denied);
  assert.equal(inbound.live()!.capture(input, 'proof'), null);
  const c = inbound.bindExecutorOwner(input, 'owner-2');
  assert.equal(guard.current(), false);
  c();
  const d = inbound.bindExecutorOwner(input, host.deviceId);
  const proofGuard = inbound.live()!.capture(input, 'proof')!;
  const writes = exec.state.captures;
  exec.state.held = true;
  assert.equal(proofGuard.current(), true);
  assert.equal(exec.state.captures, writes);
  d();
});

test('composed encrypted share admission approves authorized guests and rejects unauthorized, revoked, switched-owner, held, unreadable, and non-share requests', async () => {
  const { owner, host } = world();
  const state = {
    scope: 'owner-a:1' as string | null,
    device: host.deviceId as string | null,
    official: base as string | null,
    revision: 1,
    held: false,
    authority: 1,
    linkedVerdict: null as boolean | null,
    linkedThrows: false,
    nativeRoutes: new Set<string>(['native-share']),
    routeViewThrows: false,
    ready: true,
    authorizedPeers: new Set<string>([
      providerShareGuestPeer('native-share', 'member-1', 'guest-1'),
      providerShareGuestPeer('linked-share', 'member-1', 'guest-1'),
    ]),
    refreshCalls: 0,
    onRefresh: async () => undefined as void,
    supportsLinked: true,
    delegatedMember: false,
  };
  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => composeHostProviderShareLinkedInbound({
    scope: eager, device: eager, official: eager, policyRevision: eager, held: eager,
    node: eager, linked: eager, routeView: eager, guests: eager,
    authority: { capture: eager }, reserve: eager,
  }));

  const composed = composeHostProviderShareLinkedInbound({
    scope: () => state.scope,
    device: () => state.device,
    official: () => state.official,
    policyRevision: () => state.revision,
    held: () => state.held,
    node: () => ({
      ...owner.node,
      currentMember: () => {
        const api = owner.node.currentMember();
        if (!api || !state.delegatedMember) return api;
        return Object.assign(Object.create(Object.getPrototypeOf(api)), api, { delegation: { id: 'delegated-client' } });
      },
      supportsLinkedProviderShares: (url, root) => state.supportsLinked && url === base && root === owner.node.currentMember()!.rootPublicKey,
    }),
    linked: () => {
      if (state.linkedThrows) throw new Error('LINKED_VAULT_UNREADABLE');
      return {
        admission: () => state.linkedVerdict,
        executorSource: () => null,
      };
    },
    routeView: () => {
      if (state.routeViewThrows) throw new Error('SHARING_VAULT_UNREADABLE');
      return { route: shareId => (state.nativeRoutes.has(shareId) ? true : null) };
    },
    guests: () => ({
      async refresh() {
        state.refreshCalls++;
        await state.onRefresh();
      },
      ready: () => state.ready,
      authorize: controller => (state.authorizedPeers.has(controller) ? { shareId: 'ok' } : null),
    }),
    authority: {
      capture() {
        const epoch = state.authority;
        return { check() { if (state.held || state.authority !== epoch) throw new Error('AUTHORITY_LOST'); } };
      },
    },
    reserve: () => ({ settle() {} }),
  });

  const nativeReq = request({ resourceId: 'native-share' });
  const linkedReq = request({ resourceId: 'linked-share' });

  assert.equal(await composed.authorize(nativeReq), true);
  assert.equal(state.refreshCalls, 1);

  state.linkedVerdict = true;
  assert.equal(await composed.authorize(linkedReq), true);
  assert.equal(state.refreshCalls, 2);

  state.linkedVerdict = false;
  assert.equal(await composed.authorize(linkedReq), false);
  state.linkedVerdict = null;

  assert.equal(await composed.authorize(request({ resourceId: 'unknown-share' })), false);
  assert.equal(await composed.authorize(request({ resourceId: 'native-share', guestDeviceId: 'stranger-guest' })), false);
  assert.equal(await composed.authorize(request({ resourceId: 'native-share', hostDeviceId: 'other-host' })), false);
  assert.equal(await composed.authorize(request({ resourceId: 'native-share', networkId: 'account:other' })), false);

  state.authorizedPeers.delete(providerShareGuestPeer('native-share', 'member-1', 'guest-1'));
  assert.equal(await composed.authorize(nativeReq), false);
  state.authorizedPeers.add(providerShareGuestPeer('native-share', 'member-1', 'guest-1'));

  state.ready = false;
  assert.equal(await composed.authorize(nativeReq), false);
  state.ready = true;

  assert.equal(await composed.authorize(request({ kind: 'shared-task' } as unknown as Partial<DelegationRequest>)), false);
  assert.equal(await composed.authorize(request({ kind: 'other' } as unknown as Partial<DelegationRequest>)), false);

  state.held = true;
  assert.equal(await composed.authorize(nativeReq), false);
  assert.equal(composed.supportsLinked(base, owner.node.currentMember()!.rootPublicKey), false);
  state.held = false;
  assert.equal(composed.supportsLinked(base, owner.node.currentMember()!.rootPublicKey), true);

  state.onRefresh = async () => { state.held = true; };
  assert.equal(await composed.authorize(nativeReq), false);
  state.held = false;
  state.onRefresh = async () => { state.scope = 'owner-b:2'; };
  assert.equal(await composed.authorize(nativeReq), false);
  state.scope = 'owner-a:1';
  state.onRefresh = async () => { state.authority++; };
  assert.equal(await composed.authorize(nativeReq), false);
  state.onRefresh = async () => { throw new Error('ROSTER_UNREADABLE'); };
  assert.equal(await composed.authorize(nativeReq), false);
  state.onRefresh = async () => undefined;

  state.routeViewThrows = true;
  assert.equal(await composed.authorize(nativeReq), false);
  state.routeViewThrows = false;

  state.linkedThrows = true;
  assert.equal(await composed.authorize(linkedReq), false);
  state.linkedThrows = false;

  state.delegatedMember = true;
  assert.equal(await composed.authorize(nativeReq), false);
  state.delegatedMember = false;

  state.onRefresh = async () => { state.nativeRoutes.delete('native-share'); };
  assert.equal(await composed.authorize(nativeReq), false);
  state.nativeRoutes.add('native-share');
  state.onRefresh = async () => { state.routeViewThrows = true; };
  assert.equal(await composed.authorize(nativeReq), false);
  state.routeViewThrows = false;
  state.onRefresh = async () => undefined;

  assert.equal(await composed.authorize(nativeReq), true);
});

test('missing relay linked-provider-shares-v1 capability reports relay-unsupported and leaves normal Device Link guest access intact', async () => {
  const { owner, host } = world();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linked-cap-fallback-'));
  let capabilityAvailable = false;
  const guestPeer = providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);
  const authorizedGuests = new Set<string>([guestPeer]);
  const api = owner.node.currentMember()!;
  try {
    const composed = composeHostProviderShareLinkedInbound({
      scope: () => 'owner-a:1',
      device: () => host.deviceId,
      official: () => base,
      policyRevision: () => 1,
      held: () => false,
      node: () => ({
        ...owner.node,
        supportsLinkedProviderShares: (url, root) => capabilityAvailable && url === base && root === api.rootPublicKey,
      }),
      linked: () => null,
      routeView: () => ({ route: () => null }),
      guests: () => ({
        async refresh() {},
        authorize: controller => (authorizedGuests.has(controller) ? { shareId: input.shareId } : null),
      }),
      authority: { capture: () => ({ check() {} }) },
      reserve: () => ({ settle() {} }),
    });
    const linkedHost = createHostProviderShareLinkedHost({
      profile,
      owner: () => 'owner-a',
      scope: () => 'owner-a:1',
      codec: () => ({
        encrypt: plain => plain,
        decrypt: cipher => cipher,
      }),
      network: {
        device: () => host.deviceId,
        realm: () => 'global',
        official: () => base,
        member: () => api,
        supportsLinked: (url, root) => composed.supportsLinked(url, root),
        fetch: async () => { throw new Error('unexpected network'); },
        identityCard: async () => { throw new Error('unexpected identityCard'); },
      },
      authority: { capture: () => ({ check() {} }) },
      executors: { invalidate() {} },
    });
    assert.equal(composed.supportsLinked(base, api.rootPublicKey), false);
    const guestIdentity = generateIdentity(input.guestDeviceId);
    const linkReply = await linkedHost.link(guestPeer, {
      version: 1,
      signingKey: guestIdentity.signingKey,
      transportKey: guestIdentity.transportKey,
    });
    assert.deepEqual(linkReply, { unavailable: 'relay-unsupported' });
    assert.equal(authorizedGuests.has(guestPeer), true);
    capabilityAvailable = true;
    assert.equal(composed.supportsLinked(base, api.rootPublicKey), true);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
