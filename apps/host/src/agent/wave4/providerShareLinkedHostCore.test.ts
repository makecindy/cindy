import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AgentNetSharingError } from '@cindy/agent-net';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  LINKED_SHARES_LIMITS, fitHostedVaultBudget, type LinkedSharesVault,
} from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import { createProviderShareLinkedHost, type ProviderShareLinkedHostSources } from './providerShareLinkedHostCore.js';

const root = generateIdentity('network'), self = generateIdentity('host-device');
const official = 'https://agent-net.example';
const network = 'account:owner-1';
const guestA = generateIdentity('guest-a'), guestB = generateIdentity('guest-b');
const codec = {
  encrypt: (plain: string) => 'enc:' + Buffer.from(plain).toString('base64'),
  decrypt: (cipher: string) => { if (!cipher.startsWith('enc:')) throw new Error('bad'); return Buffer.from(cipher.slice(4), 'base64').toString(); },
};

type Call = { resource: string; body: unknown };

function memberClient(overrides: Partial<Record<string, unknown>> = {}) {
  const grants: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const api = {
    base: official, rootPublicKey: root.signingKey, delegation: undefined,
    identity: { deviceId: self.deviceId },
    certificate: { networkId: network, deviceId: self.deviceId, signature: 'cert-sig-1' },
    header: () => 'auth',
    async request(method: string, resource: string) {
      if (method === 'GET' && resource === '/grants') return { grants };
      if (method === 'DELETE') { deleted.push(resource); return {}; }
      throw new Error('unexpected ' + method + ' ' + resource);
    },
    ...overrides,
  };
  return { api: api as unknown as AgentNetClient, grants, deleted };
}

function fixture(options: { start?: string | null } = {}) {
  const file = { cipher: options.start ?? null as string | null, writes: 0 };
  const state = {
    scope: 'owner-1:gen-1' as string | null, now: 1_000_000, member: memberClient(), supports: true,
    capture: true, failCaptures: 0, lease: true, codec: true as boolean, onEncrypt: null as (() => void) | null, failWrites: 0,
  };
  const calls: Call[] = [];
  const invalidated: string[] = [];
  const warnings: string[] = [];
  const closed: string[] = [];
  const responses: Array<(call: Call) => unknown> = [];
  const sources: ProviderShareLinkedHostSources = {
    scope: () => state.scope,
    device: () => self.deviceId,
    realm: () => 'global',
    official: () => official,
    member: () => state.member.api,
    supportsLinked: () => state.supports,
    codec: () => (state.codec ? { encrypt: (plain: string) => { state.onEncrypt?.(); return codec.encrypt(plain); }, decrypt: codec.decrypt } : null),
    vault: () => ({
      id: 'owner-1-file',
      read: () => file.cipher,
      write(cipher, check) {
        check();
        if (state.failWrites > 0) { state.failWrites--; throw new Error('AGENT_NET_SHARING_VAULT_UNAVAILABLE'); }
        file.cipher = cipher; file.writes++;
      },
    }),
    authority: {
      capture() {
        if (state.failCaptures > 0) { state.failCaptures--; throw Object.assign(new Error('lease'), { code: 'WRITE_LEASE_LOST' }); }
        if (!state.capture) throw Object.assign(new Error('lease'), { code: 'WRITE_LEASE_LOST' });
        return { check() { if (!state.lease) throw Object.assign(new Error('lease'), { code: 'WRITE_LEASE_LOST' }); } };
      },
    },
    executors: { invalidate: (shareId, memberId, device) => { invalidated.push([shareId, memberId ?? '*', device ?? '*'].join('/')); } },
    business: (route, _member, seed, check) => ({
      async request(resource, init) {
        check();
        const call = { resource, body: init.body };
        calls.push(call);
        const respond = responses.shift();
        return respond ? respond(call) : {};
      },
      close() { closed.push(seed); },
    }),
    log: { info() {}, warn: message => { warnings.push(message); } },
    now: () => state.now,
  };
  const host = createProviderShareLinkedHost(sources);
  const saved = () => JSON.parse(codec.decrypt(file.cipher!)) as LinkedSharesVault;
  return { host, file, state, calls, invalidated, warnings, closed, responses, saved };
}

const keys = (identity: ReturnType<typeof generateIdentity>) => ({ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey });
const peer = (shareId: string, memberId: string, device: string) => providerShareGuestPeer(shareId, memberId, device);
function request(shareId: string, memberId: string, device: string, identity: ReturnType<typeof generateIdentity>,
  overrides: Partial<DelegationRequest> = {}): DelegationRequest {
  return { kind: 'provider-share', resourceId: shareId, networkId: network, hostDeviceId: self.deviceId, scope: { memberId },
    guestDeviceId: device, guestSigningKey: identity.signingKey, guestTransportKey: identity.transportKey, ...overrides } as DelegationRequest;
}

