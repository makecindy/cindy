import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.ts';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.ts';
import { ProviderShareListUnavailableError } from '../../../../desktop/src/main/device-link/providerShareListContinuity.ts';
import {
  createProviderShareListMerge, providerShareListAgentNet, providerShareListVaultAgentNet, type ProviderShareListAgentNet,
  type ProviderShareListMergeDeps, type ProviderShareListVault,
} from './providerShareListMergeCore.ts';
import type { HostReceivedSharesDeps } from '../provider-share-received.ts';
import { createHostAgentNetShareRoutes, type HostAgentNetShareRoutesInput } from './agentNetShareRoutesCore.ts';

const DEVICE = 'device-self';
const KEY = 'n'.repeat(43);
const origin = (server: string, extra: Partial<AgentNetSharingRoute> = {}): AgentNetSharingRoute => ({ v: 2, kind: 'provider-share',
  resourceId: 'pending-resource', server, networkId: 'account:' + server.slice(8), rootPublicKey: KEY, region: 'global', hostDeviceId: DEVICE, ...extra });
const route = (server: string, shareId: string, extra: Partial<AgentNetSharingRoute> = {}) =>
  origin(server, { resourceId: shareId, hostDeviceId: 'device-host', ...extra });

const person = { displayName: 'Guest', avatarUrl: null, region: 'global' };
const received = (shareId: string, extra: Record<string, unknown> = {}) => ({ shareId, memberId: 'm-' + shareId, providerId: 'anthropic',
  providerLabel: 'Anthropic', hostDeviceId: 'device-host', deviceName: 'Owner Mac', owner: { ...person, displayName: 'Owner' },
  status: 'active', hostOnline: true, hostCapable: true, ...extra });
const owned = (shareId: string, members: { memberId: string; status?: string }[] = []) => ({ shareId, providerId: 'anthropic',
  providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: '2026-12-01T00:00:00.000Z', requests: [],
  members: members.map(member => ({ ...person, memberId: member.memberId, status: member.status ?? 'active', joinedAt: '2026-12-02T00:00:00.000Z' })) });

interface Fake {
  known: AgentNetSharingRoute[];
  services: AgentNetSharingRoute[];
  selected: AgentNetSharingRoute | null;
  legacy: boolean;
  active: boolean;
  unreadable: boolean | string;
  replies: Map<string, () => Promise<unknown>>;
  reads: string[];
  writes: string[];
}

function fakeNet(fake: Fake): ProviderShareListAgentNet {
  const store = (next: AgentNetSharingRoute) => {
    const at = fake.known.findIndex(item => item.resourceId === next.resourceId);
    const merged = at < 0 ? next : { ...fake.known[at], ...next };
    if (at < 0) fake.known.push(merged); else fake.known[at] = merged;
    return merged;
  };
  return {
    device: () => DEVICE,
    selected: () => fake.selected,
    active: () => fake.active,
    allowsLegacy: () => fake.legacy,
    known: () => { if (fake.unreadable) throw new Error(typeof fake.unreadable === 'string' ? fake.unreadable : 'AGENT_NET_SHARING_VAULT_UNREADABLE'); return [...fake.known]; },
    services: () => fake.services,
    hosts: target => !target.memberId && !target.guest && target.hostDeviceId === DEVICE,
    read: async target => { fake.reads.push(target.server); return fake.replies.get(target.server)!(); },
    rememberHost: (shareId, at) => { fake.writes.push('host ' + shareId); return store({ ...at, resourceId: shareId }); },
    rememberGuest: (target, memberId) => { fake.writes.push('guest ' + target.resourceId + ' ' + memberId); return store({ ...target, memberId, guest: true }); },
    rememberAliases: (target, aliases) => {
      const next = aliases(fake.known.find(item => item.resourceId === target.resourceId) ?? target);
      fake.writes.push('aliases ' + target.resourceId + ' ' + JSON.stringify(next)); store({ ...target, aliases: next });
    },
    retireGuest: shareId => { fake.writes.push('retire ' + shareId); const at = fake.known.find(item => item.resourceId === shareId); if (at) at.retired = true; },
  };
}

function setup(overrides: Partial<Fake> = {}, deps: Partial<ProviderShareListMergeDeps> = {}) {
  const fake: Fake = { known: [], services: [], selected: null, legacy: true, active: false, unreadable: false, replies: new Map(),
    reads: [], writes: [], ...overrides };
  let legacyRows: unknown = { shares: [] }, legacyHits = 0, owner = 'owner-1', current = true;
  const merge = createProviderShareListMerge({
    authorityOwnerKey: () => owner, ownerScopeKey: () => owner + ':scope', endpoint: () => 'https://device-link.test',
    encryptedSharing: () => false, agentNet: () => fakeNet(fake), log: { warn: () => {} }, ...deps,
  });
  const scope = { isCurrent: () => current };
  const list = (isReceived: boolean, onFresh?: (sources: ReadonlySet<string>) => void) => merge.aggregate(isReceived, async () => { legacyHits++; return legacyRows; }, scope, onFresh) as
    Promise<{ shares: { shareId: string; members?: { memberId: string; status: string }[] }[];
      invitations?: { shareId: string; memberId: string }[]; unavailableShareIds: string[];
      authorityIncomplete?: true; retainedShareIds?: string[]; retryAfterMs?: number; authoritySource(id: string): string | undefined }>;
  return { fake, merge, list, setLegacy: (rows: unknown) => { legacyRows = rows; }, legacyHits: () => legacyHits,
    setOwner: (next: string) => { owner = next; }, setCurrent: (next: boolean) => { current = next; } };
}

