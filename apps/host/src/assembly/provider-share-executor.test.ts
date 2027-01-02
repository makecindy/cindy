import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  createPrivateNetwork, createDelegation, generateIdentity, issueCertificate, verifyDelegation, type Delegation,
} from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../desktop/src/main/device-link/agentNetSharing.js';
import { createVaultRouteReader } from '../agent/wave4/providerShareVaultRoutesCore.js';
import { createHostAgentNetShareRoutes } from '../agent/wave4/agentNetShareRoutesCore.js';
import { createHostProviderShareExecutor, type HostExecutorScope } from './provider-share-executor.js';

const input = { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-1', executorDeviceId: 'worker-1' };
const base = 'https://relay.example';
const denied = /AGENT_NET_SHARING_HOST_UNAVAILABLE/;

function setup(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-executors-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { root, identity: host, bootstrap } = createPrivateNetwork('local', generateIdentity('host-1'));
  const { networkId, rootPublicKey, ownerCertificate } = bootstrap;
  const worker = generateIdentity(input.executorDeviceId), guest = generateIdentity(input.guestDeviceId);
  const issue = (identity: typeof worker, subject = ownerCertificate.subject) =>
    issueCertificate(root, { networkId, subject, identity, role: 'member' });
  const executorCertificate = issue(worker);
  const route: AgentNetSharingRoute = { v: 3, kind: 'provider-share', resourceId: input.shareId, server: base,
    networkId, rootPublicKey, hostDeviceId: host.deviceId, region: 'global' };
  const delegation = (lifetimeMs = 120_000) => createDelegation(host, ownerCertificate, { kind: 'provider-share',
    resourceId: input.shareId, guest, scope: { memberId: input.memberId, guestSubject: 'guest', memberVersion: 1 }, lifetimeMs });
  const state = {
    grant: delegation(), certificate: executorCertificate, visible: true, connected: true, hold: false,
    enabled: true, revision: 1, permitted: true, signed: 0, requests: 0, reads: 0,
    prepare: (): unknown => ({ delegation: state.grant, executorCertificate: state.certificate }),
    reply: (): unknown => {
      const entry = state.grant.executors?.[0];
      return entry ? { active: true, delegation: state.grant, executorCertificate: entry.certificate,
        generation: entry.generation, expiresAt: entry.expiresAt, ownerDeviceId: host.deviceId } : { active: false };
    },
    onRequest: async (_path: string) => {},
    onWrite: async (_next: Delegation): Promise<Response | null> => null,
    target: (): unknown => state.visible ? state.grant : null,
  };
  const send: typeof fetch = async (url, options) => {
    assert.equal(url, base + '/api/agent-net/grants');
    const { delegation: next, previousSignature } = JSON.parse(String(options?.body));
    assert.equal(previousSignature, state.grant.signature);
    assert.ok(verifyDelegation(rootPublicKey, next));
    state.signed++;
    const response = await state.onWrite(next);
    if (response) return response;
    state.grant = next;
    return Response.json({ delegation: next });
  };
  const owner = new AgentNetClient(base, host, ownerCertificate, rootPublicKey, undefined, { fetch: send });
  const executor = new AgentNetClient(base, worker, executorCertificate, rootPublicKey, undefined, { fetch: send });
  function device(client: AgentNetClient) {
    const pending = new Set<string>();
    const scope: HostExecutorScope = {
      reserve(task) {
        assert.equal(task.route.hostDeviceId, host.deviceId);
        assert.deepEqual(task.input, input);
        assert.ok(task.expiresAt > Date.now());
        return { settle(result) {
          if (result === 'cleanup') pending.add(task.generation);
        } };
      },
      device: client.identity.deviceId,
      source: {
        profile, device: client.identity.deviceId, owner: client.identity.deviceId, check() {},
        codec: {
          encrypt: plain => Buffer.from(plain).toString('base64'),
          decrypt: cipher => Buffer.from(cipher, 'base64').toString(),
        },
        network: {
          service: () => null, allowLegacy: () => false, encryptedActive: () => true, member: () => client,
          serverRoot: base, app: 'cindy', realm: 'global', displayName: () => null,
          identityCard: async () => { throw new Error('unexpected identity card'); },
          createWebSocket: () => { throw new Error('unexpected socket'); },
          fetch: async (url, options) => {
            const resource = String(url);
            assert.ok(resource.startsWith(base + '/api/agent-net/private-sharing/provider-shares/delegations/'));
            assert.deepEqual(JSON.parse(String(options?.body)), input);
            state.requests++;
            await state.onRequest(resource);
            const response = resource.endsWith('/prepare') ? state.prepare() : state.reply();
            return response instanceof Response ? response : Response.json(response);
          },
        },
      },
      enabled: () => state.enabled,
      capture() {
        if (!state.permitted) return null;
        const version = state.revision;
        return { current: () => version === state.revision && state.permitted, admit() {
          if (state.hold) throw new Error('HOLD');
        } };
      },
      relay: () => ({
        connected: () => state.connected,
        target(peer) {
          assert.equal(peer, providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId));
          state.reads++;
          return state.target();
        },
      }),
    };
    const slot: { scope: HostExecutorScope | null } = { scope };
    const port = createHostProviderShareExecutor(() => slot.scope);
    const remember = (changes: Partial<AgentNetSharingRoute> = {}) =>
      createHostAgentNetShareRoutes(scope.source).remember({ ...route, ...changes });
    return { scope, port, slot, remember, pending };
  }
  const a = device(owner), b = device(executor);
  return { state, a, b, grant: async () => {
    const result = await a.port.grant(input);
    assert.ok(result);
    return result;
  }, owner, executor, issue, worker, route, delegation };
}