test('a confirmed guest is stored encrypted, admitted with its own keys and its earlier executor grants are dropped', async () => {
  const f = fixture();
  const result = await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  assert.deepEqual(result, { route: { server: official, networkId: network, rootPublicKey: root.signingKey, hostDeviceId: self.deviceId, region: 'global' } });
  assert.deepEqual(f.calls, [{ resource: '/api/device-link/provider-shares/linked', body: { shareId: 'share-1' } }]);
  assert.ok(f.file.cipher?.startsWith('enc:'));
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.guests.map(g => [g.memberId, g.deviceId, g.signingKey])]),
    [['share-1', [['member-a', 'device-a', guestA.signingKey]]]]);
  assert.deepEqual(f.invalidated, ['share-1/member-a/device-a']);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestB)), false);
  assert.equal(f.host.admission(request('share-1', 'member-b', 'device-a', guestA)), false);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA, { networkId: 'account:other' })), false);
  assert.equal(f.host.admission(request('share-2', 'member-a', 'device-a', guestA)), null);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA, { kind: 'shared-task' } as Partial<DelegationRequest>)), null);
  assert.equal(f.host.hosted('share-1'), true);
  assert.equal(f.host.hosted('share-2'), false);
});

test('a guest that links again with new keys replaces the old keys and invalidates its earlier grants', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestB));
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestB)), true);
  assert.deepEqual(f.invalidated, ['share-1/member-a/device-a', 'share-1/member-a/device-a']);
  assert.equal(f.saved().hosted[0]!.guests.length, 1);
});

test('the link answer tells the guest why Agent-Net is unavailable and stores nothing', async () => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void, unknown]> = [
    ['no member', f => { f.state.member = memberClient({ delegation: {} }); }, { unavailable: 'agent-net-off' }],
    ['private relay', f => { f.state.member = memberClient({ base: 'https://other.example' }); }, { unavailable: 'agent-net-off' }],
    ['public network', f => { f.state.member = memberClient({ certificate: { networkId: 'public:x', deviceId: self.deviceId, signature: 's' } }); },
      { unavailable: 'agent-net-off' }],
    ['unsupported', f => { f.state.supports = false; }, { unavailable: 'relay-unsupported' }],
    ['404', f => { f.responses.push(() => { throw new AgentNetSharingError(404, 'NOT_FOUND'); }); }, { unavailable: 'relay-unsupported' }],
    ['429', f => { f.responses.push(() => { throw new AgentNetSharingError(429, 'RATE', f.state.now + 90_000); }); },
      { unavailable: 'rate-limited', retryAfterMs: 90_000 }],
    ['429 bare', f => { f.responses.push(() => { throw new AgentNetSharingError(429, 'RATE'); }); }, { unavailable: 'rate-limited' }],
    ['limit', f => { f.responses.push(() => { throw new AgentNetSharingError(400, 'LINKED_SHARE_LIMIT'); }); }, { unavailable: 'limit-reached' }],
    ['409', f => { f.responses.push(() => { throw new AgentNetSharingError(409, 'CONFLICT'); }); }, { unavailable: 'limit-reached' }],
    ['500', f => { f.responses.push(() => { throw new AgentNetSharingError(500, 'BOOM'); }); }, { unavailable: 'link-failed' }],
  ];
  for (const [label, arrange, expected] of cases) {
    const f = fixture();
    arrange(f);
    assert.deepEqual(await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA)), expected, label);
    assert.equal(f.file.writes, 0, label);
    assert.deepEqual(f.invalidated, [], label);
  }
  const f = fixture();
  await assert.rejects(f.host.link(peer('share-1', 'member-a', 'device-a'), { ...keys(guestA), extra: 1 }), /INVALID_PARAMS/);
  await assert.rejects(f.host.link(providerShareGuestPeer('share-1', 'member-a', 'device-a').replace('guest', 'host'), keys(guestA)),
    /INVALID_PARAMS/);
});

test('linking writes only with the write authority, rechecked after the server answers', async () => {
  const f = fixture();
  f.state.capture = false;
  await assert.rejects(f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA)), { code: 'WRITE_LEASE_LOST' });
  assert.deepEqual(f.calls, []);
  f.state.capture = true;
  f.responses.push(() => { f.state.lease = false; return {}; });
  await assert.rejects(f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA)), { code: 'WRITE_LEASE_LOST' });
  assert.equal(f.file.writes, 0);
  assert.deepEqual(f.invalidated, []);
  f.state.lease = true;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), null);
});

