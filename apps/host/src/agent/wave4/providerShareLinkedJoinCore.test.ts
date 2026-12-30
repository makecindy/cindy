import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import type { LinkedSharesVault } from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import {
  LINKED_JOIN_LIMITS, jitteredTransientBackoffMs, linkedTransportIdentity, pickLinkCandidate, rateLimitedCooldown,
} from '../../../../desktop/src/main/device-link/agentNetLinkedSharesJoinCore.js';
import { PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL } from '../../../../desktop/src/shared/providerShareAgentNetLink.js';
import { createProviderShareLinkedHost, type ProviderShareLinkedHostSources } from './providerShareLinkedHostCore.js';

const root = generateIdentity('network');
const official = 'https://agent-net.example';
const codec = {
  encrypt: (plain: string) => 'enc:' + Buffer.from(plain).toString('base64'),
  decrypt: (cipher: string) => { if (!cipher.startsWith('enc:')) throw new Error('bad'); return Buffer.from(cipher.slice(4), 'base64').toString(); },
};
const seedOf = (n: number) => Buffer.alloc(32, n).toString('base64url');
const route = (overrides: Record<string, unknown> = {}) => ({
  server: official + '/', networkId: 'account:owner-1', rootPublicKey: root.signingKey, hostDeviceId: 'host-1', region: 'global', ...overrides,
});
const ok = (value: unknown): InvokeResultPayload => ({ ok: true, result: value }) as InvokeResultPayload;
const refused = (code: string): InvokeResultPayload => ({ ok: false, error: { code, message: code } }) as InvokeResultPayload;

function share(shareId: string, overrides: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return { shareId, memberId: 'member-' + shareId, providerId: 'p', providerLabel: 'P', hostDeviceId: 'host-1', deviceName: 'Host',
    owner: { region: 'global' }, status: 'active', hostOnline: true, hostDeviceOnline: true, hostCapable: true, ...overrides } as ProviderShareReceived;
}

function fixture(options: { start?: string | null } = {}) {
  const file = { cipher: options.start ?? null as string | null, writes: 0 };
  const state = { scope: 'owner-1:gen-1', now: 1_000_000, eligible: true, capture: true, lease: true, seeds: 0 };
  const live: string[] = [];
  const warnings: string[] = [];
  const invokes: Array<{ target: string; channel: string; args: unknown[] }> = [];
  const answers: Array<() => Promise<InvokeResultPayload> | InvokeResultPayload> = [];
  const sources: ProviderShareLinkedHostSources = {
    scope: () => state.scope,
    device: () => 'guest-device-1',
    realm: () => 'global',
    official: () => official,
    member: () => null,
    supportsLinked: () => false,
    codec: () => codec,
    vault: () => ({ id: 'file-1', read: () => file.cipher, write(cipher, check) { check(); file.cipher = cipher; file.writes++; } }),
    authority: {
      capture() {
        if (!state.capture) throw new Error('WRITE_LEASE_LOST');
        return { check() { if (!state.lease) throw new Error('WRITE_LEASE_LOST'); } };
      },
    },
    executors: { invalidate() {} },
    business: () => { throw new Error('unused'); },
    log: { info() {}, warn: message => { warnings.push(message); } },
    now: () => state.now,
    joiner: {
      eligible: () => state.eligible,
      seed: () => seedOf(++state.seeds),
      random: () => 0,
      live: {
        install: link => { live.push('install:' + link.shareId + ':' + link.route.server); },
        stop: shareId => { live.push('stop:' + shareId); },
        wake: shareId => { live.push('wake:' + shareId); },
      },
    },
  };
  const host = createProviderShareLinkedHost(sources);
  const invoke = async (target: string, channel: string, args: unknown[]) => {
    invokes.push({ target, channel, args });
    const next = answers.shift();
    return next ? next() : ok({ route: route() });
  };
  const poll = (received: ProviderShareReceived[], extra: { confirmed?: string[] | null; agentNet?: string[] } = {}) => ({
    received, confirmedShareIds: extra.confirmed === undefined ? null : extra.confirmed && new Set(extra.confirmed),
    isAgentNetShare: (id: string) => (extra.agentNet ?? []).includes(id), invoke,
  });
  const saved = () => JSON.parse(codec.decrypt(file.cipher!)) as LinkedSharesVault;
  return { host, joiner: host.joiner, file, state, live, warnings, invokes, answers, poll, saved };
}

