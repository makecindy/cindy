import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  createDelegation, createPrivateNetwork, generateIdentity, issueCertificate, verifyDelegation, verifyRequestProof, type Delegation,
} from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { resetAgentNetClockOffsets } from '@cindy/agent-net-protocol';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { LinkedExecutorScope } from '../agent/wave4/providerShareLinkedExecutorCore.js';
import { createHostProviderShareLinkedExecutor } from './provider-share-linked-executor.js';

const input = { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-1', executorDeviceId: 'worker-1' };
const base = 'https://relay.example';
const denied = /AGENT_NET_LINKED_EXECUTOR_UNAVAILABLE/;
const conflict = (code = 'GRANT_CHANGED') => Response.json({ error: { code } }, { status: 409 });

function barrier() {
  let release!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  return { open, release };
}

function setup() {
  const host = generateIdentity('owner-1'), worker = generateIdentity('worker-1'), guest = generateIdentity('guest-1');
  const { root, bootstrap } = createPrivateNetwork('local', host);
  const { rootPublicKey } = bootstrap;
  const networkId = 'account:local';
  const issue = (identity: typeof worker, subject = 'local') =>
    issueCertificate(root, { networkId, subject, identity, role: identity === host ? 'owner' : 'member' });
  const ownerCert = issue(host), workerCert = issue(worker);
  const create = (lifetimeMs = 120_000, resourceId = input.shareId) => createDelegation(host, ownerCert, {
    kind: 'provider-share', resourceId, guest, scope: { memberId: input.memberId, guestSubject: 'guest', memberVersion: 1 },
    lifetimeMs,
  });
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  const route = { server: base, rootPublicKey, networkId, hostDeviceId: host.deviceId };
  const writes: Delegation[] = [], reads: string[] = [];
  const settled: Array<[string, string]> = [];
  const state = {
    grant: create(), revision: 0, held: false, enabled: true, connected: true, refreshes: 0, visible: false,
    registered: true, signingKey: guest.signingKey, transportKey: guest.transportKey,
    onRead: async (_url: string): Promise<Response | null> => null,
    onWrite: async (_next: Delegation): Promise<Response | null> => null,
    target: (): unknown => state.visible ? state.grant : null,
  };
  const send: typeof fetch = async (url, options) => {
    const resource = String(url).slice(base.length + '/api/agent-net'.length);
    assert.ok(String(url).startsWith(base + '/api/agent-net/grants'));
    if (options?.method === 'GET') {
      reads.push(resource);
      const result = await state.onRead(resource);
      return result ?? Response.json(resource === '/grants' ? { grants: [state.grant] } : { delegation: state.grant });
    }
    assert.equal(options?.method, 'POST');
    assert.equal(resource, '/grants');
    const { delegation, previousSignature } = JSON.parse(String(options?.body));
    assert.ok(verifyDelegation(rootPublicKey, delegation));
    writes.push(delegation);
    const result = await state.onWrite(delegation);
    if (result) return result;
    if (previousSignature !== state.grant.signature) return conflict();
    state.grant = delegation;
    return Response.json({ delegation });
  };
  const owner = new AgentNetClient(base, host, ownerCert, rootPublicKey, undefined, { fetch: send });
  const executor = new AgentNetClient(base, worker, workerCert, rootPublicKey, undefined, { fetch: send });
  function device(client: AgentNetClient) {
    const scope: LinkedExecutorScope = {
      device: client.identity.deviceId,
      official: () => base,
      client: () => client,
      route: () => route,
      capture() {
        const revision = state.revision;
        if (!state.enabled) return null;
        return { current: () => state.enabled && revision === state.revision, admit() {
          if (state.held) throw new Error('HOLD');
        } };
      },
      guest: () => state.registered ? state : null,
      certificate: id => id === worker.deviceId ? workerCert : null,
      reserve: task => ({ settle: outcome => { settled.push([task.generation, outcome]); } }),
      target(peer) {
        assert.equal(peer, providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId));
        return state.target();
      },
      connected: () => state.connected,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      refresh() { state.refreshes++; },
    };
    const slot: { current: LinkedExecutorScope | null } = { current: scope };
    const port = createHostProviderShareLinkedExecutor(() => slot.current);
    return { scope, slot, ...port };
  }
  const a = device(owner), b = device(executor);
  const grant = async () => {
    const result = await a.grant(input);
    assert.ok(result);
    return { ...input, ...result };
  };
  return { a, b, owner, executor, create, issue, worker, workerCert, route, state, writes, reads, settled, listeners, changed, grant };
}