test('a new owner generation retires the old state, closes its clients and loads its own vault', async () => {
  const f = fixture();
  f.responses.push(() => { f.state.scope = 'owner-1:gen-2'; return {}; });
  await assert.rejects(f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA)), /AGENT_NET_OWNER_CHANGED/);
  assert.equal(f.file.writes, 0);
  assert.equal(f.closed.length, 0);
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  f.state.scope = null;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), null);
  f.state.scope = 'owner-1:gen-3';
  assert.equal(f.host.hosted('share-1'), true);
  assert.equal(f.closed.length, 2);
  f.host.close();
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), null);
});

test('a vault the desktop changed meanwhile is never overwritten', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const other: LinkedSharesVault = { ...f.saved(), hosted: [] };
  f.file.cipher = codec.encrypt(JSON.stringify(other));
  await assert.rejects(f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB)), /AGENT_NET_LINKED_SHARES_CHANGED/);
  assert.deepEqual(f.saved().hosted, []);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), null);
});

test('an unreadable vault or a missing codec refuses everything without writing', async () => {
  const f = fixture({ start: 'garbage' });
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), null);
  await assert.rejects(f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA)), /UNREADABLE/);
  assert.equal(f.file.cipher, 'garbage');
  const g = fixture();
  g.state.codec = false;
  await assert.rejects(g.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA)), /UNAVAILABLE/);
  const invalid = fixture({ start: codec.encrypt(JSON.stringify({ version: 1, seed: 'short', hosted: [], joined: [] })) });
  assert.equal(invalid.host.hosted('share-1'), false);
  assert.ok(invalid.warnings.some(message => /UNREADABLE/.test(message)));
});

test('revoking a guest stops admission at once, saves the vault and withdraws only that guest’s grants', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB));
  f.invalidated.length = 0;
  f.state.member.grants.push(
    { id: 'g-a', kind: 'provider-share', resourceId: 'share-1', scope: { memberId: 'member-a' }, guestDeviceId: 'device-a' },
    { id: 'g-b', kind: 'provider-share', resourceId: 'share-1', scope: { memberId: 'member-b' }, guestDeviceId: 'device-b' },
    { id: 'g-t', kind: 'shared-task', resourceId: 'share-1', scope: { memberId: 'member-a' }, guestDeviceId: 'device-a' });
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-a', 'device-a'));
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.equal(f.host.admission(request('share-1', 'member-b', 'device-b', guestB)), true);
  assert.deepEqual(f.invalidated, ['share-1/member-a/device-a']);
  assert.deepEqual(f.state.member.deleted, ['/grants/g-a']);
  assert.deepEqual(f.saved().hosted[0]!.guests.map(g => g.memberId), ['member-b']);
});

test('without the write authority a revocation still stops admission but writes nothing and calls no server', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const writes = f.file.writes;
  f.state.member.grants.push({ id: 'g-a', kind: 'provider-share', resourceId: 'share-1', scope: { memberId: 'member-a' }, guestDeviceId: 'device-a' });
  f.state.capture = false;
  await f.host.revokeGuests(() => true);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.equal(f.file.writes, writes);
  assert.deepEqual(f.state.member.deleted, []);
  assert.ok(!f.warnings.some(message => /withdrawing/.test(message)));
  f.state.capture = true;
  await f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB));
  assert.deepEqual(f.saved().hosted[0]!.guests.map(g => g.memberId), ['member-b']);
});

test('shares the owner no longer has go pending, are unlinked on the server and survive a restart until then', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-a', 'device-a'), keys(guestA));
  f.invalidated.length = 0;
  f.calls.length = 0;
  f.responses.push(() => { throw new AgentNetSharingError(500, 'BOOM'); });
  const first = await f.host.reconcile(new Map([['share-2', new Set<string>()]]));
  assert.deepEqual(f.invalidated, ['share-1/*/*']);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.equal(f.host.hosted('share-1'), false);
  assert.deepEqual(f.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-1/remove']);
  assert.equal(first.nextAt, f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.length]), [['share-1', true, 0], ['share-2', false, 1]]);

  assert.deepEqual(await f.host.reconcile(new Map([['share-2', new Set<string>()]])), { nextAt: first.nextAt });
  assert.equal(f.calls.length, 1);

  const restarted = fixture({ start: f.file.cipher });
  const after = await restarted.host.reconcile(new Map([['share-2', new Set<string>()]]));
  assert.deepEqual(restarted.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-1/remove']);
  assert.equal(after.nextAt, null);
  assert.deepEqual(restarted.saved().hosted.map(h => h.shareId), ['share-2']);
});

