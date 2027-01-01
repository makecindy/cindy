import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createPrivateNetwork, generateIdentity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { PROVIDER_SHARE_HOST_COMMAND as COMMAND } from '@cindy/maker-shared/provider-share-host-contract';
import { beginAppSessionBoundary, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { providerShareIdOfAgentDeviceId } from '../../../desktop/src/shared/providerShare.ts';
import type { ProviderShareAvailabilityTimers } from '../agent/wave4/providerShareAvailabilitySyncCore.ts';
import { shareActivationFixture, type ShareActivationFixture } from '../test-support/provider-share-activation-fixture.ts';
import { CrossRegionPeer } from '../test-support/provider-share-cross-region-peer.ts';
import { until } from '../test-support/provider-share-relay.ts';
import type { ShareWindow } from '../test-support/provider-share-window.ts';
import { DEVICE, INSIGHTS, latch, LINK, MEMBER, PROVIDER, received, SAMPLE, SHARE, shareEndpoint } from '../test-support/provider-share-world.ts';
import type { HostShareServiceSlots } from './provider-share-activation.ts';
import {
  createHostShareAdmission, createHostShareAvailability, createHostShareCrossRegion, createHostShareVaultSources,
  type HostShareAvailabilityDeps, type HostShareVaultDeps,
} from './provider-share-host-sources.ts';

const run = (window: ShareWindow, action: string, change: Record<string, unknown> = {}) => window.send(COMMAND, [{ action, ...SAMPLE[action], ...change }]);
async function turn() { for (let round = 0; round < 32; round++) await new Promise<void>(resolve => { setImmediate(resolve); }); }
const later = () => new Date(Date.now() + 60_000).toISOString();
const NONCE = 'a'.repeat(64);
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const signedCard = () => {
  const iat = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'EdDSA' })}.${encode({ iat, exp: iat + 300 })}.synthetic`;
};

const shareAdmission = (f: Pick<ShareActivationFixture, 'profile' | 'state' | 'sources'>) => createHostShareAdmission({
  profile: f.profile, sessionControl: f.sources.directory.services.sessionControlAdmission, held: () => f.state.held, holdGeneration: () => f.state.hold,
});
const entry = (share: ReturnType<typeof createHostShareAdmission>) => share.entry(() => assert.fail('no window asked')).sessionControl;
const WRITES = ['set-visibility', 'set-credential-consent', 'set-member-note', 'set-owner-token-limit', 'set-run-limits', 'create-link', 'revoke-link',
  'approve', 'reject', 'set-member', 'send-request', 'withdraw'];

async function attachedHost(t: TestContext) {
  let captures = 0;
  const f = await shareActivationFixture(t, {
    attached: true,
    adapt: sources => ({ ...sources, admission: () => share.admission() }),
  });
  const share: ReturnType<typeof createHostShareAdmission> = shareAdmission(f);
  const owner = () => ({ authority: share.authority, entry: share.entry((...args) => { captures++; return f.confirmations.captureDocument(...args); }) });
  async function permitted(window: ShareWindow, actions: readonly string[]) {
    const gate = latch(), before = captures;
    f.state.beforePost = async route => { if (route === '/preview') await gate.pass(); };
    const first = run(window, 'preview');
    await gate.reached;
    const replies = actions.map(action => run(window, action));
    await until(() => captures - before === actions.length + 1, 'every request holds its permit');
    return async () => { gate.release(); return { first: await first, replies: await Promise.all(replies) }; };
  }
  return { ...f, share, owner, permitted, onDisk: () => f.files([f.profile]) };
}

test('the shared lease reads the profile once per synchronous stretch, and again after a wait, a hold or a new lease', async () => {
  const seen = { reads: 0, held: false, generation: 0 };
  const fresh = () => ({ profile: '/profile', assertCurrent() { seen.reads++; if (seen.held) throw new Error('held'); } });
  const current = { lease: fresh() };
  const share = createHostShareAdmission({
    profile: '/profile', sessionControl: { profile: '/profile', current: () => current.lease },
    held: () => seen.held, holdGeneration: () => seen.generation,
  });
  const lease = share.authority.lease()!;
  const check = () => { for (let i = 0; i < 100; i++) lease.assertCurrent(); return seen.reads; };
  assert.equal(share.authority.lease(), lease);
  assert.equal(check(), 1);
  await turn();
  assert.equal(check(), 2);
  seen.held = true;
  assert.throws(check, /held/);
  seen.held = false;
  assert.equal(check(), 4);
  seen.generation++;
  assert.equal(check(), 5);
  current.lease = fresh();
  assert.notEqual(share.authority.lease(), lease);
  lease.assertCurrent();
  assert.equal(seen.reads, 6);
  share.authority.lease()!.assertCurrent();
  assert.equal(seen.reads, 7);
});

test('attached, standalone and unattended Hosts share on the one general session lease, and without it nothing can be written', async t => {
  const f = await attachedHost(t);
  const { share } = f;
  const lease = share.admission()!;
  lease.assertCurrent();
  assert.deepEqual([share.authority.lease() === share.authority.lease(), entry(share).current() === lease, share.admission() === lease], [true, true, true]);
  assert.deepEqual([lease.profile, entry(share).profile, share.authority.leaseProfile()], [f.profile, f.profile, f.profile]);
  const none = createHostShareAdmission({ profile: f.profile, sessionControl: undefined, held: () => false, holdGeneration: () => 0 });
  assert.deepEqual([none.admission(), entry(none).current(), none.authority.lease(), none.authority.leaseProfile()], [null, null, null, f.profile]);
  assert.throws(() => none.captureWrite(), { code: 'PRECONDITION_FAILED' });
});

test('a permit taken before a hold stays refused after the release although the lease itself is valid again', async t => {
  const f = await attachedHost(t);
  const { share } = f, lease = share.authority.lease()!, account = share.admission()!, old = share.captureWrite();
  old();
  f.hold();
  for (const check of [old, () => lease.assertCurrent(), () => account.assertCurrent(), () => share.captureWrite()]) assert.throws(check);
  account.assertDeliveryCurrent!();
  f.release();
  lease.assertCurrent();
  account.assertCurrent();
  assert.deepEqual([share.authority.lease() === lease, share.admission() === account], [true, true]);
  assert.throws(old, { code: 'PRECONDITION_FAILED' });
  const fresh = share.captureWrite();
  fresh();
  commitVolatileAppSession('signed-out', null, true);
  assert.deepEqual([share.authority.lease(), share.admission(), entry(share).current()], [null, null, null]);
  const ended = [fresh, () => lease.assertCurrent(), () => account.assertCurrent(), () => account.assertDeliveryCurrent!()];
  for (const check of [...ended, () => share.captureWrite()]) assert.throws(check, { code: 'PRECONDITION_FAILED' });
  f.changeAccount('share-second-owner');
  share.captureWrite()();
  assert.notEqual(share.admission(), account);
  for (const check of ended) assert.throws(check, { code: 'PRECONDITION_FAILED' });
});

test('window writes permitted before a hold and submitted after its release are all refused with nothing written, and new ones go through', async t => {
  const f = await attachedHost(t);
  const opened = await f.start(f.owner());
  const window = await f.openWindow(), service = opened.shares.current();
  const submit = await f.permitted(window, WRITES), before = f.onDisk();
  f.hold();
  f.release();
  const { replies } = await submit();
  await turn();
  assert.deepEqual(replies.map((reply, index) => [WRITES[index], reply.ok]), WRITES.map(action => [action, false]));
  assert.deepEqual([f.onDisk(), f.seen.posts], [before, ['/preview']]);

  f.state.beforePost = async () => {};
  assert.equal(opened.shares.current(), service);
  for (const action of WRITES) {
    const reply = await run(window, action);
    assert.equal(reply.ok, true, `${action} ${JSON.stringify(reply)}`);
  }
  assert.notDeepEqual(f.onDisk(), before);
  assert.equal(f.seen.posts.length, 9, JSON.stringify(f.seen.posts));
});

test('during a hold and after signing out every window write is refused with nothing written, also those permitted before', async t => {
  for (const change of ['hold', 'sign-out'] as const) {
    const f = await attachedHost(t);
    await f.start(f.owner());
    const window = await f.openWindow(), submit = await f.permitted(window, WRITES), before = f.onDisk();
    if (change === 'hold') f.hold(); else commitVolatileAppSession('signed-out', null, true);
    f.notify();
    const { replies } = await submit();
    const late = await Promise.all(WRITES.map(action => run(window, action)));
    await turn();
    assert.deepEqual([...replies, ...late].filter(reply => reply.ok), [], change);
    assert.deepEqual([f.onDisk(), f.seen.posts], [before, ['/preview']], change);
    await f.activation.close();
  }
});

test('an account switch that is called off leaves sharing usable in the same window, while permits taken before it stay refused', async t => {
  const f = await attachedHost(t);
  const opened = await f.start(f.owner());
  const window = await f.openWindow(), service = opened.shares.current();
  const old = f.share.captureWrite(), account = f.share.admission()!;
  const submit = await f.permitted(window, WRITES), before = f.onDisk();
  const settled = beginAppSessionBoundary();
  for (const check of [old, () => account.assertCurrent()]) assert.throws(check, { code: 'PRECONDITION_FAILED' });
  settled();
  f.notify();
  assert.throws(old, { code: 'PRECONDITION_FAILED' });
  assert.deepEqual([(await submit()).replies.filter(reply => reply.ok), f.onDisk(), f.seen.posts], [[], before, ['/preview']]);
  for (const action of ['received', 'set-visibility', 'create-link']) {
    const reply = await run(window, action);
    assert.equal(reply.ok, true, `${action} ${JSON.stringify(reply)}`);
  }
  assert.deepEqual([opened.shares.current() === service, f.share.admission() === account], [true, true]);
});

function member() {
  const base = 'https://relay.fixture.invalid';
  const { identity, bootstrap } = createPrivateNetwork('local', generateIdentity(DEVICE));
  const { networkId, rootPublicKey, ownerCertificate } = bootstrap;
  const client = new AgentNetClient(base, identity, ownerCertificate, rootPublicKey, undefined, { fetch: async () => assert.fail('unexpected node request') });
  return { base, networkId, rootPublicKey, client };
}

function vaultFixture(f: ShareActivationFixture, change: Partial<HostShareVaultDeps> = {}) {
  const state = {
    client: null as AgentNetClient | null, active: false, onlyEncrypted: false, linked: true, card: { card: 'card', expiresAt: later() } as unknown,
    async sending() {}, async replying() {}, encrypted: [] as unknown[],
  };
  const calls: Array<{ path: string; options: Record<string, unknown> & { beforeDispatch?(): void } }> = [], fetched: string[] = [], invalidated: unknown[] = [];
  const serverApi = (async (route: string, init: unknown) => {
    const options = init as (typeof calls)[number]['options'];
    await state.sending();
    options.beforeDispatch?.();
    calls.push({ path: route, options });
    await state.replying();
    if (route === '/api/me/identity-card') return state.card;
    return f.serverApi(route, options as never);
  }) as HostShareVaultDeps['serverApi'];
  const node = { active: () => state.active, currentMember: () => state.active ? state.client : null, savedMember: () => state.client };
  const vault = createHostShareVaultSources({
    realm: 'global', app: 'cindy', displayName: () => 'Desk', onlyEncrypted: () => state.onlyEncrypted, captureWrite: shareAdmission(f).captureWrite,
    link: () => state.linked ? { agentNetSharingNode: () => node } : null,
    credentials: { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() },
    serverApi, endpoints: () => ({ deviceLinkApiBaseUrl: shareEndpoint('global') + '/', authApiBaseUrl: 'https://account.invalid', agentNetApiBaseUrl: 'https://net.invalid/' }),
    invalidateExecutor: (...args) => { invalidated.push(args); },
    fetch: async (url, init) => {
      fetched.push(`${init?.method ?? 'GET'} ${String(url)}`);
      if (String(url).endsWith('/pause')) return Response.json({ memberId: 'member-encrypted', status: 'paused' });
      return Response.json(init?.method === 'POST' ? { shareId: 'share-encrypted', invitation: 'I'.repeat(43), expiresAt: later(), linkId: LINK } : { shares: state.encrypted });
    },
    createWebSocket: () => assert.fail('unexpected socket'), ...change,
  });
  return { state, calls, fetched, invalidated, vault, network: vault.routes.network, extras: vault.routes.extras };
}

test('the encrypted network answers only from the live link and this account’s own member; a missing link never falls back to the old routes', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f), m = member();
  assert.equal(v.vault.codec(), v.vault.codec());
  assert.deepEqual([v.network.service(), v.network.encryptedActive(), v.network.allowLegacy(), v.network.serverRoot], [null, false, true, shareEndpoint('global')]);
  v.state.client = m.client;
  v.state.active = v.state.onlyEncrypted = true;
  const service = v.network.service()!;
  assert.deepEqual(service, { v: 2, kind: 'provider-share', resourceId: 'pending-resource', server: m.base, networkId: m.networkId,
    rootPublicKey: m.rootPublicKey, hostDeviceId: DEVICE, region: 'global' });
  assert.deepEqual([v.network.encryptedActive(), v.network.allowLegacy(), v.network.member(service), v.vault.linked.member()], [true, false, m.client, m.client]);
  v.state.active = false;
  assert.deepEqual([v.network.service(), v.network.member(service)], [null, m.client]);
  v.state.active = true;
  for (const change of [{ memberId: MEMBER }, { guest: true as const }, { rootPublicKey: 'other' }, { networkId: 'other' }]) {
    assert.equal(v.network.member({ ...service, ...change }), null, JSON.stringify(change));
  }
  v.state.linked = false;
  for (const read of [() => v.network.service(), () => v.network.encryptedActive(), () => v.network.member(service)]) {
    assert.throws(read, { code: 'DEVICE_LINK_NOT_CONNECTED' });
  }
  assert.equal(v.vault.linked.member(), null);
});

test('identity cards are asked for with the right purpose, checked before sending and again on return, and never passed on when unusable', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f);
  assert.deepEqual(await v.network.identityCard(NONCE, () => {}), v.state.card);
  assert.equal(await v.extras.identityCard('share-link', NONCE), 'card');
  assert.deepEqual(v.calls.map(call => [call.path, call.options.baseUrl, call.options.body]), [
    ['/api/me/identity-card', 'https://account.invalid', { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce: NONCE }],
    ['/api/me/identity-card', 'https://account.invalid', { audience: 'cindy-provider-share', purpose: 'share-link', nonce: NONCE }],
  ]);
  const { length } = v.calls;
  const stale = () => { throw new Error('stale'); };
  await assert.rejects(v.network.identityCard(NONCE, stale), /stale/);
  await assert.rejects(v.network.identityCard('short', () => {}), { code: 'INVALID_PARAMS' });
  f.hold();
  await assert.rejects(v.network.identityCard(NONCE, () => {}));
  await assert.rejects(v.extras.identityCard('share-link', NONCE));
  f.release();
  assert.equal(v.calls.length, length);
  let current = true;
  v.state.replying = async () => { current = false; };
  await assert.rejects(v.network.identityCard(NONCE, () => { if (!current) stale(); }), /stale/);
  v.state.replying = async () => {};
  for (const card of [null, {}, { card: '', expiresAt: later() }, { card: 'x'.repeat(8193), expiresAt: later() }, { card: 'card' }, { card: 'card', expiresAt: new Date(0).toISOString() }]) {
    v.state.card = card;
    await assert.rejects(v.network.identityCard(NONCE, () => {}), { code: 'PROVIDER_SHARE_IDENTITY_INVALID' }, JSON.stringify(card)?.slice(0, 60));
  }
});

test('an identity card asked for before a hold is not sent once the hold is over, and the next one is', async t => {
  const f = await shareActivationFixture(t, { attached: true }), v = vaultFixture(f);
  for (const ask of [() => v.network.identityCard(NONCE, () => {}), () => v.extras.identityCard('share-link', NONCE)]) {
    const gate = latch();
    v.state.sending = gate.pass;
    const asked = ask();
    await gate.reached;
    f.hold();
    f.release();
    gate.release();
    const { length } = v.calls;
    await assert.rejects(asked);
    assert.equal(v.calls.length, length);
    v.state.sending = async () => {};
    await ask();
    assert.equal(v.calls.length, length + 1);
  }
});

test('sharing started on these vault sources makes and withdraws a link over the old route, and sends nothing during a hold', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f);
  await f.start({ vault: v.vault });
  const window = await f.openWindow();
  const made = await run(window, 'create-link');
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal((await run(window, 'revoke-link')).ok, true);
  assert.deepEqual(f.seen.posts, ['/links', `/links/${LINK}/revoke`]);
  const shares = v.calls.filter(call => call.path.startsWith('/api/device-link/provider-shares'));
  assert.ok(shares.length > 0);
  for (const { options } of shares) assert.deepEqual([options.redactErrorDetails, options.cache, options.timeoutMs], [true, 'no-store', 15_000]);
  assert.equal(shares.some(call => call.options.method === 'POST' && call.options.transientGatewayRetries), false);
  f.hold();
  const { length } = v.calls;
  assert.equal((await run(window, 'create-link')).ok, false);
  assert.deepEqual([v.calls.length, f.seen.posts.length], [length, 2]);
});

test('while the device link is being rebuilt, guests can still be cut off on this computer', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f);
  const opened = await f.start({ vault: v.vault });
  v.state.linked = false;
  await opened.shares.current()!.vault.revokeGuests(() => true, () => {});
});

test('with the encrypted network on, a link goes to that network and never to the old route, also when the member is not ready', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f), m = member();
  v.state.active = v.state.onlyEncrypted = true;
  await f.start({ vault: v.vault });
  const window = await f.openWindow();
  assert.equal((await run(window, 'create-link')).ok, false);
  assert.deepEqual([f.seen.posts, v.fetched], [[], []]);
  v.state.client = m.client;
  v.state.card = { card: signedCard(), expiresAt: later() };
  const made = await run(window, 'create-link');
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual(v.fetched.filter(line => line.startsWith('POST ')), [`POST ${m.base}/api/agent-net/sharing/provider-shares/links`]);
  assert.ok(v.fetched.every(line => line.includes(` ${m.base}/`)), JSON.stringify(v.fetched));
  assert.ok(JSON.stringify(made.result).includes(m.base + '/api/agent-net/provider-share/join#'), JSON.stringify(made.result));
  assert.deepEqual(f.seen.posts, []);
});

test('after encryption is turned off, shares already made on it are still listed and their guests can still be cut off, and ordinary shares keep working', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f), m = member();
  v.state.client = m.client;
  v.state.active = true;
  v.state.card = { card: signedCard(), expiresAt: later() };
  const opened = await f.start({ vault: v.vault });
  const window = await f.openWindow();
  v.state.encrypted = [{ shareId: 'share-encrypted', providerId: PROVIDER, providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: later(), requests: [],
    members: [{ memberId: 'member-encrypted', displayName: 'Guest', avatarUrl: null, region: 'global', status: 'active', joinedAt: '2026-12-01T00:00:00.000Z' }] }];
  assert.equal((await run(window, 'create-link')).ok, true);

  v.state.active = false;
  assert.deepEqual([v.network.service(), v.vault.linked.member()], [null, null]);
  await opened.shares.current()!.refresh();
  const paused = await run(window, 'set-member', { memberId: 'member-encrypted' });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.ok(v.fetched.includes(`POST ${m.base}/api/agent-net/sharing/provider-shares/members/member-encrypted/pause`), JSON.stringify(v.fetched));
  assert.equal((await run(window, 'set-member')).ok, true);
  assert.deepEqual(f.seen.posts, [`/members/${MEMBER}/pause`]);
});

test('the linked parts use one official address, stay unsupported without a source, forward revocations and never keep the process alive', async t => {
  const f = await shareActivationFixture(t), v = vaultFixture(f);
  const { linked } = v.vault;
  assert.deepEqual([linked.official(), linked.realm(), linked.supportsLinked('https://net.invalid', 'root')], ['https://net.invalid', 'global', false]);
  assert.equal(vaultFixture(f, { supportsLinked: () => true }).vault.linked.supportsLinked('https://net.invalid', 'root'), true);
  linked.executors.invalidate(SHARE, MEMBER, 'worker');
  assert.deepEqual(v.invalidated, [[SHARE, MEMBER, 'worker']]);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let ran = 0;
  const work = async () => { ran++; };
  linked.schedule(Date.now() + 1_000, work);
  linked.schedule(Date.now() + 1_000, work)();
  linked.schedule(Date.now() + 10_000_000_000, work);
  t.mock.timers.tick(999);
  assert.equal(ran, 0);
  t.mock.timers.tick(1);
  assert.equal(ran, 1);
});

test('shares of the other region run through the real sources, report list changes once each, and stop with sharing', async t => {
  const f = await shareActivationFixture(t);
  const clients: CrossRegionPeer[] = [];
  let changed = 0;
  const elsewhere = { ...crossRegionParityShare('share-cross', 'cn'), providerId: PROVIDER } as typeof received;
  f.state.cross = [elsewhere];
  const { domain } = f.ownerSources();
  const opened = await f.start({ domain: { ...domain, crossRegion: createHostShareCrossRegion({
    realm: 'global', userId: () => f.owner, device: () => ({ id: DEVICE, name: 'Desk', platform: 'darwin' }), appVersion: () => '1.0.0',
    pushes: { providerChanged() { changed++; } },
    endpoints: realm => ({ authApiBaseUrl: `https://account.${realm}.invalid`, deviceLinkApiBaseUrl: shareEndpoint(realm) }),
    createClient() { const client = new CrossRegionPeer(async () => ({ ok: true, result: INSIGHTS })); clients.push(client); return client; },
  }) } });
  await opened.crossRegion()!.live.refresh('cn');
  assert.ok(changed > 0);
  const window = await f.openWindow();
  const insights = await run(window, 'insights', { shareId: elsewhere.shareId });
  assert.deepEqual([insights.ok, clients.map(client => client.status)], [true, ['online']], JSON.stringify(insights));
  await f.activation.retire();
  const after = changed;
  f.notify();
  await turn();
  assert.deepEqual([opened.crossRegion(), clients.map(client => client.status), changed], [null, ['stopped'], after]);
});