test('linked executor assembly stays dormant with no production importer or polling', () => {
  const root = path.join(import.meta.dirname, '..');
  const sources = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-linked-executor|providerShareLinkedExecutorCore|createProviderShareLinkedExecutorCore|createHostProviderShareLinkedExecutor/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(sources.sort(), ['agent/wave4/providerShareLinkedExecutorCore.ts', 'assembly/provider-share-linked-executor.ts']
    .map(file => path.normalize(file)));
  for (const file of sources) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|setProviderShareAccess|registerHost|hostIpcEntries|hostIpcDomains|agentNetLinkedShares/);
  assert.doesNotThrow(() => createHostProviderShareLinkedExecutor(() => { throw new Error('eager'); }));
});

test('linked grants use the account client and executor proof follows exact generation', async () => {
  const { grant, state, b, a, writes, reads, settled } = setup();
  const lease = await grant();
  assert.equal(lease.linkedShareAgentNet, true);
  assert.equal(writes.length, 1);
  assert.deepEqual(reads, ['/grants']);
  assert.deepEqual(settled, [[lease.generation, 'delivered']]);
  state.visible = true;
  assert.equal(b.proof(input, lease.generation)?.delegation.signature, state.grant.signature);
  assert.equal(b.proof(input, 'other'), null);
  assert.equal(a.proof(input), null);
  assert.equal(await a.revoke(lease), true);
  assert.equal(b.proof(input), null);
  assert.equal(writes.length, 2);
});

test('ordered grant preserves the preceding executor without another list request', async () => {
  const { a, grant, issue, reads, writes, workerCert, state } = setup();
  const another = issue(generateIdentity('worker-2'));
  a.scope.certificate = id => id === another.deviceId ? another : workerCert;
  const entered = barrier(), resume = barrier();
  state.onWrite = async () => { entered.release(); await resume.open; return null; };
  const first = grant();
  await entered.open;
  const second = a.grant({ ...input, executorDeviceId: another.deviceId });
  await new Promise<void>(resolve => setImmediate(resolve));
  const count = writes.length;
  resume.release();
  assert.ok((await Promise.all([first, second]))[1]);
  assert.equal(count, 1);
  assert.deepEqual(reads, ['/grants']);
  assert.deepEqual(writes[1].executors?.map(e => e.certificate.deviceId), ['worker-1', 'worker-2']);
});

test('revoking a replaced generation never revokes the current one', async () => {
  const { a, grant, writes, state } = setup();
  const previous = await grant(), current = await grant();
  assert.equal(await a.revoke(previous), true);
  assert.equal(writes.length, 2);
  assert.equal(state.grant.executors?.[0].generation, current.generation);
});

test('revoke is scoped to linked leases even when membership has disappeared', async () => {
  const { a, grant, state, writes } = setup();
  const lease = await grant();
  state.registered = false;
  assert.equal(await a.revoke({ ...lease, linkedShareAgentNet: false }), false);
  assert.equal(writes.length, 1);
  await assert.rejects(a.revoke({ ...lease, generation: '' }), denied);
  assert.equal(await a.revoke(lease), true);
  assert.deepEqual(state.grant.executors, []);
});

test('conflicts re-read the conflicting grant and retire superseded reservations', async () => {
  const { grant, state, writes, reads, settled } = setup();
  state.onWrite = async () => writes.length === 1 ? conflict() : null;
  await grant();
  assert.deepEqual(reads, ['/grants', '/grants/' + state.grant.id]);
  assert.deepEqual(settled.map(item => item[1]), ['superseded', 'delivered']);
});