test('a pending share on another network is dropped without a server call, and nothing is sent without the write authority', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  f.calls.length = 0;
  f.state.capture = false;
  assert.deepEqual(await f.host.reconcile(new Map()), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.saved().hosted[0]!.pendingUnlink, undefined);
  f.state.capture = true;
  f.state.member = memberClient({ certificate: { networkId: 'account:owner-2', deviceId: self.deviceId, signature: 'other' } });
  assert.deepEqual(await f.host.reconcile(new Map()), { nextAt: null });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.saved().hosted, []);
});

test('guest activity is kept in memory and saved at most once an hour and once every five minutes', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const writes = f.file.writes;
  const linkedAt = f.saved().hosted[0]!.guests[0]!.at;
  f.state.now += 1000;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.file.writes, writes);
  f.state.now += LINKED_SHARES_LIMITS.guestActivityPersistMs;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.file.writes, writes + 1);
  assert.ok(f.saved().hosted[0]!.guests[0]!.at > linkedAt);
  f.state.now += 1000;
  f.host.admission(request('share-1', 'member-a', 'device-a', guestA));
  f.state.now += LINKED_SHARES_LIMITS.guestActivityPersistMs;
  f.state.capture = false;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.file.writes, writes + 1);
});

test('the executor delegation reads the hosted route and the registered guest keys only while the share is live here', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const source = f.host.executorSource({ shareId: 'share-1', memberId: 'member-a', guestDeviceId: 'device-a' });
  assert.deepEqual(source, { route: { server: official, networkId: network, rootPublicKey: root.signingKey, hostDeviceId: self.deviceId },
    guest: { signingKey: guestA.signingKey, transportKey: guestA.transportKey } });
  assert.ok(Object.isFrozen(source!.route) && Object.isFrozen(source!.guest));
  assert.equal(f.host.executorSource({ shareId: 'share-1', memberId: 'member-b', guestDeviceId: 'device-a' })?.guest, null);
  assert.equal(f.host.executorSource({ shareId: 'share-2', memberId: 'member-a', guestDeviceId: 'device-a' }), null);
  f.state.member = memberClient({ rootPublicKey: generateIdentity('other-root').signingKey });
  assert.equal(f.host.executorSource({ shareId: 'share-1', memberId: 'member-a', guestDeviceId: 'device-a' }), null);
  f.state.member = memberClient();
  await f.host.reconcile(new Map());
  assert.equal(f.host.executorSource({ shareId: 'share-1', memberId: 'member-a', guestDeviceId: 'device-a' }), null);
});

test('the shared budget trims the least recently active guests, never the one just linked or a pending share', () => {
  const guest = (memberId: string, at: number) => ({ memberId, deviceId: 'd-' + memberId, signingKey: guestA.signingKey,
    transportKey: guestA.transportKey, at });
  const route = { server: official, networkId: network, rootPublicKey: root.signingKey, hostDeviceId: self.deviceId, region: 'global' as const };
  const vault: LinkedSharesVault = { version: 1, seed: 'A'.repeat(43), joined: [], hosted: [
    { shareId: 'share-1', route, guests: [guest('old', 1), guest('new', 3), guest('mid', 2)] },
    { shareId: 'share-2', route, guests: [guest('pending', 0)], pendingUnlink: true },
  ] };
  const size = (v: LinkedSharesVault) => 'x'.repeat(v.hosted.reduce((n, h) => n + h.guests.length, 0) * LINKED_SHARES_LIMITS.vaultBytes / 2);
  const fitted = fitHostedVaultBudget(vault, size, 'share-1', { memberId: 'new', deviceId: 'd-new' });
  assert.ok(fitted);
  assert.deepEqual(fitted.vault.hosted.map(h => h.guests.map(g => g.memberId)), [['new'], ['pending']]);
  assert.deepEqual(fitted.evicted.map(e => e.guest.memberId), ['old', 'mid']);
  assert.equal(fitHostedVaultBudget(vault, () => 'x'.repeat(LINKED_SHARES_LIMITS.vaultBytes + 1), 'share-1', { memberId: 'new', deviceId: 'd-new' }), null);
});