function availabilityFixture(f: ShareActivationFixture, change: Partial<HostShareAvailabilityDeps> = {}) {
  const calls: Array<{ action: string; share: string; body: unknown }> = [], jobs = new Set<() => void>();
  const registry = ownerScopedUserDataPath('provider-share-availability.json');
  const state = {
    group: true, revision: 0, proof: 'legacy' as 'legacy' | 'unknown', replying: async (_action: string, _ended?: AbortSignal) => {}, earlier: {},
  };
  const { domain } = f.ownerSources();
  const serverApi = (async (route: string, options: { body: unknown; signal?: AbortSignal; beforeDispatch(): void }) => {
    const match = /^\/api\/device-link\/provider-shares\/availability\/([^/]+)\/([^/]+)$/.exec(route);
    if (!match) return f.serverApi(route, options as never);
    options.beforeDispatch();
    const [, share, action] = match;
    calls.push({ share: share!, action: action!, body: options.body });
    await state.replying(action!, options.signal);
    if (action === 'publish') state.revision++;
    return { revision: state.revision, executors: [], ...state.earlier };
  }) as HostShareAvailabilityDeps['domain']['serverApi'];
  const spare = { kind: 'device', agentDeviceId: 'spare-desk', providerId: PROVIDER, limit: 2 } as const;
  const timers: ProviderShareAvailabilityTimers = {
    setInterval(work) { jobs.add(work); return work; }, clearInterval(work) { jobs.delete(work as () => void); },
    setTimeout(work) { jobs.add(work); return work; }, clearTimeout(work) { jobs.delete(work as () => void); },
  };
  const availability = createHostShareAvailability({
    domain: { ...domain, serverApi }, timers, captureWrite: shareAdmission(f).captureWrite,
    policy: createAvailabilityPolicy(async () => {}),
    readGroup: () => state.group ? { strategy: 'balanced', autoSwitch: true, members: [spare] } as never : null,
    settings: () => ({ remoteControlEnabled: true, revokedControllers: ['blocked-guest'], disabledControlDeviceIds: [] }),
    resolveMembers: async () => [{ member: spare, label: 'Spare', state: 'ok', view: { id: PROVIDER, source: 'builtin', connected: true,
      models: { 'claude-code': [{ id: 'opus', name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null }] } } }] as never,
    allowsDelegatedExecution: () => true, ...change,
  });
  const slots = (): HostShareServiceSlots => ({ proof: () => ({ evidence: { executorProof: () => state.proof }, prepare: () => null }) as never });
  return {
    availability, state, calls, jobs,
    registered: () => fs.existsSync(registry) ? (JSON.parse(fs.readFileSync(registry, 'utf8')) as { shares: Record<string, string> }).shares : {},
    start: (withProof = true) => f.start({ domain: { ...domain, serverApi }, compose: wire => availability.compose(wire, withProof ? slots() : {}) }),
  };
}