test('a disappeared grant id forces a fresh list', async () => {
  const { grant, state, writes, reads } = setup();
  state.onWrite = async () => writes.length === 1 ? conflict() : null;
  state.onRead = async url => url === '/grants' ? null : Response.json({}, { status: 404 });
  await grant();
  assert.equal(reads.length, 3);
  assert.equal(reads[2], '/grants');
});

test('grant exists conflicts refresh the list at most four times', async () => {
  const { grant, state, writes, reads } = setup();
  state.onWrite = async () => conflict('GRANT_EXISTS');
  await assert.rejects(grant(), /GRANT_EXISTS/);
  assert.equal(writes.length, 5);
  assert.deepEqual(reads, Array(5).fill('/grants'));
});

test('guest invalidation evicts only matching cache entries', async () => {
  const { grant, a, reads } = setup();
  await grant();
  a.invalidate(input.shareId, input.memberId, 'other');
  await grant();
  assert.equal(reads.length, 1);
  a.invalidate(input.shareId, input.memberId, input.guestDeviceId);
  await grant();
  assert.equal(reads.length, 2);
  a.invalidate(input.shareId);
  await grant();
  assert.equal(reads.length, 3);
});

test('missing linked route and unregistered guests do not reach the network', async () => {
  const { a, reads, state } = setup();
  state.registered = false;
  assert.equal(await a.grant(input), null);
  a.scope.route = () => null;
  assert.equal(await a.grant(input), null);
  await assert.rejects(a.revoke({ ...input, generation: 'old', linkedShareAgentNet: true }), denied);
  assert.deepEqual(reads, []);
});

for (const change of ['official', 'root', 'network', 'device', 'certificate', 'subject', 'permission', 'hold', 'missing'] as const) {
  test('grant refuses invalid ' + change + ' before directory access', async () => {
    const { a, state, route, executor, reads, worker, issue } = setup();
    if (change === 'official') a.scope.official = () => 'https://other.example';
    if (change === 'root') route.rootPublicKey = 'other';
    if (change === 'network') route.networkId = 'account:other';
    if (change === 'device') a.scope.client = () => executor;
    if (change === 'certificate') a.scope.certificate = () => issue(generateIdentity('other'));
    if (change === 'subject') a.scope.certificate = () => issue(worker, 'other');
    if (change === 'permission') state.enabled = false;
    if (change === 'hold') state.held = true;
    if (change === 'missing') a.slot.current = null;
    await assert.rejects(a.grant(input), change === 'hold' ? /HOLD/ : denied);
    assert.deepEqual(reads, []);
  });
}

for (const change of ['owner', 'scope', 'route', 'signing', 'transport', 'member', 'hold', 'signal'] as const) {
  test('directory response after ' + change + ' change cannot sign', async () => {
    const { a, route, state, writes } = setup();
    const controller = new AbortController();
    state.onRead = async () => {
      if (change === 'owner') state.revision++;
      if (change === 'scope') a.slot.current = { ...a.scope };
      if (change === 'route') route.hostDeviceId = 'different';
      if (change === 'signing') state.signingKey = 'rotated';
      if (change === 'transport') state.transportKey = 'rotated';
      if (change === 'member') state.registered = false;
      if (change === 'hold') state.held = true;
      if (change === 'signal') controller.abort();
      return null;
    };
    await assert.rejects(a.grant(input, controller.signal));
    assert.equal(writes.length, 0);
  });
}