function ready(t: TestContext) {
  const f = setup(t);
  f.a.remember();
  f.b.remember();
  return f;
}

test('dormant assembly has no production import, registration, polling or default writer', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-executor(?![-\w])|providerShareExecutorCore|createProviderShareExecutorCore|createHostProviderShareExecutor/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), ['agent/wave4/providerShareExecutorCore.ts', 'assembly/provider-share-executor.ts']
    .map(file => path.normalize(file)));
  for (const file of files) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
    /setInterval|setProviderShareAccess|registerHost|hostIpcEntries|hostIpcDomains/);
  assert.doesNotThrow(() => createHostProviderShareExecutor(() => { throw new Error('eager'); }));
});

test('missing fixed route never sends or persists a new route', async t => {
  const { a, b, state } = setup(t);
  assert.equal(await a.port.grant(input), null);
  assert.equal(await a.port.revoke({ ...input, generation: 'old' }), false);
  assert.equal(await b.port.check(input), null);
  assert.equal(b.port.proof(input), null);
  assert.equal(b.port.wait(input), null);
  assert.deepEqual(fs.readdirSync(a.scope.source.profile), []);
  assert.equal(state.requests, 0);
});

test('trusted member signs the grant, check and proof refer to the same generation', async t => {
  const { grant, b, state } = ready(t);
  const lease = await grant();
  assert.deepEqual(await b.port.check(input), { active: true, ownerDeviceId: 'host-1', proofId: state.grant.id, ...lease });
  assert.equal(b.port.proof(input)?.generation, lease.generation);
  assert.equal(b.port.proof(input, 'older'), null);
  assert.equal((await b.port.wait(input, lease.generation))?.expiresAt, lease.expiresAt);
  assert.equal(state.signed, 1);
});

test('older revoke cannot erase a replacement and cleanup remains possible when disabled', async t => {
  const { grant, a, b, state } = ready(t);
  const first = await grant(), next = await grant();
  assert.notEqual(first.generation, next.generation);
  assert.ok(await a.port.revoke({ ...input, generation: first.generation }));
  assert.equal(b.port.proof(input)?.generation, next.generation);
  assert.equal(state.signed, 2);
  state.enabled = false;
  assert.ok(await a.port.revoke({ ...input, generation: next.generation }));
  state.enabled = true;
  assert.deepEqual(await b.port.check(input), { active: false });
  assert.equal(b.port.proof(input), null);
  assert.equal(state.signed, 3);
});

test('refreshing the route from another assembly while preparing blocks the pending signature', async t => {
  const { a, state } = ready(t);
  state.onRequest = async () => { a.remember({ retired: true }); };
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.signed, 0);
});

test('generation changes during prepare reject the write', async t => {
  const { a, state } = ready(t);
  state.onRequest = async () => { state.revision++; };
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.signed, 0);
});

test('a hold before signing denies the write', async t => {
  const { a, state } = ready(t);
  state.onRequest = async () => { state.hold = true; };
  await assert.rejects(a.port.grant(input), /HOLD/);
  assert.equal(state.signed, 0);
});

test('hold alone after the write leaves the receipt valid', async t => {
  const { grant, state } = ready(t);
  state.onWrite = async () => { state.hold = true; return null; };
  const lease = await grant();
  assert.equal(lease.generation, state.grant.executors?.[0].generation);
});