test('starting sharing publishes the standby computers once under the shared policy lock, and an unchanged list is not published again', async t => {
  const f = await shareActivationFixture(t), a = availabilityFixture(f);
  const opened = await a.start();
  const { availability } = opened.shares.current()!.command;
  assert.equal(availability!.running(), true);
  await opened.shares.current()!.refresh();
  await until(() => a.calls.some(call => call.action === 'publish'), 'the standby computers were published');
  await availability!.idle();
  assert.deepEqual([a.calls.map(call => `${call.share} ${call.action}`), a.registered()], [[`${SHARE} policy`, `${SHARE} publish`], { [SHARE]: PROVIDER }]);
  const { policy } = a.calls[1]!.body as { policy: { executors: Array<{ deviceId: string }>; blockedGuestDeviceIds: string[]; members: Array<{ memberId: string }> } };
  assert.deepEqual([policy.executors.map(row => row.deviceId), policy.blockedGuestDeviceIds], [['spare-desk'], ['blocked-guest']]);
  assert.equal(a.availability.begin({ current: opened.shares.current, usage: { read: () => assert.fail('nothing to read') } } as never), true);
  assert.equal(a.jobs.size, 1);
  for (const job of [...a.jobs]) job();
  await availability!.idle();
  assert.deepEqual(a.calls.map(call => call.action), ['policy', 'publish', 'policy']);
  await f.activation.retire();
  assert.deepEqual([availability!.running(), a.jobs.size], [false, 0]);
});

