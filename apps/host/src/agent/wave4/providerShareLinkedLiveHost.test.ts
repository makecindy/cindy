import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentNetSharingClient } from '@cindy/agent-net';
import type { Delegation } from '@cindy/agent-net-protocol';
import { generateIdentity } from '@cindy/agent-net-relay';
import { AgentNetSharingError } from '@cindy/agent-net';
import type { DeviceLinkClientOptions, InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import type { LinkedSharesVault } from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import { createProviderShareLinkedHost, type ProviderShareLinkedHostSources } from './providerShareLinkedHostCore.js';

const root = generateIdentity('network');
const official = 'https://agent-net.example';
const codec = {
  encrypt: (plain: string) => 'enc:' + Buffer.from(plain).toString('base64'),
  decrypt: (cipher: string) => Buffer.from(cipher.slice(4), 'base64').toString(),
};
const seedOf = (n: number) => Buffer.alloc(32, n).toString('base64url');
const ok = (value: unknown): InvokeResultPayload => ({ ok: true, result: value }) as InvokeResultPayload;

function share(shareId: string): ProviderShareReceived {
  return { shareId, memberId: 'member-' + shareId, providerId: 'p', providerLabel: 'P', hostDeviceId: 'host-1', deviceName: 'Host',
    owner: { region: 'global' }, status: 'active', hostOnline: true, hostDeviceOnline: true, hostCapable: true } as ProviderShareReceived;
}

function fixture(options: { joinerLive?: boolean } = {}) {
  const file = { cipher: null as string | null };
  const state = { scope: 'owner-1:gen-1', user: 'user-1' as string | null, eligible: true, seeds: 0, write: true, now: 1_000_000,
    answer: null as InvokeResultPayload | null };
  const clients: Array<{ options: DeviceLinkClientOptions; stopped: number }> = [];
  const leases: Array<{ acquires: Array<{ resolve(d: Delegation): void; reject(e: unknown): void }>; closed: boolean;
    input: { scope: { guestSubject: string; resourceId: string } } }> = [];
  const businesses: Array<{ seed: string; closed: boolean }> = [];
  const foreign: string[] = [];
  const sources: ProviderShareLinkedHostSources = {
    scope: () => state.scope, device: () => 'guest-device-1', realm: () => 'global', official: () => official, member: () => null,
    supportsLinked: () => false, codec: () => codec,
    vault: () => ({ id: 'file-1', read: () => file.cipher, write(cipher, check) { check(); file.cipher = cipher; } }),
    authority: { capture: () => { if (!state.write) throw new Error('AGENT_NET_OWNER_CHANGED'); return { check() {} }; } }, executors: { invalidate() {} },
    business: () => { throw new Error('unused'); },
    log: { info() {}, warn() {} },
    now: () => state.now,
    joiner: {
      eligible: () => state.eligible, seed: () => seedOf(++state.seeds), random: () => 0,
      ...(options.joinerLive ? { live: { install: link => { foreign.push(link.shareId); }, stop() {} } } : {}),
    },
    liveNet: {
      binding: () => ({ scopedOptions: () => ({}) as Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'> }),
      node: () => ({ openScopedSocket: async () => ({ once() {}, replaceClient: async () => {}, scopedPeerTarget: () => null }) as never }),
      user: () => state.user,
      transport: {},
      timers: { set: () => 0, clear() {} },
      business: (_route, seed) => { const b = { seed, closed: false, close() { b.closed = true; } }; businesses.push(b); return b as unknown as AgentNetSharingClient; },
      factories: {
        createClient: options => {
          const c = { options, stopped: 0 };
          clients.push(c);
          return { start() {}, stop() { c.stopped++; }, connectNow() {}, notifyNetworkChanged() {}, restartConnection() {},
            getConnectionIssue: () => null, onConnectionIssue: () => () => {} } as never;
        },
        createLease: input => {
          const l = { acquires: [] as Array<{ resolve(d: Delegation): void; reject(e: unknown): void }>, closed: false, input: input as never };
          leases.push(l);
          return { acquire: () => new Promise<Delegation>((resolve, reject) => { l.acquires.push({ resolve, reject }); }),
            close() { l.closed = true; } } as never;
        },
        createApi: (_route, _identity, delegation) => ({ delegation, transport: {} }) as never,
      },
    },
  };
  const host = createProviderShareLinkedHost(sources);
  const poll = (received: ProviderShareReceived[]) => ({ received, confirmedShareIds: null, isAgentNetShare: () => false,
    invoke: async () => state.answer ?? ok({ route: { server: official, networkId: 'account:owner-1', rootPublicKey: root.signingKey, hostDeviceId: 'host-1', region: 'global' } }) });
  const saved = () => JSON.parse(codec.decrypt(file.cipher!)) as LinkedSharesVault;
  return { host, state, clients, leases, businesses, foreign, poll, saved, file };
}

test('a joined link gets one scoped socket whose lease uses the vault seed and the guest account subject', async () => {
  const f = fixture();
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.clients.length, 1);
  assert.equal(f.clients[0]!.options.scopedPeersOnly, true);
  assert.deepEqual(f.businesses.map(b => b.seed), [f.saved().seed]);
  assert.notEqual(f.saved().seed, f.saved().joined[0]!.seed);
  assert.equal(f.leases[0]!.input.scope.guestSubject, 'user-1');
  assert.equal(f.leases[0]!.input.scope.resourceId, 's1');
  assert.equal((f.clients[0]!.options.transportAllowed as () => boolean)(), true);
});

test('without a signed-in user, eligibility or a caller live port the Host socket stays out of the way', async () => {
  const f = fixture();
  f.state.user = null;
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.clients.length, 0);
  const g = fixture({ joinerLive: true });
  await g.host.joiner.linkReceived(g.poll([share('s1')]));
  assert.deepEqual(g.foreign, ['s1']);
  assert.equal(g.clients.length, 0);
});

test('an owner change, the link being left or eligibility ending closes the socket instead of keeping the old owner online', async () => {
  const f = fixture();
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  f.state.eligible = false;
  assert.equal((f.clients[0]!.options.transportAllowed as () => boolean)(), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.clients[0]!.stopped, 1);
  assert.equal(f.leases[0]!.closed, true);
  assert.equal(f.businesses[0]!.closed, true);
  f.state.eligible = true;
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.clients.length, 2);
  f.state.scope = 'owner-1:gen-2';
  await f.host.joiner.drive();
  assert.equal(f.clients[1]!.stopped, 1);
  assert.equal(f.leases[1]!.closed, true);
});