test('owner replacement discards a committed receipt', async t => {
  const { a, state } = ready(t);
  state.onWrite = async () => { a.slot.scope = { ...a.scope }; return null; };
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.signed, 1);
});

test('scope disappearance fails closed before touching any route', async t => {
  const { a, state } = ready(t);
  a.slot.scope = null;
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.requests, 0);
});

test('missing admission does not enter prepare', async t => {
  const { a, state } = ready(t);
  state.permitted = false;
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.requests, 0);
});

test('disabled grant rejects without a request', async t => {
  const { a, state } = ready(t);
  state.enabled = false;
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.requests, 0);
});

test('guest routes are not execution sources', async t => {
  const { a, state } = setup(t);
  a.remember({ guest: true });
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.requests, 0);
});

test('executor cannot issue or revoke on the remote host route', async t => {
  const { b, state } = ready(t);
  await assert.rejects(b.port.grant(input), denied);
  await assert.rejects(b.port.revoke({ ...input, generation: 'other' }), denied);
  assert.equal(state.requests, 0);
});

test('proof and remote check require the local executor identity', async t => {
  const { b, state } = ready(t);
  const other = { ...input, executorDeviceId: 'another' };
  assert.throws(() => b.port.proof(other), denied);
  await assert.rejects(b.port.check(other), denied);
  assert.equal(state.reads + state.requests, 0);
});

test('cannot check a share without a trusted member', async t => {
  const { b, state } = ready(t);
  b.scope.source.network.member = () => null;
  await assert.rejects(b.port.check(input), denied);
  assert.equal(state.requests, 0);
});

test('member device must match the local device', async t => {
  const { a, executor, state } = ready(t);
  a.scope.source.network.member = () => executor;
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.requests, 0);
});

test('signing without explicit trusted transport is denied', async t => {
  const { a, owner, state } = ready(t);
  const unavailable = new AgentNetClient(base, owner.identity, owner.certificate, owner.rootPublicKey);
  a.scope.source.network.member = () => unavailable;
  await assert.rejects(a.port.grant(input), denied);
  assert.equal(state.requests, 0);
});

test('member certificate replacement invalidates the response', async t => {
  const { b, state, worker, issue, route } = ready(t);
  const replacement = new AgentNetClient(base, worker, issue(worker, 'different'), route.rootPublicKey);
  state.onRequest = async () => { b.scope.source.network.member = () => replacement; };
  await assert.rejects(b.port.check(input), denied);
});

test('mutation of caller input does not retarget a queued signature', async t => {
  const { a, state } = ready(t);
  const value = { ...input };
  const job = a.port.grant(value);
  value.memberId = 'wrong';
  assert.ok(await job);
  assert.equal(state.signed, 1);
});

test('ordered changes keep separate generations across simultaneous grants', async t => {
  const { grant, state } = ready(t);
  const [first, next] = await Promise.all([grant(), grant()]);
  assert.notEqual(first.generation, next.generation);
  assert.equal(state.grant.executors?.length, 1);
  assert.equal(state.grant.executors?.[0].generation, next.generation);
});

test('a queued grant cannot cross an authorization change', async t => {
  const { a, state } = ready(t);
  state.onWrite = async () => { state.revision++; return null; };
  const results = await Promise.allSettled([a.port.grant(input), a.port.grant(input)]);
  assert.deepEqual(results.map(row => row.status), ['rejected', 'rejected']);
  assert.equal(state.requests, 1);
  assert.equal(state.signed, 1);
});

test('clock retry must recheck write admission', async t => {
  const { a, state } = ready(t);
  state.onWrite = async () => {
    state.hold = true;
    return Response.json({ error: { code: 'PROOF_INVALID' } }, {
      status: 401, headers: { date: new Date(Date.now() + 90_000).toUTCString() },
    });
  };
  await assert.rejects(a.port.grant(input), /HOLD/);
  assert.equal(state.signed, 1);
});

test('grant conflict refreshes the trusted delegation before retry', async t => {
  const { grant, state } = ready(t);
  state.onWrite = async () => state.signed < 3 ? Response.json({ error: { code: 'GRANT_CHANGED' } }, { status: 409 }) : null;
  await grant();
  assert.equal(state.requests, 3);
  assert.equal(state.signed, 3);
});