test('the linked host is loaded only by the share sources and the vault view, and has no channel of its own', () => {
  const src = path.join(import.meta.dirname, '..', '..');
  const users = fs.readdirSync(src, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /providerShareLinkedHostCore|provider-share-linked-host|createHostProviderShareLinkedHost/.test(fs.readFileSync(path.join(src, file), 'utf8')));
  assert.deepEqual(users.sort(), [path.join('agent', 'wave4', 'providerShareVaultLinkedCore.ts'),
    ...['provider-share-host-sources.ts', 'provider-share-linked-host.ts'].map(file => path.join('assembly', file))]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:agent-net-link:v1'), false);
});

test('a write authority lost while the vault is being encrypted stops the file replacement', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const before = f.file.cipher;
  f.state.onEncrypt = () => { f.state.lease = false; };
  await f.host.revokeGuests(() => true);
  assert.equal(f.file.cipher, before);
  assert.deepEqual(f.state.member.deleted, []);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
});

test('a revocation or unlink that could not be saved still holds after the vault is reopened, until a later save records it', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  const desktop = f.file.cipher;
  f.file.cipher = codec.encrypt(JSON.stringify({ ...f.saved(), seed: Buffer.alloc(32, 7).toString('base64url') }));
  f.state.member.grants.push({ id: 'g-a', kind: 'provider-share', resourceId: 'share-1', scope: { memberId: 'member-a' }, guestDeviceId: 'device-a' });
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-a', 'device-a'));
  assert.ok(f.warnings.some(message => /AGENT_NET_LINKED_SHARES_CHANGED/.test(message)));
  assert.deepEqual(f.state.member.deleted, ['/grants/g-a']);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  f.state.scope = 'owner-1:gen-2';
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);

  f.state.capture = false;
  await f.host.reconcile(new Map([['share-1', new Set<string>()]]));
  assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
  f.state.scope = 'owner-1:gen-3';
  assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
  assert.notEqual(f.file.cipher, desktop);

  f.state.capture = true;
  f.state.now += LINKED_SHARES_LIMITS.guestActivityPersistMs * 2;
  await f.host.reconcile(new Map([['share-1', new Set<string>()]]));
  const saved = f.saved();
  assert.deepEqual(saved.hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.map(g => g.memberId)]), [['share-1', false, []]]);
  assert.ok(f.calls.some(call => call.resource === '/api/device-link/provider-shares/linked/share-2/remove'));
  f.file.cipher = codec.encrypt(JSON.stringify(saved));
  f.state.scope = 'owner-1:gen-4';
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  f.state.scope = 'owner-1:gen-5';
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
});

test('grant withdrawal stops as soon as the write authority is lost while listing grants', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const listed = memberClient();
  listed.grants.push({ id: 'g-a', kind: 'provider-share', resourceId: 'share-1', scope: { memberId: 'member-a' }, guestDeviceId: 'device-a' });
  const list = listed.api.request.bind(listed.api);
  f.state.member = { ...listed, api: Object.assign(Object.create(Object.getPrototypeOf(listed.api)), listed.api, {
    async request(method: string, resource: string) {
      const result = await list(method, resource);
      if (method === 'GET') f.state.lease = false;
      return result;
    },
  }) as AgentNetClient };
  await f.host.revokeGuests(() => true);
  assert.deepEqual(listed.deleted, []);
  assert.ok(f.warnings.some(message => /withdrawing linked share grants failed/.test(message)));
});

test('a link answer that arrives after its guest was revoked or its share went pending does not bring the guest back', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  let answer!: () => void;
  f.responses.push(() => new Promise<void>(resolve => { answer = resolve; }));
  const relink = f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await new Promise(resolve => setImmediate(resolve));
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-a', 'device-a'));
  answer();
  assert.deepEqual(await relink, { unavailable: 'link-failed' });
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.deepEqual(f.saved().hosted[0]!.guests, []);

  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);

  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  f.responses.push(() => new Promise<void>(resolve => { answer = resolve; }));
  const pending = f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  await new Promise(resolve => setImmediate(resolve));
  f.responses.push(() => { throw new AgentNetSharingError(500, 'BOOM'); });
  await f.host.reconcile(new Map([['share-1', new Set<string>()]]));
  answer();
  assert.deepEqual(await pending, { unavailable: 'link-failed' });
  assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.length]), [['share-1', false, 1], ['share-2', true, 0]]);
});