test('a refused lease returns the share to Device Link, forgets the link and stops its socket', async () => {
  const f = fixture();
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await new Promise(resolve => setImmediate(resolve));
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(403, 'FORBIDDEN'));
  await assert.rejects(opening);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.saved().joined, []);
  assert.equal(f.clients[0]!.stopped, 1);
  assert.equal(f.host.joiner.isGuest('s1'), false);
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.clients.length, 1);
});

test('a refused lease while this computer has no write authority leaves in memory and saves the removal once authority returns', async () => {
  const f = fixture();
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  const before = f.file.cipher;
  f.state.write = false;
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await new Promise(resolve => setImmediate(resolve));
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(403, 'FORBIDDEN'));
  await assert.rejects(opening);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.file.cipher, before);
  assert.equal(f.saved().joined.length, 1);
  assert.equal(f.host.joiner.isGuest('s1'), false);
  assert.equal(f.clients[0]!.stopped, 1);
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.clients.length, 1);
  assert.notEqual((await f.host.reconcile(new Map())).nextAt, null);
  assert.equal(f.saved().joined.length, 1);
  f.file.cipher = codec.encrypt(JSON.stringify(f.saved(), null, 1));
  f.state.write = true;
  await f.host.reconcile(new Map());
  assert.deepEqual(f.saved().joined, []);
  assert.equal(f.host.joiner.isGuest('s1'), false);
});

test('a lease refused after the owner changed leaves the next owner\'s link alone, and leaving checks the exact link', async () => {
  const f = fixture();
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await new Promise(resolve => setImmediate(resolve));
  f.state.scope = 'owner-2:gen-1';
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(403, 'FORBIDDEN'));
  await assert.rejects(opening);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host.joiner.isGuest('s1'), true);
  assert.equal(f.saved().joined.length, 1);
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  const current = f.host.joiner.joined()[0]!;
  assert.deepEqual(await f.host.joiner.relink('s1', { ...current, seed: seedOf(99) }), { outcome: 'skipped' });
  assert.deepEqual(await f.host.joiner.relink('s1', current), { outcome: 'kept' });
  f.host.joiner.leave('s1', { ...current, seed: seedOf(99) });
  f.host.joiner.leave('s1', { ...current, memberId: 'someone-else' });
  f.host.joiner.leave('s1', { ...current, route: { ...current.route, hostDeviceId: 'host-2' } });
  assert.equal(f.host.joiner.isGuest('s1'), true);
  f.host.joiner.leave('s1', current);
  assert.equal(f.host.joiner.isGuest('s1'), false);
  assert.deepEqual(f.saved().joined, []);
});

test('a rate-limited relink holds the connection back and the next relink waits for the server retry time', async () => {
  const f = fixture();
  await f.host.joiner.linkReceived(f.poll([share('s1')]));
  const current = f.host.joiner.joined()[0]!;
  const retryAt = f.state.now + 20 * 60_000;
  f.state.answer = ok({ unavailable: 'rate-limited', retryAfterMs: 20 * 60_000 });
  assert.deepEqual(await f.host.joiner.relink('s1', current), { outcome: 'rate-limited', retryAt });
  assert.equal(f.host.live!.live('s1')!.serverRetryUntil, retryAt);
  await assert.rejects((f.clients[0]!.options.createWebSocket as () => Promise<unknown>)(), /AGENT_NET_SHARING_RATE_LIMITED/);
  assert.equal(f.leases[0]!.acquires.length, 0);
  f.state.answer = null;
  f.state.now += 10 * 60_000;
  assert.deepEqual(await f.host.joiner.relink('s1', current), { outcome: 'skipped' });
  f.state.now += 11 * 60_000;
  assert.deepEqual(await f.host.joiner.relink('s1', current), { outcome: 'kept' });
  const opening = (f.clients[0]!.options.createWebSocket as () => Promise<unknown>)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.leases[0]!.acquires.length, 1);
  f.leases[0]!.acquires.shift()!.reject(new AgentNetSharingError(500, 'X'));
  await assert.rejects(opening);
});