test('revoke missing resource is idempotent but other failures propagate', async t => {
  const { a, state } = ready(t);
  state.prepare = () => Response.json({}, { status: 404 });
  const revoke = () => a.port.revoke({ ...input, generation: 'old' });
  assert.ok(await revoke());
  state.prepare = () => Response.json({}, { status: 503 });
  await assert.rejects(revoke(), /AGENT_NET_SHARING_FAILED/);
  assert.equal(state.signed, 0);
});

test('revoke requires a concrete generation', async t => {
  const { a, state } = ready(t);
  await assert.rejects(a.port.revoke({ ...input, generation: '' }), denied);
  assert.equal(state.requests, 0);
});

test('a near expiry lease is never submitted', async t => {
  const { a, state, delegation } = ready(t);
  state.grant = delegation(4000);
  await assert.rejects(a.port.grant(input), /LEASE_EXPIRING/);
  assert.equal(state.signed, 0);
});

test('prepare must return a structured response', async t => {
  const { a, state } = ready(t);
  state.prepare = () => null;
  await assert.rejects(a.port.grant(input), /UNTRUSTED_AGENT_NET_EXECUTOR/);
  assert.equal(state.signed, 0);
});

test('prepare rejects a different member subject', async t => {
  const { a, state, issue, worker } = ready(t);
  state.certificate = issue(worker, 'different');
  await assert.rejects(a.port.grant(input), /UNTRUSTED_AGENT_NET_EXECUTOR/);
  assert.equal(state.signed, 0);
});

test('invalid check responses never become an inactive result', async t => {
  const { b, state } = ready(t);
  for (const value of [null, [], {}, { active: 0 }, { active: 'true' }]) {
    state.reply = () => value;
    await assert.rejects(b.port.check(input), /UNTRUSTED_AGENT_NET_EXECUTOR/);
  }
});

test('matching check still requires the executor certificate', async t => {
  const { grant, b, state } = ready(t);
  await grant();
  const normal = state.reply();
  state.reply = () => Object.assign({}, normal, { executorCertificate: null });
  await assert.rejects(b.port.check(input), /UNTRUSTED_AGENT_NET_EXECUTOR/);
  state.reply = () => Object.assign({}, normal, { executorCertificate: { signature: 'other' } });
  await assert.rejects(b.port.check(input), /UNTRUSTED_AGENT_NET_EXECUTOR/);
});

test('pinned host mismatch discards a valid signed check and proof', async t => {
  const { a, b, grant } = setup(t);
  a.remember();
  b.remember({ hostDeviceId: 'different' });
  await grant();
  await assert.rejects(b.port.check(input), denied);
  assert.equal(b.port.proof(input), null);
});

test('a check cancelled during the read never returns the active response', async t => {
  const { b, grant, state } = ready(t);
  const control = new AbortController();
  await grant();
  state.onRequest = async () => { control.abort(); };
  await assert.rejects(b.port.check(input, control.signal), { name: 'AbortError' });
});

test('local proof binds the peer, member and guest', async t => {
  const { b, grant, state } = ready(t);
  await grant();
  b.scope.relay = () => ({ connected: () => true, target: () => state.grant });
  assert.equal(b.port.proof({ ...input, memberId: 'another' }), null);
  assert.equal(b.port.proof({ ...input, guestDeviceId: 'another' }), null);
});

test('unverified local proof is not a source of authority', async t => {
  const { b, grant, state } = ready(t);
  await grant();
  state.target = () => ({ ...state.grant, signature: 'invalid' });
  assert.equal(b.port.proof(input), null);
});

test('a replaced worker identity cannot reuse the old proof', async t => {
  const { b, grant, issue, route } = ready(t);
  await grant();
  const next = generateIdentity(input.executorDeviceId);
  const member = new AgentNetClient(base, next, issue(next), route.rootPublicKey);
  b.scope.source.network.member = () => member;
  assert.equal(b.port.proof(input), null);
});

test('offline proof lookup and wait do not poll or fetch', async t => {
  const { b, state } = ready(t);
  state.connected = false;
  assert.equal(b.port.proof(input), null);
  assert.equal(b.port.wait(input), null);
  assert.equal(state.reads + state.requests, 0);
});

test('waiting for a different generation can be cancelled', async t => {
  const { b, grant, state } = ready(t);
  await grant();
  const control = new AbortController();
  const waiting = b.port.wait(input, 'other', control.signal);
  assert.ok(waiting);
  control.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(state.reads, 1);
  assert.equal(b.port.wait(input, undefined, control.signal), null);
});

function keepAlive(t: TestContext) {
  // real-wait: 生产轮询计时器使用 unref，等待期间持续保活事件循环，测试结束立即清除
  const timer = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(timer));
}