for (const change of ['signing', 'transport', 'share', 'member', 'guest', 'signature', 'expiry'] as const) {
  test('unusable delegation for ' + change + ' never submits', async () => {
    const { a, state, create, writes } = setup();
    if (change === 'signing') state.signingKey = 'rotated';
    if (change === 'transport') state.transportKey = 'rotated';
    if (change === 'share') state.grant = create(120_000, 'share-2');
    if (change === 'signature') state.grant.signature = 'invalid';
    if (change === 'expiry') state.grant = create(4200);
    const memberId = change === 'member' ? 'other' : input.memberId;
    const guestDeviceId = change === 'guest' ? 'other' : input.guestDeviceId;
    a.scope.target = peer => {
      assert.equal(peer, providerShareGuestPeer(input.shareId, memberId, guestDeviceId));
      return null;
    };
    assert.equal(await a.grant({ ...input, memberId, guestDeviceId }), null);
    assert.equal(writes.length, 0);
  });
}

test('clock adjustment cannot issue a second request after losing write permission', async () => {
  const { grant, state, writes, settled } = setup();
  state.onWrite = async () => {
    state.held = true;
    return Response.json({ error: { code: 'PROOF_INVALID' } }, {
      status: 401, headers: { date: new Date(Date.now() + 90_000).toUTCString() },
    });
  };
  await assert.rejects(grant(), /HOLD/);
  assert.equal(writes.length, 1);
  assert.equal(settled[0][1], 'cleanup');
});

function serveSkewedLinkedExecutorRelay(owner: AgentNetClient, initial: Delegation, serverNow: number) {
  let saved = initial;
  const reads: string[] = [];
  const headers = { date: new Date(serverNow).toUTCString() };
  const send: typeof fetch = async (url, options) => {
    const target = new URL(String(url)), method = options?.method ?? 'GET', bodyText = typeof options?.body === 'string' ? options.body : '';
    const auth = new Headers(options?.headers).get('authorization') ?? '';
    const proof = auth.startsWith('AgentNet ')
      ? (JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: unknown }).proof
      : null;
    if (!proof || !verifyRequestProof(owner.identity.signingKey, proof, method, target.pathname, bodyText, serverNow)) {
      return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers });
    }
    if (target.pathname === '/api/agent-net/grants' && method === 'GET') {
      reads.push(target.pathname);
      return Response.json({ grants: [saved] }, { headers });
    }
    if (target.pathname === '/api/agent-net/grants' && method === 'POST') {
      const { delegation, previousSignature } = JSON.parse(bodyText) as { delegation: Delegation; previousSignature?: string };
      if (!verifyDelegation(owner.rootPublicKey, delegation, serverNow)) {
        return Response.json({ error: { code: 'GRANT_INVALID' } }, { status: 403, headers });
      }
      if (previousSignature !== undefined && previousSignature !== saved.signature) {
        return Response.json({ error: { code: 'GRANT_CHANGED' } }, { status: 409, headers });
      }
      saved = delegation;
      return Response.json({ delegation: saved }, { headers });
    }
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404, headers });
  };
  return { send, reads, current: () => saved };
}

test('a cached grant re-signs after the local clock jumps forward by 135s', async t => {
  const serverNow = new Date('2026-12-23T05:00:00.000Z').getTime(), skewMs = 135_000;
  t.mock.timers.enable({ apis: ['Date'], now: serverNow });
  resetAgentNetClockOffsets();
  const { a, owner, state, create } = setup();
  state.grant = create(600_000);
  const relay = serveSkewedLinkedExecutorRelay(owner, state.grant, serverNow);
  const skewed = new AgentNetClient(base, owner.identity, owner.certificate, owner.rootPublicKey, undefined, { fetch: relay.send });
  a.scope.client = () => skewed;
  try {
    const first = await a.grant(input);
    assert.ok(first);
    assert.deepEqual(relay.reads, ['/api/agent-net/grants']);
    t.mock.timers.setTime(serverNow + skewMs);
    const second = await a.grant(input);
    assert.ok(second);
    assert.notEqual(second.generation, first.generation);
    assert.deepEqual(relay.reads, ['/api/agent-net/grants']);
    assert.ok(relay.current().issuedAt <= serverNow + 30_000);
    assert.equal(relay.current().executors?.[0]?.generation, second.generation);
  } finally { resetAgentNetClockOffsets(); }
});