test('passing a share on while the pool owner is offline is never offered, and what an older desktop had published for it is cleared', async t => {
  const f = await shareActivationFixture(t);
  const model = { id: 'opus', name: 'Opus', contextWindow: 200_000, efforts: [], defaultEffort: null };
  const view = { id: PROVIDER, source: 'builtin', connected: true, models: { 'claude-code': [model] } };
  const spare = { kind: 'device', agentDeviceId: 'spare-desk', providerId: PROVIDER, limit: 2 };
  const shared = { kind: 'share', agentDeviceId: 'share:upstream', providerId: PROVIDER, limit: 2 };
  assert.equal(providerShareIdOfAgentDeviceId(shared.agentDeviceId), 'upstream');
  const a = availabilityFixture(f, { resolveMembers: async () => [spare, shared].map(member => ({ member, label: 'Member', state: 'ok', view })) as never });
  a.state.earlier = { reshareSupported: true, hasReshareGrants: true,
    reshareExecutors: [{ deviceId: 'upstream-desk', providerId: PROVIDER, models: [], limit: 1, reshare: { shareId: 'upstream', memberId: 'pool-owner' } }] };
  const opened = await a.start(), { availability } = opened.shares.current()!.command;
  await opened.shares.current()!.refresh();
  await until(() => a.calls.some(call => call.action === 'publish'), 'the standby computers were published');
  await availability!.idle();
  const { policy } = a.calls[1]!.body as { policy: { executors: Array<{ deviceId: string }>; reshareExecutors: unknown; reshareGrants: unknown } };
  assert.deepEqual([policy.executors.map(row => row.deviceId), policy.reshareExecutors, policy.reshareGrants], [['spare-desk'], [], []]);
  a.state.group = false;
  a.calls.length = 0;
  for (const job of [...a.jobs]) job();
  await availability!.idle();
  assert.deepEqual(a.calls.map(call => call.action), ['policy', 'disable']);
  await f.activation.retire();
});