test('a caller without the write authority never gets one recaptured behind its back', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  const writes = f.file.writes;
  f.state.member.grants.push({ id: 'g-a', kind: 'provider-share', resourceId: 'share-1', scope: { memberId: 'member-a' }, guestDeviceId: 'device-a' });
  f.state.failCaptures = 1;
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-a', 'device-a'));
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.equal(f.file.writes, writes);
  assert.deepEqual(f.state.member.deleted, []);
  f.calls.length = 0;
  f.state.failCaptures = 1;
  const result = await f.host.reconcile(new Map([['share-1', new Set<string>()]]));
  assert.deepEqual(result, { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  assert.equal(f.file.writes, writes);
  assert.deepEqual(f.calls, []);
  assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
});

test('pending unlinks that cannot advance still report when to try again', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  const member = f.state.member;
  f.state.member = memberClient({ delegation: true });
  assert.deepEqual(await f.host.reconcile(new Map()), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  assert.equal(f.saved().hosted[0]!.pendingUnlink, true);
  f.state.member = member;
  f.state.lease = false;
  f.state.now += 1;
  assert.deepEqual(await f.host.reconcile(new Map()), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  f.state.lease = true;
  f.state.now += LINKED_SHARES_LIMITS.unlinkRetryMs;
  assert.deepEqual(await f.host.reconcile(new Map()), { nextAt: null });
  assert.deepEqual(f.saved().hosted, []);
});

test('a cleanup or revocation that could not be saved is saved once the write authority is back, and retried until then', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  f.calls.length = 0;
  f.responses.push(() => { f.state.lease = false; return {}; });
  const first = await f.host.reconcile(new Map([['share-2', new Set<string>()]]));
  assert.deepEqual(f.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-1/remove']);
  assert.equal(first.nextAt, f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false]), [['share-1', true], ['share-2', false]]);
  assert.notEqual(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  f.state.now += 1;
  assert.deepEqual(await f.host.reconcile(new Map([['share-2', new Set<string>()]])), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  f.state.lease = true;
  await f.host.link(peer('share-3', 'member-c', 'device-c'), keys(guestA));
  f.state.lease = false;
  await f.host.revokeGuests(controller => controller === peer('share-2', 'member-b', 'device-b'));
  assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
  f.state.lease = true;
  f.calls.length = 0;
  assert.deepEqual(await f.host.reconcile(new Map([['share-2', new Set<string>()], ['share-3', new Set<string>()]])), { nextAt: null });
  assert.deepEqual(f.calls.filter(call => call.resource.endsWith('/remove')), []);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.map(g => g.memberId)]),
    [['share-2', false, []], ['share-3', false, ['member-c']]]);
  const restarted = fixture({ start: f.file.cipher });
  assert.equal(restarted.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
  assert.deepEqual(await restarted.host.reconcile(new Map([['share-2', new Set<string>()], ['share-3', new Set<string>()]])), { nextAt: null });
  assert.deepEqual(restarted.calls, []);
});

test('a revocation still unsaved when the owner generation changes is saved by the next reconcile once the write authority is back', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  f.state.capture = false;
  await f.host.revokeGuests(() => true);
  f.state.scope = 'owner-1:gen-2';
  const owned = new Map([['share-1', new Set<string>()]]);
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  assert.equal(f.saved().hosted[0]!.guests.length, 1);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  f.state.capture = true;
  const writes = f.file.writes;
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: null });
  assert.equal(f.file.writes, writes + 1);
  assert.equal(f.saved().hosted[0]!.guests.length, 0);
  const restarted = fixture({ start: f.file.cipher });
  assert.equal(restarted.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.deepEqual(await restarted.host.reconcile(owned), { nextAt: null });
});

test('an earlier change that keeps failing to save does not hold back denying, invalidating and retrying shares the owner lost', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  f.state.lease = false;
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-a', 'device-a'));
  f.invalidated.length = 0;
  f.calls.length = 0;
  const owned = new Map([['share-1', new Set<string>()]]);
  for (let round = 0; round < 3; round++) {
    f.state.now += 1;
    const { nextAt } = await f.host.reconcile(owned);
    assert.ok(nextAt !== null && nextAt > f.state.now && nextAt <= f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs, String(nextAt));
    assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
    assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  }
  assert.deepEqual(f.invalidated, ['share-2/*/*']);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.length]), [['share-1', false, 1], ['share-2', false, 1]]);
  f.state.lease = true;
  f.state.scope = 'owner-1:gen-2';
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: null });
  assert.deepEqual(f.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-2/remove']);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.guests.length]), [['share-1', 0]]);
  const restarted = fixture({ start: f.file.cipher });
  assert.equal(restarted.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.equal(restarted.host.admission(request('share-2', 'member-b', 'device-b', guestB)), null);
});

test('a share is only removed on the server once the vault that marks it for unlinking has been saved', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  f.calls.length = 0;
  const owned = new Map([['share-1', new Set<string>()]]);
  f.state.failWrites = 1;
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  f.state.failWrites = 1;
  f.state.now += 1;
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: f.state.now + LINKED_SHARES_LIMITS.unlinkRetryMs });
  assert.equal(f.calls.length, 0);
  assert.equal(f.host.admission(request('share-2', 'member-b', 'device-b', guestB)), false);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false]), [['share-1', false], ['share-2', false]]);
  f.state.now += 1;
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: null });
  assert.deepEqual(f.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-2/remove']);
  assert.deepEqual(f.saved().hosted.map(h => h.shareId), ['share-1']);
});