test('a cached grant accepts a fresh certificate after the local clock recovers', async t => {
  const serverNow = new Date('2026-12-23T05:00:00.000Z').getTime(), skewMs = 135_000;
  t.mock.timers.enable({ apis: ['Date'], now: serverNow });
  resetAgentNetClockOffsets();
  const { a, owner, state, create, issue, worker } = setup();
  state.grant = create(600_000);
  let relay = serveSkewedLinkedExecutorRelay(owner, state.grant, serverNow);
  const skewed = new AgentNetClient(base, owner.identity, owner.certificate, owner.rootPublicKey, undefined, { fetch: (url, options) => relay.send(url, options) });
  a.scope.client = () => skewed;
  try {
    const first = await a.grant(input);
    assert.ok(first);
    assert.deepEqual(relay.reads, ['/api/agent-net/grants']);
    t.mock.timers.setTime(serverNow + skewMs);
    skewed.syncClockOffsetFromDate(new Date(serverNow).toUTCString());
    t.mock.timers.setTime(serverNow + 110_000);
    const fresh = issue(worker);
    a.scope.certificate = id => id === worker.deviceId ? fresh : null;
    t.mock.timers.setTime(serverNow + 120_000);
    relay = serveSkewedLinkedExecutorRelay(owner, relay.current(), Date.now());
    const second = await a.grant(input);
    assert.ok(second);
    assert.notEqual(second.generation, first.generation);
    assert.deepEqual(relay.reads, []);
    assert.equal(relay.current().issuedAt, Date.now());
    assert.equal(relay.current().executors?.[0]?.generation, second.generation);
  } finally { resetAgentNetClockOffsets(); }
});

test('a cached grant re-signs when the local clock is 60s fast', async t => {
  const serverNow = new Date('2026-12-23T07:00:00.000Z').getTime(), skewMs = 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: serverNow });
  resetAgentNetClockOffsets();
  const { a, owner, state, create } = setup();
  state.grant = create(600_000);
  const relay = serveSkewedLinkedExecutorRelay(owner, state.grant, serverNow);
  const skewed = new AgentNetClient(base, owner.identity, owner.certificate, owner.rootPublicKey, undefined, { fetch: relay.send });
  a.scope.client = () => skewed;
  try {
    const first = await a.grant(input);
    assert.ok(first);
    t.mock.timers.setTime(serverNow + skewMs);
    const second = await a.grant(input);
    assert.ok(second);
    assert.notEqual(second.generation, first.generation);
    assert.deepEqual(relay.reads, ['/api/agent-net/grants']);
    assert.ok(relay.current().issuedAt <= serverNow + 30_000);
    assert.equal(relay.current().executors?.[0]?.generation, second.generation);
  } finally { resetAgentNetClockOffsets(); }
});

test('a cached revoke re-signs after the local clock jumps forward by 135s', async t => {
  const serverNow = new Date('2026-12-23T06:00:00.000Z').getTime(), skewMs = 135_000;
  t.mock.timers.enable({ apis: ['Date'], now: serverNow });
  resetAgentNetClockOffsets();
  const { a, owner, state, create } = setup();
  state.grant = create(600_000);
  const relay = serveSkewedLinkedExecutorRelay(owner, state.grant, serverNow);
  const skewed = new AgentNetClient(base, owner.identity, owner.certificate, owner.rootPublicKey, undefined, { fetch: relay.send });
  a.scope.client = () => skewed;
  try {
    const lease = await a.grant(input);
    assert.ok(lease);
    t.mock.timers.setTime(serverNow + skewMs);
    assert.equal(await a.revoke({ ...input, ...lease }), true);
    assert.deepEqual(relay.reads, ['/api/agent-net/grants']);
    assert.deepEqual(relay.current().executors, []);
  } finally { resetAgentNetClockOffsets(); }
});