test('without proof of who may run the work nothing is published at all', async t => {
  const f = await shareActivationFixture(t), a = availabilityFixture(f);
  const opened = await a.start(false);
  await opened.shares.current()!.refresh();
  await opened.shares.current()!.command.availability!.idle();
  await turn();
  assert.deepEqual([a.calls, a.registered()], [[], {}]);
});

test('a hold, also one already over, or an account change while a reply is on its way stops the publication before anything is registered', async t => {
  for (const change of ['hold', 'hold-over', 'account'] as const) {
    const f = await shareActivationFixture(t), a = availabilityFixture(f);
    a.state.proof = 'unknown';
    const opened = await a.start();
    const { availability } = opened.shares.current()!.command;
    await opened.shares.current()!.refresh();
    await availability!.idle();
    assert.equal(a.calls.length, 0);
    a.state.proof = 'legacy';
    a.state.replying = async action => {
      if (action !== 'policy') return;
      a.state.replying = async () => {};
      if (change === 'account') return f.enter(`share-availability-${change}`);
      f.hold();
      if (change === 'hold-over') f.release();
    };
    for (const job of [...a.jobs]) job();
    await until(() => a.calls.length > 0, 'the policy was asked for');
    if (change !== 'hold-over') {
      await availability!.idle();
      await turn();
      assert.deepEqual([a.calls.map(call => call.action), a.registered()], [['policy'], {}], change);
    }
    if (change !== 'account') {
      if (change === 'hold') f.release();
      for (const job of [...a.jobs]) job();
      await until(() => a.calls.some(call => call.action === 'publish'), 'a new round published');
      await availability!.idle();
      assert.deepEqual([a.calls.slice(0, 3).map(call => call.action), a.registered()], [['policy', 'policy', 'publish'], { [SHARE]: PROVIDER }], change);
    }
    await f.activation.close();
  }
});