test('an eligible received share is linked with its own transport keys, saved and handed to the live port', async () => {
  const f = fixture();
  const result = await f.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(result.nextAt, f.state.now + LINKED_JOIN_LIMITS.linkNextSharePacingMs);
  const identity = linkedTransportIdentity('s1', seedOf(1), 'guest-device-1');
  assert.deepEqual(f.invokes, [{ target: 'share:s1', channel: PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
    args: [{ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey }] }]);
  assert.deepEqual(f.saved().joined, [{ shareId: 's1', memberId: 'member-s1', seed: seedOf(1), route: { ...route(), server: official } }]);
  assert.deepEqual(f.live, ['install:s1:' + official]);
  assert.equal(f.joiner.isGuest('s1'), true);
  assert.deepEqual(await f.joiner.drive(), { nextAt: null });
  assert.equal(f.invokes.length, 1);
});

test('the joiner is dormant: without eligibility nothing is sent, written or installed', async () => {
  const f = fixture();
  f.state.eligible = false;
  assert.deepEqual(await f.joiner.linkReceived(f.poll([share('s1')])), { nextAt: null });
  assert.deepEqual(f.invokes, []);
  assert.equal(f.file.writes, 0);
  assert.deepEqual(f.live, []);
  assert.equal(f.joiner.isGuest('s1'), false);
  assert.deepEqual(await f.joiner.drive(), { nextAt: null });
  assert.deepEqual(f.invokes, []);
  const bare = createProviderShareLinkedHost({ ...fixtureSources(), joiner: undefined });
  assert.deepEqual(await bare.joiner.drive(), { nextAt: null });
});

function fixtureSources(): ProviderShareLinkedHostSources {
  return {
    scope: () => 'owner-1:gen-1', device: () => 'd', realm: () => 'global', official: () => official, member: () => null,
    supportsLinked: () => false, codec: () => codec, vault: () => ({ id: 'x', read: () => null, write() { throw new Error('no write'); } }),
    authority: { capture: () => ({ check() {} }) }, executors: { invalidate() {} }, business: () => { throw new Error('unused'); },
    log: { info() {}, warn() {} },
  };
}

test('shares already on Agent-Net, paused, offline, in another region or cooling down are skipped', async () => {
  const f = fixture();
  const result = await f.joiner.linkReceived(f.poll([
    share('s1', { status: 'paused' }), share('s2', { hostOnline: false, hostDeviceOnline: false }),
    share('s3', { owner: { region: 'cn' } as ProviderShareReceived['owner'] }), share('s4'),
  ], { agentNet: ['s4'] }));
  assert.deepEqual(result, { nextAt: null });
  assert.deepEqual(f.invokes, []);
});

test('refusals cool the share down by kind and the next drive waits for the soonest retry', async () => {
  const f = fixture();
  f.answers.push(() => refused('CHANNEL_NOT_ALLOWED'));
  await f.joiner.linkReceived(f.poll([share('s1')]));
  assert.deepEqual(await f.joiner.drive(), { nextAt: null });

  const g = fixture();
  g.answers.push(() => { throw new Error('offline'); });
  await g.joiner.linkReceived(g.poll([share('s1')]));
  assert.deepEqual(await g.joiner.drive(), { nextAt: g.state.now + Math.round(5_000 * 0.7) });

  const h = fixture();
  h.answers.push(() => ok({ unavailable: 'rate-limited', retryAfterMs: 90_000 }));
  await h.joiner.linkReceived(h.poll([share('s1')]));
  assert.deepEqual(await h.joiner.drive(), { nextAt: h.state.now + 90_000 });

  const i = fixture();
  i.answers.push(() => ok({ unavailable: 'link-failed' }), () => ok({ unavailable: 'link-failed' }));
  await i.joiner.linkReceived(i.poll([share('s1')]));
  i.state.now += 5_000;
  await i.joiner.drive();
  assert.deepEqual(await i.joiner.drive(), { nextAt: i.state.now + Math.round(10_000 * 0.7) });
  assert.equal(i.file.writes, 0);
});