test('a later matching proof completes the wait without network requests', async t => {
  keepAlive(t);
  const { grant, b, state } = ready(t);
  const lease = await grant();
  state.visible = false;
  const waiting = b.port.wait(input, lease.generation);
  state.visible = true;
  assert.equal((await waiting)?.generation, lease.generation);
  assert.equal(state.reads, 2);
  assert.equal(state.requests, 1);
});

test('waiting stops when the relay disconnects', async t => {
  keepAlive(t);
  const { b, state } = ready(t);
  const waiting = b.port.wait(input);
  state.connected = false;
  assert.equal(await waiting, null);
  assert.equal(state.reads, 1);
});

test('waiting does not consume a proof after a policy change', async t => {
  keepAlive(t);
  const { b, state } = ready(t);
  const waiting = b.port.wait(input);
  assert.ok(waiting);
  state.revision++;
  await assert.rejects(waiting, denied);
  assert.equal(state.reads, 1);
});

test('an undelivered grant keeps its original generation available for cleanup', async t => {
  const { a, b, state } = ready(t);
  state.onWrite = async () => { state.revision++; return null; };
  await assert.rejects(a.port.grant(input), denied);
  const proof = b.port.proof(input);
  assert.ok(proof);
  assert.deepEqual([...a.pending], [proof.generation]);
  state.onWrite = async () => null;
  assert.ok(await a.port.revoke({ ...input, generation: proof.generation }));
  assert.equal(b.port.proof(input), null);
});

test('after an owner change only the old scope retains the failed receipt', async t => {
  const { a, state } = ready(t);
  const other = ready(t);
  state.onWrite = async () => { a.slot.scope = other.a.scope; return null; };
  await assert.rejects(a.port.grant(input), denied);
  assert.deepEqual([...a.pending], [state.grant.executors?.[0].generation]);
  assert.equal(other.a.pending.size, 0);
  assert.equal(other.state.requests, 0);
});

test('cleanup after a lost receipt cannot replace or revoke the newer generation', async t => {
  const { a, b, grant, state } = ready(t);
  state.onWrite = async next => { state.grant = next; throw new Error('lost'); };
  await assert.rejects(a.port.grant(input), /lost/);
  const [generation] = a.pending;
  assert.equal(generation, b.port.proof(input)?.generation);
  state.onWrite = async () => null;
  const fresh = await grant();
  assert.deepEqual([...a.pending], [generation]);
  await a.port.revoke({ ...input, generation });
  assert.equal(b.port.proof(input)?.generation, fresh.generation);
});

test('a refused cleanup reservation prevents grant submission', async t => {
  const { a, state } = ready(t);
  a.scope.reserve = () => { throw new Error('cleanup full'); };
  await assert.rejects(a.port.grant(input), /cleanup full/);
  assert.equal(state.signed, 0);
});

test('a stale not found result cannot be consumed as route evidence', async t => {
  const { b, state } = ready(t);
  state.onRequest = async () => { state.revision++; };
  state.reply = () => Response.json({}, { status: 404 });
  await assert.rejects(b.port.check(input), denied);
});

test('a commit while held does not schedule compensation', async t => {
  const { grant, a, state } = ready(t);
  state.onWrite = async () => { state.hold = true; return null; };
  await grant();
  assert.equal(a.pending.size, 0);
});

test('a refused submission after reservation keeps the cleanup bound to the original device', async t => {
  const { a, state } = ready(t);
  const reserve = a.scope.reserve;
  a.scope.reserve = task => {
    state.hold = true;
    return reserve(task);
  };
  await assert.rejects(a.port.grant(input), /HOLD/);
  assert.equal(a.pending.size, 1);
  assert.equal(state.signed, 0);
});

test('the bound executor uses only its scoped read port and refuses another device', async t => {
  const { a, b, state } = ready(t);
  const { source, ...session } = a.scope;
  let store = source;
  let opens = 0;
  const scope = {
    ...session,
    access: {
      open(check: () => void) {
        opens++;
        return createVaultRouteReader({ ...store, check, codec: {
          decrypt: store.codec.decrypt, encrypt: () => assert.fail('executor must never save a seed'),
        } });
      },
    },
  };
  const executor = createHostProviderShareExecutor(() => scope);
  assert.ok(await executor.grant(input));
  assert.ok(opens > 0);
  assert.equal(state.signed, 1);
  store = b.scope.source;
  await assert.rejects(executor.grant(input), denied);
  assert.equal(state.signed, 1);
});