test('post-commit hold alone preserves the original receipt', async () => {
  const { grant, state, settled } = setup();
  state.onWrite = async () => { state.held = true; return null; };
  const lease = await grant();
  assert.deepEqual(settled, [[lease.generation, 'delivered']]);
});

test('refused reservation prevents the grant from being sent', async () => {
  const { a, writes } = setup();
  a.scope.reserve = () => { throw new Error('reservation failed'); };
  await assert.rejects(a.grant(input), /reservation failed/);
  assert.equal(writes.length, 0);
});

for (const change of ['owner', 'scope', 'key', 'certificate', 'lost', 'mismatch', 'signal'] as const) {
  test('unconfirmed write after ' + change + ' retains cleanup for the submitted generation', async () => {
    const { a, worker, issue, state, writes, settled } = setup();
    const controller = new AbortController();
    state.onWrite = async () => {
      if (change === 'owner') state.revision++;
      if (change === 'scope') a.slot.current = null;
      if (change === 'key') state.transportKey = 'rotated';
      if (change === 'certificate') a.scope.certificate = () => issue(worker, 'different');
      if (change === 'lost') throw new Error('lost');
      if (change === 'mismatch') return Response.json({ delegation: state.grant });
      if (change === 'signal') controller.abort();
      return null;
    };
    await assert.rejects(a.grant(input, controller.signal));
    assert.equal(writes.length, 1);
    assert.deepEqual(settled, [[writes[0].executors![0].generation, 'cleanup']]);
  });
}

test('queued work captures the original guest authorization before the previous write returns', async () => {
  const { grant, state, writes } = setup();
  const entered = barrier(), resume = barrier();
  state.onWrite = async () => { entered.release(); await resume.open; return null; };
  const first = grant();
  await entered.open;
  const queued = grant();
  state.revision++;
  resume.release();
  await Promise.all([assert.rejects(first, denied), assert.rejects(queued, denied)]);
  assert.equal(writes.length, 1);
});

test('failed revoke needs a confirmed signed response', async () => {
  const { a, grant, state } = setup();
  const lease = await grant();
  state.onWrite = async () => Response.json({});
  await assert.rejects(a.revoke(lease), /UNCONFIRMED/);
});

test('malformed directory cannot count as successfully revoked', async () => {
  const { a, grant, state } = setup();
  const lease = await grant();
  a.invalidate(lease.shareId);
  state.onRead = async () => Response.json({ grants: null });
  await assert.rejects(a.revoke(lease), denied);
});

test('an executor proof must identify this guest and this device', async () => {
  const { b, grant, state } = setup();
  await grant();
  state.visible = true;
  for (const key of ['memberId', 'shareId', 'guestDeviceId', 'executorDeviceId']) {
    b.scope.target = () => state.grant;
    assert.equal(b.proof({ ...input, [key]: 'different' }), null);
  }
  state.connected = false;
  assert.equal(b.proof(input), null);
  state.connected = true;
  state.grant.signature = 'invalid';
  assert.equal(b.proof(input), null);
});

test('proof notification resolves only for the requested generation and releases the subscription', async () => {
  const { b, grant, state, listeners, changed } = setup();
  const first = await grant();
  state.visible = true;
  const waiting = b.wait(input, first.generation);
  assert.equal((await waiting).active, true);
  assert.equal(listeners.size, 0);
  state.visible = false;
  const pending = b.wait(input, first.generation);
  assert.equal(listeners.size, 1);
  state.visible = true;
  changed();
  assert.deepEqual(await pending, { active: true, ownerDeviceId: 'owner-1', generation: first.generation,
    expiresAt: first.expiresAt, proofId: state.grant.id });
  assert.equal(listeners.size, 0);
  assert.equal(state.refreshes, 0);
});

test('proof waiting refreshes once and ends at the deadline without polling', async t => {
  const { b, state, listeners } = setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = b.wait(input);
  t.mock.timers.tick(399);
  assert.equal(state.refreshes, 0);
  t.mock.timers.tick(1);
  assert.equal(state.refreshes, 1);
  t.mock.timers.tick(3600);
  assert.deepEqual(await pending, { active: false });
  assert.equal(state.refreshes, 1);
  assert.equal(listeners.size, 0);
});