test('routes this computer does not accept are refused and nothing is saved', async () => {
  for (const bad of [{ server: 'https://other.example' }, { region: 'cn' }, { hostDeviceId: 'host-2' }, { networkId: 'team:x' }]) {
    const f = fixture();
    f.answers.push(() => ok({ route: route(bad) }));
    await f.joiner.linkReceived(f.poll([share('s1')]));
    assert.equal(f.file.writes, 0, JSON.stringify(bad));
    assert.deepEqual(f.live, []);
    assert.ok(f.warnings.some(message => /does not accept/.test(message)));
  }
});

test('linking needs the write authority before asking the owner and again before saving', async () => {
  const f = fixture();
  f.state.capture = false;
  await f.joiner.linkReceived(f.poll([share('s1')]));
  assert.deepEqual(f.invokes, []);
  assert.deepEqual(await f.joiner.drive(), { nextAt: f.state.now + Math.round(5_000 * 0.7) });

  const lost = fixture();
  lost.state.lease = false;
  await lost.joiner.linkReceived(lost.poll([share('s1')]));
  assert.deepEqual(lost.invokes, []);
  assert.deepEqual(await lost.joiner.drive(), { nextAt: lost.state.now + Math.round(5_000 * 0.7) });

  const g = fixture();
  g.answers.push(() => { g.state.lease = false; return ok({ route: route() }); });
  await g.joiner.linkReceived(g.poll([share('s1')]));
  assert.equal(g.file.writes, 0);
  assert.equal(g.joiner.isGuest('s1'), false);
  assert.deepEqual(g.live, []);
  assert.ok(g.warnings.some(message => /moving share s1/.test(message)));
});

test('an answer that arrives after the share stopped being offered or after an owner change is dropped', async () => {
  const f = fixture();
  let release!: () => void;
  f.answers.push(() => new Promise(resolve => { release = () => resolve(ok({ route: route() })); }));
  const pending = f.joiner.linkReceived(f.poll([share('s1')]));
  await new Promise(resolve => setImmediate(resolve));
  await f.joiner.linkReceived(f.poll([share('s1', { memberId: 'someone-else' })]));
  release();
  await pending;
  assert.equal(f.file.writes, 0);

  const g = fixture();
  g.answers.push(() => new Promise(resolve => { release = () => resolve(ok({ route: route() })); }));
  const changed = g.joiner.linkReceived(g.poll([share('s1')]));
  await new Promise(resolve => setImmediate(resolve));
  g.state.scope = 'owner-1:gen-2';
  release();
  assert.deepEqual(await changed, { nextAt: null });
  assert.equal(g.file.writes, 0);
});