test('a pending unlink the desktop re-registered after a failed removal is reread from the vault and never sent to the server', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  const active = f.saved();
  f.calls.length = 0;
  f.responses.push(() => { throw new AgentNetSharingError(500, 'BOOM'); });
  const first = await f.host.reconcile(new Map([['share-2', new Set<string>()]]));
  assert.deepEqual(f.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-1/remove']);
  assert.equal(f.saved().hosted.find(h => h.shareId === 'share-1')?.pendingUnlink, true);
  f.file.cipher = codec.encrypt(JSON.stringify(active));
  f.calls.length = 0;
  f.state.now = first.nextAt!;
  const owned = new Map([['share-1', new Set<string>()], ['share-2', new Set<string>()]]);
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: null });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.length]), [['share-1', false, 1], ['share-2', false, 1]]);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.host.hosted('share-1'), true);
});

test('a save of unsaved changes that finds the desktop changed the vault reopens it and saves the revocation on top', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  f.state.capture = false;
  await f.host.revokeGuests(() => true);
  f.state.capture = true;
  const desktop = f.saved();
  desktop.hosted.push({ ...desktop.hosted[0]!, shareId: 'share-9' });
  f.file.cipher = codec.encrypt(JSON.stringify(desktop));
  const owned = new Map([['share-1', new Set<string>()], ['share-9', new Set<string>()]]);
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: null });
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.guests.length]), [['share-1', 0], ['share-9', 1]]);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
});

test('a guest that links on a new route invalidates the share’s guests it leaves behind', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB));
  f.invalidated.length = 0;
  f.state.member = memberClient({ certificate: { networkId: 'account:owner-2', deviceId: self.deviceId, signature: 'other' } });
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  assert.deepEqual(f.invalidated.sort(), ['share-1/member-a/device-a', 'share-1/member-b/device-b']);
  assert.deepEqual(f.saved().hosted[0]!.guests.map(g => g.memberId), ['member-a']);
});

test('an activity save that finds the desktop changed the vault decides admission from the fresh vault', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB));
  f.state.now += 1000;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.host.admission(request('share-1', 'member-b', 'device-b', guestB)), true);
  const revoked = f.saved();
  revoked.hosted[0]!.guests = revoked.hosted[0]!.guests.filter(g => g.memberId !== 'member-a');
  f.file.cipher = codec.encrypt(JSON.stringify(revoked));
  const writes = f.file.writes;
  f.state.now += LINKED_SHARES_LIMITS.guestActivityPersistMs;
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.ok(f.warnings.some(message => /AGENT_NET_LINKED_SHARES_CHANGED/.test(message)));
  assert.equal(f.file.writes, writes);
  assert.equal(f.host.admission(request('share-1', 'member-b', 'device-b', guestB)), true);
});

test('a share the owner owns again after the switch went off and on is not unlinked on the server, even when the desktop re-registered it meanwhile', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  f.state.capture = false;
  await f.host.reconcile(new Map());
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), false);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false]), [['share-1', false], ['share-2', false]]);

  f.state.scope = 'owner-1:gen-2';
  const desktop = f.saved();
  desktop.hosted = desktop.hosted.map(h => h.shareId === 'share-1'
    ? { ...h, guests: [{ ...h.guests[0]!, memberId: 'member-c', deviceId: 'device-c' }] } : h);
  f.file.cipher = codec.encrypt(JSON.stringify(desktop));
  assert.equal(f.host.admission(request('share-1', 'member-c', 'device-c', guestA)), false);

  f.state.capture = true;
  f.calls.length = 0;
  f.state.now += LINKED_SHARES_LIMITS.unlinkRetryMs;
  const owned = new Map([['share-1', new Set<string>()]]);
  assert.deepEqual(await f.host.reconcile(owned), { nextAt: null });
  assert.deepEqual(f.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-2/remove']);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.map(g => g.memberId)]), [['share-1', false, ['member-c']]]);
  assert.equal(f.host.admission(request('share-1', 'member-c', 'device-c', guestA)), true);
  f.state.scope = 'owner-1:gen-3';
  assert.equal(f.host.admission(request('share-1', 'member-c', 'device-c', guestA)), true);
});