test('received shares merge every Agent-Net origin with the server list and record guest routes and aliases from the rows', async () => {
  const stale = route('https://relay-a.test', 'gone', { memberId: 'm-gone', guest: true });
  const { fake, list, setLegacy } = setup({ known: [stale], services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  setLegacy({ shares: [received('legacy')] });
  const result = await list(true);
  assert.deepEqual(result.shares.map(share => share.shareId).sort(), ['a', 'legacy']);
  assert.equal(result.authorityIncomplete, undefined);
  assert.deepEqual(fake.writes, ['guest a m-a', 'aliases a {"members":["m-a"],"requests":[],"invitations":[]}', 'retire gone']);
  assert.notEqual(result.authoritySource('a'), result.authoritySource('legacy'));
});

test('a share listed by two sources fails the later source instead of picking one, and the conflict is reported incomplete', async () => {
  const { fake, list, setLegacy } = setup({ services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('same')] }));
  setLegacy({ shares: [received('same')] });
  const first = await list(true);
  assert.deepEqual([first.shares.map(share => share.shareId), first.authorityIncomplete], [['same'], true]);
  const again = setup({ services: [origin('https://relay-a.test')] });
  again.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  again.setLegacy({ shares: [received('b')] });
  await again.list(true);
  again.setLegacy({ shares: [received('a')] });
  const result = await again.list(true);
  assert.equal(result.authorityIncomplete, true);
  assert.deepEqual(result.shares.map(share => share.shareId).sort(), ['a', 'b'], 'the last confirmed server list is kept while it conflicts');
  assert.deepEqual(result.retainedShareIds, ['b']);
});

test('owned shares only ask origins this computer hosts and record host routes for its own rows', async () => {
  const { fake, list } = setup({ services: [origin('https://relay-a.test'), origin('https://relay-b.test', { hostDeviceId: 'device-other' })],
    known: [route('https://relay-c.test', 'joined', { memberId: 'm-joined', guest: true })] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [owned('mine', [{ memberId: 'g-1' }])] }));
  const result = await list(false);
  assert.deepEqual(fake.reads, ['https://relay-a.test']);
  assert.deepEqual(result.shares.map(share => share.shareId), ['mine']);
  assert.deepEqual(fake.writes.slice(0, 1), ['host mine']);
  assert.match(fake.writes[1], /^aliases mine \{"members":\["g-1"\]/);
});