test('stopping while a reply is on its way cancels that request, waits for the round to end, and registers nothing', async t => {
  const f = await shareActivationFixture(t), a = availabilityFixture(f);
  const reply = latch();
  t.after(() => reply.release());
  let request: AbortSignal | undefined;
  a.state.replying = async (_action, ended) => {
    request = ended;
    await reply.pass();
  };
  const opened = await a.start(), { availability } = opened.shares.current()!.command;
  await opened.shares.current()!.refresh();
  await reply.reached;
  assert.equal(request!.aborted, false);
  let stopped = false;
  const stopping = f.activation.retire().then(() => { stopped = true; });
  await until(() => request!.aborted, 'the request was cancelled');
  await turn();
  assert.deepEqual([stopped, availability!.running()], [false, false]);
  reply.release();
  await stopping;
  const files = f.files([f.profile]);
  await turn();
  assert.deepEqual([a.calls.map(call => call.action), a.registered(), f.files([f.profile])], [['policy'], {}, files]);
});

test('stopping while the registration waits for another process never writes it, also when that process lets go in the meantime', async t => {
  const f = await shareActivationFixture(t), a = availabilityFixture(f);
  const lock = latch();
  const registry = ownerScopedUserDataPath('provider-share-availability.json');
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  const other = withCrossProcessLock(`${registry}.lock`, { label: 'another process', waitMs: 1_000 }, async status => {
    assert.equal(status.held, true);
    await lock.pass();
  });
  t.after(() => { lock.release(); return other; });
  await lock.reached;
  const opened = await a.start(), { availability } = opened.shares.current()!.command;
  await opened.shares.current()!.refresh();
  await until(() => a.calls.length > 0, 'the policy was asked for');
  await turn();
  assert.equal(availability!.running(), true);
  const stopping = f.activation.retire();
  await until(() => !availability!.running(), 'the publication was told to stop');
  lock.release();
  await Promise.all([stopping, other]);
  assert.deepEqual([a.calls.map(call => call.action), a.registered()], [['policy'], {}]);
});

test('only the cutover loads the share sources', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = (pattern: RegExp) => fs.readdirSync(root, { recursive: true }).map(String)
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') && pattern.test(fs.readFileSync(path.join(root, file), 'utf8'))).sort();
  const own = path.join('assembly', 'provider-share-host-sources.ts');
  assert.deepEqual(users(/provider-share-host-sources|createHostShare(?:Admission|VaultSources|CrossRegion|Availability)\b/), [path.join('assembly', 'provider-share-cutover.ts'), own]);
  assert.deepEqual(users(/providerShareHostNetworkCore|createShareHostNetwork\b/), [path.join('agent', 'wave4', 'providerShareHostNetworkCore.ts'), own]);
});