for (const reason of ['owner', 'abort', 'offline'] as const) {
  test('proof wait closes on ' + reason, async () => {
    const { b, state, listeners, changed } = setup();
    const controller = new AbortController();
    const pending = b.wait(input, undefined, controller.signal);
    if (reason === 'abort') controller.abort();
    if (reason === 'owner') state.revision++;
    if (reason === 'offline') state.connected = false;
    changed();
    await assert.rejects(pending, reason === 'abort' ? /abort/i : reason === 'offline' ? /OFFLINE/ : denied);
    assert.equal(listeners.size, 0);
  });
}

test('a backwards clock cannot turn an active remote grant into a successful revoke', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const { grant, a, state, writes } = setup();
  t.mock.timers.setTime(now + 60_000);
  const lease = await grant();
  t.mock.timers.setTime(now + 15_000);
  await assert.rejects(a.revoke(lease), denied);
  assert.equal(writes.length, 1);
  t.mock.timers.setTime(now + 61_000);
  assert.equal(await a.revoke(lease), true);
  assert.deepEqual(state.grant.executors, []);
});

test('unverifiable directory entries never prove the lease absent', async () => {
  const { a, grant, state, writes } = setup();
  const lease = await grant();
  a.invalidate(lease.shareId);
  state.onRead = async () => Response.json({ grants: [{ ...state.grant, signature: 'bad' }] });
  await assert.rejects(a.revoke(lease), denied);
  state.onRead = async () => Response.json({ grants: [] });
  assert.equal(await a.revoke(lease), true);
  assert.equal(writes.length, 1);
});

test('a conflicting revoke cannot remove a newly issued generation', async () => {
  const { grant, state, a, writes, reads } = setup();
  const previous = await grant();
  const old = state.grant;
  const next = await grant();
  state.target = () => old;
  assert.equal(await a.revoke(previous), true);
  assert.equal(writes.length, 3);
  assert.equal(reads.at(-1), '/grants');
  assert.equal(state.grant.executors?.[0].generation, next.generation);
});

test('a changed certificate between reservation and transport never sends a grant', async () => {
  const { grant, a, writes, issue, worker } = setup();
  const reserve = a.scope.reserve;
  a.scope.reserve = task => {
    const replacement = issue(worker);
    a.scope.certificate = () => replacement;
    return reserve(task);
  };
  await assert.rejects(grant(), denied);
  assert.equal(writes.length, 0);
});

test('a rotated key discards a cached guest and refuses the old directory', async () => {
  const { grant, a, state, writes, reads } = setup();
  await grant();
  state.signingKey = 'new';
  assert.equal(await a.grant(input), null);
  assert.equal(writes.length, 1);
  assert.deepEqual(reads, ['/grants', '/grants']);
});

test('an in-flight proof event cannot deliver across a replaced owner', async () => {
  const { grant, b, state, changed } = setup();
  const lease = await grant();
  const pending = b.wait(input, lease.generation);
  state.visible = true;
  changed();
  b.slot.current = null;
  await assert.rejects(pending, denied);
});

test('a synchronous directory notification detaches the late subscription', async () => {
  const { grant, b, state } = setup();
  const lease = await grant();
  let closed = 0;
  b.scope.subscribe = listener => {
    state.visible = true;
    listener();
    return () => { closed++; };
  };
  assert.equal((await b.wait(input, lease.generation)).active, true);
  assert.equal(closed, 1);
});

test('another executor identity with the same device id cannot use the proof', async () => {
  const { grant, state, b, issue, route } = setup();
  const lease = await grant();
  state.visible = true;
  const replacement = generateIdentity(input.executorDeviceId);
  const client = new AgentNetClient(base, replacement, issue(replacement), route.rootPublicKey);
  b.scope.client = () => client;
  assert.equal(b.proof(input, lease.generation), null);
});