test('clearing an unlink tombstone for a share owned again leaves revocations and other owners’ tombstones in place', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB));
  f.state.capture = false;
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-b', 'device-b'));
  await f.host.reconcile(new Map());
  f.state.scope = 'owner-1:gen-2';
  f.state.capture = true;
  f.calls.length = 0;
  assert.deepEqual(await f.host.reconcile(new Map([['share-1', new Set<string>()]])), { nextAt: null });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.map(g => g.memberId)]), [['share-1', false, ['member-a']]]);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.host.admission(request('share-1', 'member-b', 'device-b', guestB)), false);
});

test('a write that lands before the next reconcile keeps a share held only by an unsaved unlink as the vault has it, and only reconcile confirms the unlink', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-d', 'device-d'), keys(guestB));
  f.state.capture = false;
  await f.host.reconcile(new Map());
  f.state.scope = 'owner-1:gen-2';
  const desktop = f.saved();
  desktop.hosted = desktop.hosted.map(h => ({ ...h, guests: [...h.guests, { ...h.guests[0]!, memberId: 'member-c', deviceId: 'device-c' }] }));
  f.file.cipher = codec.encrypt(JSON.stringify(desktop));
  f.state.capture = true;
  await f.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  assert.equal(f.host.admission(request('share-1', 'member-c', 'device-c', guestA)), false);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.length]), [['share-1', false, 3], ['share-2', false, 1]]);
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-d', 'device-d'));
  assert.deepEqual(f.saved().hosted.find(h => h.shareId === 'share-1')!.guests.map(g => g.memberId), ['member-a', 'member-c']);
  await f.host.link(peer('share-2', 'member-f', 'device-f'), keys(guestA));
  assert.deepEqual(f.saved().hosted.find(h => h.shareId === 'share-1')!.guests.map(g => g.memberId), ['member-a', 'member-c']);
  f.state.scope = 'owner-1:gen-3';
  assert.equal(f.host.admission(request('share-1', 'member-c', 'device-c', guestA)), false);
  await f.host.link(peer('share-2', 'member-e', 'device-e'), keys(guestA));
  assert.equal(f.saved().hosted.find(h => h.shareId === 'share-1')!.pendingUnlink ?? false, false);

  f.calls.length = 0;
  const both = new Map([['share-1', new Set<string>()], ['share-2', new Set<string>()]]);
  assert.deepEqual(await f.host.reconcile(both), { nextAt: null });
  assert.deepEqual(f.calls, []);
  assert.equal(f.host.admission(request('share-1', 'member-c', 'device-c', guestA)), true);
  assert.equal(f.host.admission(request('share-1', 'member-d', 'device-d', guestB)), false);

  const g = fixture();
  await g.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  g.state.capture = false;
  await g.host.reconcile(new Map());
  g.state.scope = 'owner-1:gen-2';
  g.state.capture = true;
  await g.host.link(peer('share-2', 'member-b', 'device-b'), keys(guestB));
  assert.equal(g.saved().hosted.find(h => h.shareId === 'share-1')!.pendingUnlink ?? false, false);
  g.calls.length = 0;
  g.responses.push(() => { throw new AgentNetSharingError(500, 'BOOM'); });
  const failed = await g.host.reconcile(new Map([['share-2', new Set<string>()]]));
  assert.deepEqual(g.calls.map(call => call.resource), ['/api/device-link/provider-shares/linked/share-1/remove']);
  assert.equal(g.saved().hosted.find(h => h.shareId === 'share-1')!.pendingUnlink, true);
  g.state.now = failed.nextAt!;
  await g.host.reconcile(new Map([['share-2', new Set<string>()]]));
  assert.deepEqual(g.saved().hosted.map(h => h.shareId), ['share-2']);
});

test('a guest revoked while its share waits unsaved for unlinking stays revoked when the owner owns the share again', async () => {
  const f = fixture();
  await f.host.link(peer('share-1', 'member-a', 'device-a'), keys(guestA));
  await f.host.link(peer('share-1', 'member-b', 'device-b'), keys(guestB));
  f.state.capture = false;
  await f.host.reconcile(new Map());
  f.invalidated.length = 0;
  await f.host.revokeGuests(controller => controller === peer('share-1', 'member-b', 'device-b'));
  assert.deepEqual(f.invalidated, ['share-1/member-b/device-b']);
  f.state.capture = true;
  f.calls.length = 0;
  assert.deepEqual(await f.host.reconcile(new Map([['share-1', new Set<string>()]])), { nextAt: null });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.saved().hosted.map(h => [h.shareId, h.pendingUnlink ?? false, h.guests.map(g => g.memberId)]), [['share-1', false, ['member-a']]]);
  assert.equal(f.host.admission(request('share-1', 'member-a', 'device-a', guestA)), true);
  assert.equal(f.host.admission(request('share-1', 'member-b', 'device-b', guestB)), false);
});