test('with the server route turned off, only Agent-Net origins are read', async () => {
  const { fake, list, legacyHits } = setup({ legacy: false, services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  const result = await list(true);
  assert.deepEqual([result.shares.map(share => share.shareId), legacyHits()], [['a'], 0]);
});

test('without any source the list is refused and names the shares it can no longer vouch for', async () => {
  const { list } = setup({ legacy: false, known: [route('https://relay-a.test', 'kept', { memberId: 'm-kept', guest: true })], active: false },
    { agentNet: () => null, encryptedSharing: () => true });
  await assert.rejects(list(true), error => error instanceof ProviderShareListUnavailableError
    && error.message === 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE');
});

test('an unreadable vault falls back to the server list for received shares but fails the owned list', async () => {
  const { list, setLegacy, legacyHits } = setup({ unreadable: true });
  setLegacy({ shares: [received('legacy')] });
  const result = await list(true);
  assert.deepEqual([result.shares.map(share => share.shareId), legacyHits()], [['legacy'], 1]);
  await assert.rejects(list(false), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
  const allowed = setup({ unreadable: true }, { encryptedSharing: () => true });
  allowed.setLegacy({ shares: [received('legacy')] });
  assert.deepEqual((await allowed.list(true)).shares.map(share => share.shareId), ['legacy'], 'the fallback follows the Agent-Net legacy switch');
});

test('unreadable server lists retain only confirmed shares and back off until a fresh empty list', async () => {
  for (const isReceived of [false, true]) {
    const { list, setLegacy } = setup();
    setLegacy({ shares: [isReceived ? received('a') : owned('a')] });
    await list(isReceived);
    for (const delay of [5_000, 10_000]) {
      setLegacy(Promise.reject(Object.assign(new Error('empty'), { statusCode: 200, code: 'EMPTY_RESPONSE' })));
      const partial = await list(isReceived);
      assert.deepEqual([partial.authorityIncomplete, partial.retainedShareIds, partial.retryAfterMs, partial.unavailableShareIds],
        [true, ['a'], delay, []]);
    }
    setLegacy({ shares: [] });
    const fresh = await list(isReceived);
    assert.deepEqual(fresh.shares, []);
    assert.equal(fresh.authorityIncomplete, undefined);
  }
});

test('a relay that times out keeps its last confirmed rows as retained and asks for a retry', async () => {
  const { fake, list } = setup({ services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  await list(true);
  fake.replies.set('https://relay-a.test', async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  const result = await list(true);
  assert.deepEqual(result.shares.map(share => share.shareId), ['a']);
  assert.deepEqual([result.authorityIncomplete, result.retainedShareIds, result.retryAfterMs, result.unavailableShareIds], [true, ['a'], 5_000, []]);
  fake.replies.set('https://relay-a.test', async () => { throw Object.assign(new Error('denied'), { status: 403 }); });
  const denied = await list(true);
  assert.deepEqual(denied.unavailableShareIds.sort(), ['a'], 'a refusal drops the confirmation instead of retaining it');
});

test('received shares stay incomplete while membership discovery has not picked a sharing service yet', async () => {
  const { list, setLegacy } = setup({ active: true, selected: null });
  setLegacy({ shares: [received('legacy')] });
  const result = await list(true);
  assert.deepEqual([result.authorityIncomplete, result.retryAfterMs], [true, undefined]);
  const fresh: string[] = [];
  await list(true, () => fresh.push('fresh'));
  assert.deepEqual(fresh, ['fresh']);
});

test('a member who leaves while a received list is in flight is not resurrected by that list', async () => {
  const { fake, merge, list } = setup({ legacy: false, services: [origin('https://relay-a.test')] });
  let release!: () => void;
  fake.replies.set('https://relay-a.test', () => new Promise(resolve => { release = () => resolve({ shares: [received('a'), received('b')] }); }));
  const pending = list(true);
  await new Promise(resolve => setImmediate(resolve));
  merge.forgetMember('m-a', origin('https://relay-a.test', { guest: true }));
  release();
  assert.deepEqual((await pending).shares.map(share => share.shareId), ['b']);
});

test('a member commit replays a pause onto an owned list already in flight and only resumes on a quiet confirmed list', async () => {
  const { fake, merge, list } = setup({ legacy: false, services: [origin('https://relay-a.test')] });
  const host = origin('https://relay-a.test');
  fake.replies.set('https://relay-a.test', async () => ({ shares: [owned('mine', [{ memberId: 'g-1' }])] }));
  await list(false);
  const resume = merge.captureMemberCommit('g-1', host)('active');
  assert.deepEqual([resume.isCurrent(), resume.allowsResume(), resume.member?.shareId], [true, true, 'mine']);
  let release!: () => void;
  fake.replies.set('https://relay-a.test', () => new Promise(resolve => { release = () => resolve({ shares: [owned('mine', [{ memberId: 'g-1' }])] }); }));
  const pending = list(false);
  await new Promise(resolve => setImmediate(resolve));
  const pause = merge.captureMemberCommit('g-1', host)('paused');
  assert.equal(pause.allowsResume(), false, 'a list in flight means the commit is not quiescent');
  release();
  const result = await pending;
  assert.equal(result.shares[0].members?.[0].status, 'paused');
  const unknown = merge.captureMemberCommit('nobody', host)('removed');
  assert.deepEqual([unknown.member, unknown.isCurrent()], [undefined, false]);
});

test('a member commit stops being current once the owner changes', async () => {
  const { fake, merge, list, setOwner } = setup({ legacy: false, services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [owned('mine', [{ memberId: 'g-1' }])] }));
  await list(false);
  const commit = merge.captureMemberCommit('g-1', origin('https://relay-a.test'))('removed');
  assert.equal(commit.isCurrent(), true);
  setOwner('owner-2');
  assert.equal(commit.isCurrent(), false);
});

test('a list started for one owner fails once the scope moves instead of publishing for the next owner', async () => {
  const { fake, list, setCurrent } = setup({ legacy: false, services: [origin('https://relay-a.test')] });
  let release!: () => void;
  fake.replies.set('https://relay-a.test', () => new Promise(resolve => { release = () => resolve({ shares: [received('a')] }); }));
  const pending = list(true);
  await new Promise(resolve => setImmediate(resolve));
  setCurrent(false);
  release();
  await assert.rejects(pending, /AGENT_NET_OWNER_CHANGED/);
  assert.deepEqual(fake.writes, []);
});

test('route bookkeeping is skipped while writes are held, and a hold that starts mid-write fails that source', async () => {
  const calls: string[] = [];
  let writable = true, holdDuringWrite = false;
  const stored: AgentNetSharingRoute[] = [];
  const open = (check: () => void) => ({
    routes: () => { check(); return [...stored]; },
    services: () => { check(); return [origin('https://relay-a.test')]; },
    pinnedMember: () => null,
    request: async () => ({ shares: [received('a')] }),
    remember: (next: AgentNetSharingRoute) => { if (holdDuringWrite) writable = false; check(); calls.push('remember ' + next.resourceId); return next; },
    rememberGuest: (next: AgentNetSharingRoute, memberId?: string) => { if (holdDuringWrite) writable = false; check(); calls.push('guest ' + memberId);
      return { ...next, memberId }; },
    retireGuest: () => { check(); calls.push('retire'); },
    seedPersisted: () => true,
    persistSeed: () => {},
  }) as unknown as ReturnType<Parameters<typeof providerShareListAgentNet>[0]['open']>;
  const agentNet = providerShareListAgentNet({ open, device: () => DEVICE, writable: () => writable,
    assertWritable: () => { if (!writable) throw new Error('PRECONDITION_FAILED'); },
    network: { service: () => null, encryptedActive: () => false, allowLegacy: () => false } });
  const merge = createProviderShareListMerge({ authorityOwnerKey: () => 'o', ownerScopeKey: () => 'o', endpoint: () => 'e',
    encryptedSharing: () => false, agentNet, log: { warn: () => {} } });
  writable = false;
  const held = await merge.aggregate(true, async () => ({ shares: [] }), { isCurrent: () => true }) as { shares: { shareId: string }[] };
  assert.deepEqual([held.shares.map(share => share.shareId), calls], [['a'], []]);
  writable = true;
  holdDuringWrite = true;
  const failed = await merge.aggregate(true, async () => ({ shares: [] }), { isCurrent: () => true }) as { unavailableShareIds: string[] };
  assert.deepEqual([failed.unavailableShareIds, calls], [['a'], []]);
});

test('a route write that loses a race with another command reloads the vault and retries once', async () => {
  let conflicts = 1;
  const writes: string[] = [];
  const open = () => ({
    routes: () => [],
    services: () => [origin('https://relay-a.test')],
    pinnedMember: () => null,
    request: async () => ({ shares: [received('a')] }),
    remember: (next: AgentNetSharingRoute) => { writes.push('aliases ' + next.resourceId); return next; },
    rememberGuest: (next: AgentNetSharingRoute, memberId?: string) => {
      if (conflicts-- > 0) throw new Error('AGENT_NET_SHARING_VAULT_CHANGED');
      writes.push('guest ' + memberId);
      return { ...next, memberId };
    },
    retireGuest: () => {},
    seedPersisted: () => true,
    persistSeed: () => {},
  }) as unknown as ReturnType<Parameters<typeof providerShareListAgentNet>[0]['open']>;
  const agentNet = providerShareListAgentNet({ open, device: () => DEVICE, writable: () => true, assertWritable: () => {},
    network: { service: () => null, encryptedActive: () => false, allowLegacy: () => false } });
  const merge = createProviderShareListMerge({ authorityOwnerKey: () => 'o', ownerScopeKey: () => 'o', endpoint: () => 'e',
    encryptedSharing: () => false, agentNet, log: { warn: () => {} } });
  const result = await merge.aggregate(true, async () => ({ shares: [] }), { isCurrent: () => true }) as { authorityIncomplete?: true };
  assert.deepEqual([result.authorityIncomplete, writes], [undefined, ['guest m-a', 'aliases a']]);
});

test('a relay failure that lands after the scope moved leaves the failure count alone', async () => {
  const { fake, list, setCurrent } = setup({ legacy: false, services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  await list(true);
  const timeout = () => Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  let fail!: () => void;
  fake.replies.set('https://relay-a.test', () => new Promise((_resolve, reject) => { fail = () => reject(timeout()); }));
  const pending = list(true);
  await new Promise(resolve => setImmediate(resolve));
  setCurrent(false);
  fail();
  await assert.rejects(pending, /AGENT_NET_OWNER_CHANGED/);
  setCurrent(true);
  fake.replies.set('https://relay-a.test', async () => { throw timeout(); });
  assert.equal((await list(true)).retryAfterMs, 5_000, 'only the failure seen in scope counts toward the backoff');
});

test('a list read never creates the sharing vault while writes are held, and creates it before asking the relay once they are allowed', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-list-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const root = generateIdentity('network');
  const service: AgentNetSharingRoute = { v: 2, kind: 'provider-share', resourceId: 'pending-resource', server: 'https://relay.fixture.invalid',
    networkId: 'public:test', rootPublicKey: root.signingKey, hostDeviceId: generateIdentity('desktop').deviceId, region: 'global' };
  const asked: string[] = [];
  const network: HostAgentNetShareRoutesInput['network'] = {
    service: () => service, allowLegacy: () => false, encryptedActive: () => true, member: () => null,
    serverRoot: 'https://cindy.fixture.invalid', app: 'cindy', realm: 'global', displayName: () => 'Guest',
    fetch: async () => { asked.push('relay'); throw new TypeError('offline'); },
    identityCard: async () => { asked.push('card'); throw new TypeError('offline'); },
    createWebSocket: () => { throw new Error('not connected'); },
  };
  const codec = { encrypt: (plain: string) => Buffer.from(plain).toString('base64'), decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString() };
  let writable = false;
  const agentNet = providerShareListAgentNet({ network, device: () => 'device-a', writable: () => writable,
    assertWritable: () => { if (!writable) throw new Error('PRECONDITION_FAILED'); },
    open: check => createHostAgentNetShareRoutes({ profile, owner: 'owner', device: 'device-a', codec, network, check }) });
  const merge = createProviderShareListMerge({ authorityOwnerKey: () => 'o', ownerScopeKey: () => 'o', endpoint: () => 'e',
    encryptedSharing: () => true, agentNet, log: { warn: () => {} } });
  const vault = ownerScopedPath(profile, 'owner', 'device-link-relay', 'agent-net', 'sharing-v2.enc');
  await assert.rejects(merge.aggregate(true, async () => ({ shares: [] }), { isCurrent: () => true }), error => error instanceof ProviderShareListUnavailableError);
  assert.deepEqual([fs.existsSync(vault), asked], [false, []]);
  writable = true;
  await assert.rejects(merge.aggregate(true, async () => ({ shares: [] }), { isCurrent: () => true }), error => error instanceof ProviderShareListUnavailableError);
  assert.deepEqual([fs.existsSync(vault), asked.length > 0], [true, true]);
});

test('a received list that skipped an unreadable or unavailable vault stays incomplete and never confirms freshness', async () => {
  for (const unreadable of [true, 'AGENT_NET_SHARING_VAULT_UNAVAILABLE']) {
    const { list, setLegacy } = setup({ unreadable });
    setLegacy({ shares: [received('legacy')] });
    let fresh = 0;
    const result = await list(true, () => { fresh++; });
    assert.deepEqual([result.shares.map(share => share.shareId), result.authorityIncomplete, fresh], [['legacy'], true, 0], String(unreadable));
    assert.equal(typeof result.retryAfterMs, 'number');
  }
});

test('an alias write retried after a vault race merges into the reloaded route instead of the stale one', async () => {
  let conflicts = 1;
  const stored = new Map<string, AgentNetSharingRoute>([['a', route('https://relay-a.test', 'a', { memberId: 'm-a', guest: true,
    aliases: { invitations: ['old'] } })]]);
  const open = () => ({
    routes: () => [...stored.values()],
    services: () => [origin('https://relay-a.test')],
    pinnedMember: () => null,
    request: async () => ({ shares: [received('a')] }),
    remember: (next: AgentNetSharingRoute) => {
      if (conflicts-- > 0) {
        const current = stored.get(next.resourceId)!;
        stored.set(next.resourceId, { ...current, aliases: { ...current.aliases, invitations: ['old', 'concurrent'] } });
        throw new Error('AGENT_NET_SHARING_VAULT_CHANGED');
      }
      stored.set(next.resourceId, next);
      return next;
    },
    rememberGuest: (next: AgentNetSharingRoute) => stored.get(next.resourceId) ?? next,
    retireGuest: () => {},
    seedPersisted: () => true,
    persistSeed: () => {},
  }) as unknown as ReturnType<Parameters<typeof providerShareListAgentNet>[0]['open']>;
  const agentNet = providerShareListAgentNet({ open, device: () => DEVICE, writable: () => true, assertWritable: () => {},
    network: { service: () => null, encryptedActive: () => false, allowLegacy: () => false } });
  const merge = createProviderShareListMerge({ authorityOwnerKey: () => 'o', ownerScopeKey: () => 'o', endpoint: () => 'e',
    encryptedSharing: () => false, agentNet, log: { warn: () => {} } });
  await merge.aggregate(true, async () => ({ shares: [] }), { isCurrent: () => true });
  assert.deepEqual(stored.get('a')?.aliases?.invitations, ['old', 'concurrent']);
});

test('freshness is reported per source: only the sources that answered this round are confirmed, and rows map to their source', async () => {
  const { fake, merge, list, setLegacy } = setup({ services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  setLegacy({ shares: [received('legacy')] });
  const rounds: string[][] = [];
  const result = await list(true, sources => { rounds.push([...sources].sort()); });
  const relayKey = result.authoritySource('a')!, legacyKey = result.authoritySource('legacy')!;
  assert.deepEqual(rounds, [[relayKey, legacyKey].sort()]);
  assert.deepEqual([merge.sourceOf(true, 'a'), merge.sourceOf(true, 'legacy'), merge.sourceOf(false, 'a'), merge.sourceOf(true, 'none')],
    [relayKey, legacyKey, undefined, undefined]);
  assert.deepEqual([merge.sourceRoute(true, 'a'), merge.sourceRoute(true, 'legacy'), merge.sourceRoute(false, 'legacy'),
    merge.sourceRoute(true, 'none')], ['agent-net', 'legacy', 'unknown', 'unknown']);
  fake.replies.set('https://relay-a.test', async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  const partial = await list(true, sources => { rounds.push([...sources]); });
  assert.deepEqual([partial.shares.map(share => share.shareId).sort(), rounds[1]], [['a', 'legacy'], [legacyKey]]);
  fake.replies.set('https://relay-a.test', async () => { throw new Error('offline'); });
  setLegacy(null);
  await list(true, sources => { rounds.push([...sources]); }).catch(() => {});
  assert.equal(rounds.length, 2, 'a round in which no source answered confirms nothing');
});

test('a legacy-listed share is classified legacy only while every Agent-Net list source reads cleanly', async () => {
  const { fake, merge, list, setLegacy } = setup({ services: [origin('https://relay-a.test')] });
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  setLegacy({ shares: [received('moved')] });
  await list(true);
  assert.deepEqual([merge.sourceRoute(true, 'a'), merge.sourceRoute(true, 'moved')], ['agent-net', 'legacy']);
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a'), received('moved')] }));
  await list(true).catch(() => undefined);
  assert.deepEqual([merge.sourceRoute(true, 'moved'), merge.sourceRoute(true, 'a')], ['unknown', 'agent-net'],
    'the relay claiming a legacy-listed share leaves it unresolved, not legacy');
  fake.replies.set('https://relay-a.test', async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  await list(true).catch(() => undefined);
  assert.equal(merge.sourceRoute(true, 'moved'), 'unknown', 'an unreadable Agent-Net source leaves legacy rows unresolved');
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  await list(true);
  assert.deepEqual([merge.sourceRoute(true, 'moved'), merge.sourceRoute(true, 'a')], ['legacy', 'agent-net']);
});

test('rows kept from another endpoint\'s legacy list are not legacy for the current endpoint', async () => {
  let endpoint = 'https://device-link-a.test';
  const { merge, list, setLegacy } = setup({}, { endpoint: () => endpoint });
  setLegacy({ shares: [received('old')] });
  await list(true);
  assert.equal(merge.sourceRoute(true, 'old'), 'legacy');
  endpoint = 'https://device-link-b.test';
  setLegacy({ shares: [received('new')] });
  await list(true).catch(() => undefined);
  assert.equal(merge.sourceRoute(true, 'new'), 'legacy');
  assert.equal(merge.sourceRoute(true, 'old'), 'unknown');
});

test('a legacy-listed share stays unresolved while an Agent-Net source has not answered yet, and a source no longer read does not block it', async () => {
  const { fake, merge, list, setLegacy } = setup({ services: [origin('https://relay-a.test')] });
  let answer!: (value: unknown) => void;
  fake.replies.set('https://relay-a.test', () => new Promise(resolve => { answer = resolve; }));
  setLegacy({ shares: [received('moved')] });
  const first = list(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(merge.sourceRoute(true, 'moved'), 'unknown', 'the first Agent-Net read is still in flight');
  answer({ shares: [received('a')] });
  await first;
  assert.equal(merge.sourceRoute(true, 'moved'), 'legacy');

  fake.services = [origin('https://relay-a.test'), origin('https://relay-b.test')];
  let late!: (value: unknown) => void;
  fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  fake.replies.set('https://relay-b.test', () => new Promise(resolve => { late = resolve; }));
  const second = list(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(merge.sourceRoute(true, 'moved'), 'unknown', 'a newly added Agent-Net source has not answered yet');
  late({ shares: [] });
  await second;
  assert.equal(merge.sourceRoute(true, 'moved'), 'legacy');

  fake.replies.set('https://relay-b.test', async () => { throw Object.assign(new Error('boom'), { status: 500 }); });
  await list(true).catch(() => undefined);
  assert.equal(merge.sourceRoute(true, 'moved'), 'unknown');
  fake.services = [origin('https://relay-a.test')];
  await list(true);
  assert.equal(merge.sourceRoute(true, 'moved'), 'legacy', 'a failure left by a source that is no longer read does not hold legacy back');

  fake.legacy = false;
  await list(true).catch(() => undefined);
  assert.equal(merge.sourceRoute(true, 'moved'), 'unknown', 'rows kept from a server list that is no longer read are not legacy');
});

function vaultOver(fake: Fake, state: { seeded: boolean }) {
  const net = fakeNet(fake), journal: string[] = [];
  const hooks = { before: null as null | (() => void), after: null as null | (() => void), fail: null as unknown };
  let lock: Promise<unknown> = Promise.resolve();
  const locked = <T>(label: string, run: () => Promise<T>) => {
    const next = lock.then(async () => { journal.push(label); return run(); });
    lock = next.catch(() => undefined);
    return next;
  };
  const vault: ProviderShareListVault = {
    open: check => ({
      device: net.device, selected: net.selected, active: net.active, allowsLegacy: net.allowsLegacy, services: net.services, hosts: net.hosts,
      known: () => { check(); return net.known(); },
      seedPersisted: () => state.seeded,
      request: async (target, requestPath, options) => {
        check();
        journal.push('request ' + target.server);
        return net.read(target, requestPath, options.signal!);
      },
    }),
    commit: (check, change) => locked('commit', async () => {
      hooks.before?.();
      check();
      if (hooks.fail) throw hooks.fail;
      const value = change({ known: net.known, rememberHost: net.rememberHost, rememberGuest: net.rememberGuest, rememberAliases: net.rememberAliases,
        retireGuest: net.retireGuest, persistSeed: version => { state.seeded = true; fake.writes.push('seed ' + version); } });
      hooks.after?.();
      return value;
    }),
  };
  return { vault, journal, hooks, ownerWrite: () => locked('owner write', async () => {}) };
}

function vaultSetup(overrides: Partial<Fake> = {}) {
  const fake: Fake = { known: [], services: [], selected: null, legacy: true, active: false, unreadable: false, replies: new Map(),
    reads: [], writes: [], ...overrides };
  const state = { writable: true, seeded: true };
  const box = vaultOver(fake, state);
  const agentNet = providerShareListVaultAgentNet({ vault: box.vault, writable: () => state.writable,
    assertWritable: () => { if (!state.writable) throw new Error('PRECONDITION_FAILED'); } });
  return { ...setup(fake, { agentNet }), fake, state, agentNet, ...box };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('through the vault the seed and each source are saved in their own short transactions, and the relay read happens outside them', async () => {
  const stale = route('https://relay-a.test', 'gone', { memberId: 'm-gone', guest: true });
  const v = vaultSetup({ known: [stale], services: [origin('https://relay-a.test')] });
  v.state.seeded = false;
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  v.setLegacy({ shares: [received('legacy')] });
  const result = await v.list(true);
  assert.deepEqual(result.shares.map(share => share.shareId).sort(), ['a', 'legacy']);
  assert.equal(result.authorityIncomplete, undefined);
  assert.deepEqual(v.journal, ['commit', 'request https://relay-a.test', 'commit']);
  assert.deepEqual(v.fake.writes, ['seed 2', 'guest a m-a', 'aliases a {"members":["m-a"],"requests":[],"invitations":[]}', 'retire gone']);
  const net = v.agentNet(() => {});
  for (const write of [() => net.rememberHost('a', origin('https://relay-a.test')), () => net.rememberGuest(route('https://relay-a.test', 'a'), 'm-a'),
    () => net.rememberAliases(route('https://relay-a.test', 'a'), () => ({})), () => net.retireGuest('a')]) {
    assert.throws(write, /AGENT_NET_SHARING_VAULT_READ_ONLY/);
  }
  const wired: HostReceivedSharesDeps['agentNet'] = v.agentNet;
  assert.equal(typeof wired, 'function');
});

test('an owner write goes ahead while a list read through the vault waits on the relay', async () => {
  const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
  let release!: () => void;
  v.fake.replies.set('https://relay-a.test', () => new Promise(resolve => { release = () => resolve({ shares: [received('a')] }); }));
  const pending = v.list(true);
  await tick();
  await v.ownerWrite();
  assert.deepEqual(v.journal, ['request https://relay-a.test', 'owner write']);
  release();
  assert.deepEqual((await pending).shares.map(share => share.shareId), ['a']);
  assert.deepEqual(v.journal, ['request https://relay-a.test', 'owner write', 'commit']);
});

test('two sources returning the same share at once: only one saves and confirms it, the other fails as a conflict', async () => {
  const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test'), origin('https://relay-b.test')] });
  for (const server of ['https://relay-a.test', 'https://relay-b.test']) v.fake.replies.set(server, async () => ({ shares: [received('same')] }));
  const result = await v.list(true);
  assert.deepEqual(result.shares.map(share => share.shareId), ['same']);
  assert.equal(result.authorityIncomplete, true);
  assert.deepEqual(v.fake.writes.filter(write => write.startsWith('guest ')), ['guest same m-same']);
  assert.deepEqual(v.journal, ['request https://relay-a.test', 'request https://relay-b.test', 'commit']);
});

test('an owner change before or after the short transaction fails the list instead of publishing for the next owner', async () => {
  for (const at of ['before', 'after'] as const) {
    const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
    v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
    v.hooks[at] = () => v.setOwner('owner-2');
    await assert.rejects(v.list(true), /AGENT_NET_OWNER_CHANGED/, at);
    assert.equal(v.fake.writes.length, at === 'before' ? 0 : 2, at);
  }
});

test('a hold or a moved writer during the short transaction fails that source, keeps the last list and saves nothing; the retry recovers', async () => {
  const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  await v.list(true);
  const saved = [...v.fake.writes];
  for (const stop of [() => { v.state.writable = false; }, () => { v.hooks.fail = new Error('AGENT_NET_SHARING_WRITER_MOVED'); }]) {
    v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a'), received('b')] }));
    v.hooks.before = stop;
    const failed = await v.list(true);
    assert.deepEqual([failed.shares.map(share => share.shareId), failed.authorityIncomplete, failed.unavailableShareIds], [['a'], true, ['a']]);
    assert.deepEqual(v.fake.writes, saved);
    v.hooks.before = null; v.hooks.fail = null; v.state.writable = true;
  }
  const recovered = await v.list(true);
  assert.deepEqual([recovered.shares.map(share => share.shareId), recovered.authorityIncomplete, recovered.unavailableShareIds], [['a', 'b'], undefined, []]);
  assert.ok(v.fake.writes.includes('guest b m-b'));
});

test('a save that fails is not confirmed and keeps the previous list within its grace; the next round saves and confirms', async () => {
  const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  const rounds: string[][] = [];
  await v.list(true, sources => { rounds.push([...sources]); });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('b')] }));
  v.hooks.fail = Object.assign(new Error('disk full'), { status: 503 });
  const failed = await v.list(true, sources => { rounds.push([...sources]); });
  assert.deepEqual([failed.shares.map(share => share.shareId), failed.retainedShareIds, failed.retryAfterMs], [['a'], ['a'], 5_000]);
  assert.equal(rounds.length, 1, 'a source whose save failed is not reported fresh');
  v.hooks.fail = null;
  const recovered = await v.list(true, sources => { rounds.push([...sources]); });
  assert.deepEqual([recovered.shares.map(share => share.shareId), recovered.authorityIncomplete, rounds.length], [['b'], undefined, 2]);
});

test('member changes and departures that land during the short transaction count in the final rows and in what is saved', async () => {
  const host = origin('https://relay-a.test');
  const v = vaultSetup({ legacy: false, services: [host] });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [owned('mine', [{ memberId: 'g-1' }, { memberId: 'g-2' }])] }));
  await v.list(false);
  v.fake.writes.length = 0;
  v.hooks.before = () => { v.merge.captureMemberCommit('g-1', host)('removed'); };
  v.hooks.after = () => { v.merge.captureMemberCommit('g-2', host)('paused'); };
  const result = await v.list(false);
  assert.deepEqual(result.shares[0].members?.map(member => [member.memberId, member.status]), [['g-2', 'paused']]);
  assert.deepEqual(v.fake.writes, ['host mine', 'aliases mine {"members":["g-2"],"requests":[],"invitations":[]}']);
  const guest = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
  guest.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a'), received('b')] }));
  guest.hooks.after = () => guest.merge.forgetMember('m-a', origin('https://relay-a.test', { guest: true }));
  assert.deepEqual((await guest.list(true)).shares.map(share => share.shareId), ['b']);
});

test('without write access the vault list writes nothing, reads with the stored routes, and reports a held vault when no seed is saved', async () => {
  const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  v.state.writable = false;
  v.state.seeded = false;
  await assert.rejects(v.list(true), error => error instanceof ProviderShareListUnavailableError);
  assert.deepEqual([v.journal, v.fake.reads, v.fake.writes], [[], [], []]);
  v.state.seeded = true;
  const held = await v.list(true);
  assert.deepEqual([held.shares.map(share => share.shareId), held.authorityIncomplete, v.journal, v.fake.writes],
    [['a'], undefined, ['request https://relay-a.test'], []]);
});

test('a slow received list does not retire guest routes admitted or re-admitted while it was in flight', async () => {
  const gone = route('https://relay-a.test', 'gone', { memberId: 'm-gone', guest: true });
  const old = route('https://relay-a.test', 'old', { memberId: 'm-old', guest: true });
  const v = vaultSetup({ legacy: false, known: [gone, old], services: [origin('https://relay-a.test')] });
  let release!: () => void;
  v.fake.replies.set('https://relay-a.test', () => new Promise(resolve => { release = () => resolve({ shares: [received('a')] }); }));
  const pending = v.list(true);
  await tick();
  v.fake.known[0] = { ...gone, memberId: 'm-again' };
  v.fake.known.push(route('https://relay-a.test', 'joined', { memberId: 'm-joined', guest: true }));
  release();
  await pending;
  assert.deepEqual(v.fake.writes.filter(write => write.startsWith('retire ')), ['retire old']);
});

test('a commit port that does not check the owner itself still writes nothing for the next owner', async () => {
  let s!: ReturnType<typeof setup>;
  s = setup({ legacy: false, services: [origin('https://relay-a.test')] }, { agentNet: () => {
    const net = fakeNet(s.fake);
    return { ...net, commit: async change => { s.setOwner('owner-2'); change(net); } };
  } });
  s.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  await assert.rejects(s.list(true), /AGENT_NET_OWNER_CHANGED/);
  assert.deepEqual(s.fake.writes, []);
});

test('an invalidation that lands during the short transaction leaves the source unconfirmed instead of reporting the old read fresh', async () => {
  const v = vaultSetup({ legacy: false, services: [origin('https://relay-a.test')] });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a')] }));
  const rounds: string[][] = [];
  await v.list(true, sources => { rounds.push([...sources]); });
  v.fake.replies.set('https://relay-a.test', async () => ({ shares: [received('a'), received('b')] }));
  v.hooks.after = () => v.merge.invalidate(true);
  const result = await v.list(true, sources => { rounds.push([...sources]); });
  assert.deepEqual([result.shares.map(share => share.shareId), result.authorityIncomplete, result.unavailableShareIds, result.retryAfterMs],
    [['a'], true, ['a'], 5_000]);
  assert.equal(rounds.length, 1, 'the superseded read is not reported fresh');
});

test('received list merge preserves pending invitations, filters accepted or forgotten members and omits invitations when legacy is unusable', async () => {
  const { merge } = setup();
  const scope = { isCurrent: () => true };
  const invite = (shareId: string, memberId: string) => ({
    shareId,
    memberId,
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: 'device-host',
    deviceName: 'Owner Mac',
    owner: { ...person, displayName: 'Owner' },
    invitedAt: '2026-12-29T00:00:00.000Z',
    ownerPaused: false,
  });
  const read = (fn: () => Promise<unknown>) => merge.aggregate(true, fn, scope) as Promise<{
    shares: { shareId: string }[];
    invitations?: { shareId: string; memberId: string }[];
  }>;
  const first = await read(async () => ({
    shares: [received('accepted')],
    invitations: [invite('accepted', 'm-accepted'), invite('pending-1', 'm-inv-1'), invite('pending-2', 'm-inv-2')],
  }));
  assert.deepEqual(first.shares.map(share => share.shareId), ['accepted']);
  assert.deepEqual(first.invitations?.map(item => item.memberId), ['m-inv-1', 'm-inv-2']);

  merge.forgetMember('m-inv-1', null);
  const degraded = await read(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  assert.deepEqual(degraded.invitations?.map(item => item.memberId), ['m-inv-2']);

  let release!: () => void;
  const pending = read(() => new Promise(resolve => {
    release = () => resolve({ shares: [], invitations: [invite('pending-2', 'm-inv-2'), invite('pending-3', 'm-inv-3')] });
  }));
  await tick();
  merge.forgetMember('m-inv-2', null);
  release();
  assert.deepEqual((await pending).invitations?.map(item => item.memberId), ['m-inv-3']);

  merge.invalidate(true);
  const unusable = await read(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  assert.equal(unusable.invitations, undefined);
});