test('joined links that are no longer offered are left, and stay left after a reopen even when the save failed', async () => {
  const f = fixture();
  await f.joiner.linkReceived(f.poll([share('s1'), share('s2')]));
  await f.joiner.drive();
  assert.deepEqual(f.saved().joined.map(j => j.shareId), ['s1', 's2']);
  f.live.length = 0;
  await f.joiner.linkReceived(f.poll([share('s2', { status: 'paused' })], { confirmed: ['s2'] }));
  assert.deepEqual(f.saved().joined, []);
  assert.deepEqual(f.live.filter(entry => entry.startsWith('stop:')).sort(), ['stop:s1', 'stop:s2']);

  const g = fixture();
  await g.joiner.linkReceived(g.poll([share('s1')]));
  const writes = g.file.writes;
  g.state.capture = false;
  await g.joiner.linkReceived(g.poll([], { confirmed: [] }));
  assert.equal(g.file.writes, writes);
  assert.equal(g.joiner.isGuest('s1'), false);
  g.state.scope = 'owner-1:gen-2';
  assert.deepEqual(g.joiner.joined(), []);
  g.state.capture = true;
  await g.joiner.linkReceived(g.poll([share('s9')]));
  assert.deepEqual(g.saved().joined.map(j => j.shareId), ['s9']);

  const h = fixture();
  await h.joiner.linkReceived(h.poll([share('s1')]));
  h.state.capture = false;
  await h.joiner.linkReceived(h.poll([], { confirmed: [] }));
  assert.deepEqual(h.saved().joined.map(j => j.shareId), ['s1']);
  h.state.scope = 'owner-1:gen-2';
  h.state.capture = true;
  const before = h.file.writes;
  assert.deepEqual(await h.host.reconcile(new Map()), { nextAt: null });
  assert.equal(h.file.writes, before + 1);
  assert.deepEqual(h.saved().joined, []);
  const restarted = fixture({ start: h.file.cipher });
  assert.deepEqual(restarted.joiner.joined(), []);
});

test('a share whose host comes back online is woken and its cooldown cleared once the floor has passed', async () => {
  const f = fixture();
  f.answers.push(() => refused('CHANNEL_NOT_ALLOWED'));
  await f.joiner.linkReceived(f.poll([share('s1')]));
  await f.joiner.linkReceived(f.poll([share('s1', { hostOnline: false, hostDeviceOnline: false })]));
  f.state.now += LINKED_JOIN_LIMITS.reconnectClearFloorMs - 1;
  await f.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.invokes.length, 1);
  await f.joiner.linkReceived(f.poll([share('s1', { hostOnline: false, hostDeviceOnline: false })]));
  f.state.now += 1;
  await f.joiner.linkReceived(f.poll([share('s1')]));
  assert.equal(f.invokes.length, 2);
  assert.ok(f.live.includes('wake:s1'));
});

test('relinking with the same seed keeps, moves or leaves the link and is paced per share', async () => {
  const f = fixture();
  await f.joiner.linkReceived(f.poll([share('s1')]));
  f.live.length = 0;
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'kept' });
  assert.deepEqual(f.live, ['wake:s1']);
  const identity = linkedTransportIdentity('s1', seedOf(1), 'guest-device-1');
  assert.deepEqual(f.invokes[1]!.args, [{ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey }]);
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'skipped' });

  f.state.now += LINKED_JOIN_LIMITS.relinkMinIntervalMs;
  f.answers.push(() => ok({ route: route({ networkId: 'account:owner-1b' }) }));
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'updated' });
  assert.equal(f.saved().joined[0]!.route.networkId, 'account:owner-1b');
  assert.equal(f.saved().joined[0]!.seed, seedOf(1));

  f.state.now += LINKED_JOIN_LIMITS.relinkMinIntervalMs;
  f.answers.push(() => ok({ unavailable: 'rate-limited', retryAfterMs: 120_000 }));
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'rate-limited', retryAt: f.state.now + 120_000 });

  f.state.now += LINKED_JOIN_LIMITS.relinkMinIntervalMs;
  f.answers.push(() => refused('ACCESS_REVOKED'));
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'left' });
  assert.deepEqual(f.saved().joined, []);
  assert.equal(f.joiner.isGuest('s1'), false);

  const g = fixture();
  await g.joiner.linkReceived(g.poll([share('s1')]));
  await g.joiner.linkReceived(g.poll([share('s1', { hostOnline: false, hostDeviceOnline: false })]));
  assert.deepEqual(await g.joiner.relink('s1'), { outcome: 'skipped' });
});

test('executor notes are kept only for joined links, other devices and unexpired grants', async () => {
  const f = fixture();
  await f.joiner.linkReceived(f.poll([share('s1')]));
  f.live.length = 0;
  f.joiner.noteExecutor('s1', 'host-1', f.state.now + 60_000);
  f.joiner.noteExecutor('s1', 'exec-1', f.state.now - 1);
  f.joiner.noteExecutor('s2', 'exec-1', f.state.now + 60_000);
  assert.equal(f.joiner.notedExecutor('s1', 'exec-1'), false);
  f.joiner.noteExecutor('s1', 'exec-1', f.state.now + 60_000);
  assert.equal(f.joiner.notedExecutor('s1', 'exec-1'), true);
  assert.deepEqual(f.live, ['install:s1:' + official]);
  f.state.now += 60_000;
  assert.equal(f.joiner.notedExecutor('s1', 'exec-1'), false);
  assert.ok(Object.isFrozen(f.joiner.joined()[0]));
});

test('the shared join rules match the desktop ladder, rate-limit bounds and candidate order', () => {
  assert.deepEqual([1, 2, 3, 6, 9].map(n => jitteredTransientBackoffMs(n, 0, 0, () => 1)), [5_000, 10_000, 30_000, 300_000, 300_000]);
  assert.equal(jitteredTransientBackoffMs(1, 2_000, 0, () => 1), 7_000);
  assert.equal(rateLimitedCooldown(0, 1).until, 5_000);
  assert.equal(rateLimitedCooldown(0, 99 * 60_000).until, 30 * 60_000);
  assert.equal(rateLimitedCooldown(0).until, 60_000);
  const picked = pickLinkCandidate({ received: [share('a'), share('b')], joined: [], realm: 'global', now: 10, isAgentNetShare: () => false,
    cooldown: new Map([['a', { until: 50, kind: 'unsupported' as const, failures: 1 }]]) });
  assert.equal(picked.candidate?.shareId, 'b');
  const none = pickLinkCandidate({ received: [share('a')], joined: [], realm: 'global', now: 10, isAgentNetShare: () => false,
    cooldown: new Map([['a', { until: 50, kind: 'unsupported' as const, failures: 1 }]]) });
  assert.deepEqual(none, { candidate: null, soonestRetryMs: null });
});

test('relinking re-registers with the owner only under the write authority and accepts the answer only while it still holds', async () => {
  const f = fixture();
  await f.joiner.linkReceived(f.poll([share('s1')]));
  const sent = f.invokes.length;
  f.live.length = 0;
  f.state.capture = false;
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'failed' });
  f.state.capture = true;
  f.state.lease = false;
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'failed' });
  assert.equal(f.invokes.length, sent);
  f.state.lease = true;

  const writes = f.file.writes;
  f.answers.push(() => { f.state.lease = false; return ok({ route: route({ networkId: 'account:owner-1b' }) }); });
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'failed' });
  assert.equal(f.invokes.length, sent + 1);
  assert.equal(f.file.writes, writes);
  assert.equal(f.saved().joined[0]!.route.networkId, 'account:owner-1');
  assert.deepEqual(f.live, []);

  f.state.lease = true;
  f.state.now += LINKED_JOIN_LIMITS.relinkMinIntervalMs;
  f.answers.push(() => { f.state.lease = false; return ok({ route: route() }); });
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'failed' });
  assert.deepEqual(f.live, []);

  f.state.lease = true;
  f.state.now += LINKED_JOIN_LIMITS.relinkMinIntervalMs;
  f.answers.push(() => { f.state.lease = false; return refused('ACCESS_REVOKED'); });
  assert.deepEqual(await f.joiner.relink('s1'), { outcome: 'failed' });
  assert.deepEqual(f.saved().joined.map(j => j.shareId), ['s1']);
  assert.equal(f.joiner.isGuest('s1'), true);
});
