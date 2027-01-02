import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { ProviderShareApi } from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { addProviderShareAlias, createProviderShareAliasApi } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { createHostSharedTaskApi } from '../../shared-tasks.js';
import { afterVaultChange, createHostAgentNetShareRoutes, type HostAgentNetShareRoutesInput } from './agentNetShareRoutesCore.js';

const codec = {
  encrypt: (plain: string) => Buffer.from(plain).toString('base64'),
  decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString(),
};
const root = generateIdentity('network'), host = generateIdentity('desktop');
const base: AgentNetSharingRoute = { v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example',
  networkId: 'public:test', rootPublicKey: root.signingKey, hostDeviceId: host.deviceId, region: 'global' };
const seed = 'A'.repeat(43);

function fixture(overrides: Partial<HostAgentNetShareRoutesInput['network']> = {}) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-routes-')));
  let requests = 0, allowed = true;
  const network: HostAgentNetShareRoutesInput['network'] = {
    service: () => null, allowLegacy: () => true, encryptedActive: () => false, member: () => null,
    serverRoot: 'https://cindy.example', app: 'cindy', realm: 'global', displayName: () => 'Guest',
    fetch: async () => { requests++; throw new Error('network is not part of this fixture'); },
    identityCard: async () => { requests++; throw new Error('identity is not part of this fixture'); },
    createWebSocket: () => { throw new Error('not connected'); },
    ...overrides,
  };
  const check = () => { if (!allowed) throw new Error('SCOPE_CHANGED'); };
  const open = () => createHostAgentNetShareRoutes({ profile, owner: 'owner', device: 'device-a', codec, network, check });
  const file = (version: 2 | 3) => ownerScopedPath(profile, 'owner', 'device-link-relay', 'agent-net', `sharing-v${version}.enc`);
  const saved = (version: 2 | 3) => fs.existsSync(file(version)) ? JSON.parse(codec.decrypt(fs.readFileSync(file(version), 'utf8'))) : null;
  const sharedTasks = () => createHostSharedTaskApi(profile, 'owner', 'device-a', codec,
    { ...network, legacyRequest: async () => { requests++; throw new Error('legacy'); } }, check);
  return { open, sharedTasks, saved, file, network, requests: () => requests, revoke: () => { allowed = false; },
    cleanup: () => fs.rmSync(profile, { recursive: true, force: true }) };
}

test('routes of both kinds share one vault and stay separated by kind', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  routes.remember(base);
  routes.remember({ ...base, kind: 'shared-task' });
  const reopened = f.open();
  assert.deepEqual(reopened.routes('provider-share'), [base]);
  assert.deepEqual(reopened.route('shared-task', 'share-1'), { ...base, kind: 'shared-task' });
  assert.equal(reopened.route('provider-share', 'missing'), null);
  assert.equal(f.saved(2).routes.length, 2);
  assert.equal(f.saved(3), null);
});

test('remember refuses a different origin or member and only re-admission may replace the member', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  routes.remember({ ...base, guest: true, memberId: 'member-1', seed });
  assert.throws(() => routes.remember({ ...base, server: 'https://other.example' }), /AGENT_NET_SHARING_ROUTE_CONFLICT/);
  assert.throws(() => routes.remember({ ...base, guest: true, memberId: 'member-2', seed }), /AGENT_NET_SHARING_ROUTE_CONFLICT/);
  assert.equal(f.open().route('provider-share', 'share-1')?.memberId, 'member-1');
  routes.remember({ ...base, guest: true, memberId: 'member-2', seed }, { newAdmission: true });
  assert.equal(f.open().route('provider-share', 'share-1')?.memberId, 'member-2');
});

test('aliases merge per category and resolve the owning route', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  const ports = routes.providerShareAliasPorts({} as ProviderShareApi, { identityCard: async () => 'card', failed: error => { throw error; } });
  routes.remember(base);
  ports.rememberAliases(base, { invitations: ['inv-1'] });
  ports.rememberAliases(ports.route('share-1')!, { requests: ['req-1'] });
  const reopened = f.open();
  assert.deepEqual(reopened.route('provider-share', 'share-1')?.aliases, { invitations: ['inv-1'], requests: ['req-1'] });
  assert.equal(reopened.alias('provider-share', 'requests', 'req-1')?.resourceId, 'share-1');
  assert.equal(reopened.alias('provider-share', 'members', 'req-1'), null);
  assert.equal(reopened.alias('shared-task', 'requests', 'req-1'), null);
  routes.rememberGuest({ ...base, aliases: { invitations: ['inv-1'] } }, 'member-1');
  assert.deepEqual(f.open().route('provider-share', 'share-1')?.aliases, { invitations: ['inv-1'], requests: ['req-1'] });
});

test('a vault written by another instance is never overwritten', t => {
  const f = fixture();
  t.after(f.cleanup);
  const first = f.open(), second = f.open();
  assert.deepEqual(second.routes('provider-share'), []);
  first.remember(base);
  assert.throws(() => second.remember({ ...base, resourceId: 'share-2' }), /AGENT_NET_SHARING_VAULT_CHANGED/);
  assert.deepEqual(f.open().routes('provider-share').map(route => route.resourceId), ['share-1']);
});

test('a write retried after another instance saved reads the saved vault again', t => {
  const f = fixture();
  t.after(f.cleanup);
  f.open().rememberGuest(base, 'member-1');
  const first = f.open(), second = f.open();
  const stale = second.route('provider-share', 'share-1');
  assert.equal(stale?.retired, false);
  first.retireGuest('provider-share', 'share-1');
  const saved = fs.readFileSync(f.file(2), 'utf8');
  afterVaultChange(() => second.retireGuest('provider-share', 'share-1'));
  assert.equal(second.route('provider-share', 'share-1')?.retired, true);
  assert.equal(fs.readFileSync(f.file(2), 'utf8'), saved);
  first.rememberGuest(base, 'member-1');
  const seen: (string | undefined)[] = [];
  const third = f.open();
  third.route('provider-share', 'share-1');
  first.rememberGuest({ ...base, aliases: { invitations: ['inv-1'] } }, 'member-1');
  afterVaultChange(() => {
    seen.push(third.route('provider-share', 'share-1')?.aliases?.invitations?.[0]);
    third.retireGuest('provider-share', 'share-1');
  });
  assert.deepEqual(seen, [undefined, 'inv-1']);
});

test('a revoked scope writes nothing', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  routes.remember(base);
  const before = fs.readFileSync(f.file(2), 'utf8');
  f.revoke();
  assert.throws(() => routes.remember({ ...base, resourceId: 'share-2' }), /SCOPE_CHANGED/);
  assert.throws(() => routes.rememberService({ ...base, resourceId: 'pending-resource' }), /SCOPE_CHANGED/);
  assert.equal(fs.readFileSync(f.file(2), 'utf8'), before);
});

test('guest admission keeps the seed for the same member, renews it for a new one, and retirement is sticky', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  const admitted = routes.rememberGuest(base, 'member-1');
  assert.equal(admitted.guest, true);
  assert.match(admitted.seed!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(routes.rememberGuest(base, 'member-1').seed, admitted.seed);
  assert.equal(routes.rememberGuest({ ...base, aliases: { requests: ['req-1'] } }).memberId, 'member-1');
  routes.retireGuest('provider-share', 'share-1');
  assert.equal(f.open().route('provider-share', 'share-1')?.retired, true);
  const readmitted = routes.rememberGuest(base, 'member-2');
  assert.equal(readmitted.retired, false);
  assert.notEqual(readmitted.seed, admitted.seed);
});

test('services are deduplicated by origin', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  routes.rememberService({ ...base, resourceId: 'pending-resource' });
  routes.rememberService({ ...base, resourceId: 'pending-resource', kind: 'shared-task' });
  assert.equal(f.open().services().length, 1);
});

test('invitation links round-trip and refuse a pinned conflict or our own private host', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  const link = routes.linkFor(base, 'B'.repeat(43));
  assert.deepEqual(routes.invitationRoute(link, 'provider-share'), { route: { ...base, guest: true }, invitation: 'B'.repeat(43) });
  assert.equal(routes.invitationRoute(link, 'shared-task'), null);
  routes.remember({ ...base, server: 'https://other.example' });
  assert.throws(() => routes.invitationRoute(link, 'provider-share'), /AGENT_NET_SHARING_ROUTE_CONFLICT/);

  const own = fixture({ member: () => ({ rootPublicKey: base.rootPublicKey, base: base.server,
    certificate: { networkId: 'private:test' } } as unknown as AgentNetClient) });
  t.after(own.cleanup);
  const privateLink = own.open().linkFor({ ...base, v: 3, networkId: 'private:test' }, 'B'.repeat(43));
  assert.throws(() => own.open().invitationRoute(privateLink, 'provider-share'), (error: { code?: string }) => error.code === 'PROVIDER_SHARE_SELF');
});

function legacyApi(calls: string[]): ProviderShareApi {
  const record = (name: string) => async (...args: unknown[]) => { calls.push(name); return { status: 'active', args } as never; };
  return new Proxy({}, { get: (_, name: string) => record(name) }) as ProviderShareApi;
}

test('provider share commands route by alias, and a retired guest can still reach its share to rejoin', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open(), calls: string[] = [], failures: string[] = [];
  routes.remember({ ...base, guest: true, memberId: 'member-1', seed, retired: true, aliases: { requests: ['req-1'], members: ['member-1'] } });
  const api = createProviderShareAliasApi(routes.providerShareAliasPorts(legacyApi(calls), {
    identityCard: async () => 'card',
    failed: error => { failures.push((error as Error).message); throw error; },
  }));
  await api.reject('req-legacy');
  assert.deepEqual(calls, ['reject']);
  await assert.rejects(api.reject('req-1'));
  assert.equal(failures.length, 1);
  assert.notEqual(failures[0], 'PERMISSION_DENIED');
  const sent = f.requests();
  assert.ok(sent > 0);
  await assert.rejects(api.setMember('member-1', 'pause'), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(calls, ['reject']);
  assert.equal(f.requests(), sent);
  assert.throws(() => routes.business(routes.route('provider-share', 'share-1')!, { refuseRetired: true }), /PERMISSION_DENIED/);
});

test('createLink refuses before any request or write when Agent-Net is required but not ready', async t => {
  const f = fixture({ encryptedActive: () => true });
  t.after(f.cleanup);
  const calls: string[] = [];
  let cards = 0;
  const api = createProviderShareAliasApi(f.open().providerShareAliasPorts(legacyApi(calls), {
    identityCard: async () => { cards++; return 'card'; }, failed: error => { throw error; } }));
  await assert.rejects(api.createLink({ providerId: 'p', displayName: 'P' } as never), (error: { code?: string }) => error.code === 'DEVICE_LINK_NOT_CONNECTED');
  assert.deepEqual(calls, []);
  assert.equal(cards, 0);
  assert.equal(f.requests(), 0);
  assert.equal(f.saved(2), null);
  assert.equal(f.saved(3), null);
});

test('shared tasks still refuse a retired route before any request', async t => {
  const f = fixture();
  t.after(f.cleanup);
  f.open().remember({ ...base, kind: 'shared-task', guest: true, memberId: 'member-1', seed, retired: true });
  await assert.rejects(f.sharedTasks().tasks.get('share-1'), /PERMISSION_DENIED/);
  assert.equal(f.requests(), 0);
});

const relayRoute: AgentNetSharingRoute = { ...base, v: 3, server: 'http://relay.lan:7300', networkId: 'private:relay-a' };
const relayMember = { rootPublicKey: relayRoute.rootPublicKey, base: relayRoute.server,
  certificate: { networkId: relayRoute.networkId } } as unknown as AgentNetClient;

test('a provider-share route on a relay this command did not prefetch keeps the whole vault readable', async t => {
  let pinned: AgentNetClient | null = relayMember;
  const f = fixture({ member: () => pinned });
  t.after(f.cleanup);
  const writer = f.open();
  writer.remember(relayRoute);
  writer.rememberService({ ...relayRoute, resourceId: 'pending-resource' });
  writer.remember({ ...base, kind: 'shared-task', resourceId: 'task-1' });

  pinned = null;
  const reader = f.open();
  assert.deepEqual(reader.routes('provider-share'), [relayRoute]);
  assert.equal(reader.route('shared-task', 'task-1')?.resourceId, 'task-1');
  assert.equal(reader.services().length, 1);
  assert.throws(() => reader.business(relayRoute), /AGENT_NET_SHARING_MEMBER_UNAVAILABLE/);
  await assert.rejects(reader.request(relayRoute, '/api/device-link/provider-shares', { method: 'GET' } as never),
    /AGENT_NET_SHARING_MEMBER_UNAVAILABLE/);
  const before = fs.readFileSync(f.file(3), 'utf8');
  assert.throws(() => reader.remember({ ...relayRoute, resourceId: 'share-2' }), /AGENT_NET_SHARING_MEMBER_UNAVAILABLE/);
  assert.equal(fs.readFileSync(f.file(3), 'utf8'), before);
  assert.equal(f.requests(), 0);
});

test('a plain-HTTP guest route without a member is still refused as unreadable', t => {
  const f = fixture();
  t.after(f.cleanup);
  fs.mkdirSync(path.dirname(f.file(3)), { recursive: true });
  const doc = { version: 3, seed, routes: [{ ...relayRoute, guest: true }] };
  fs.writeFileSync(f.file(3), codec.encrypt(JSON.stringify(doc)));
  assert.throws(() => f.open().routes('shared-task'), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
});

test('a plain-HTTP guest or retired route is refused on write, so the vault stays readable', t => {
  const f = fixture({ member: () => relayMember });
  t.after(f.cleanup);
  const routes = f.open();
  routes.remember({ ...relayRoute, kind: 'shared-task', resourceId: 'task-1' });
  const before = fs.readFileSync(f.file(3), 'utf8');
  const guest = { ...relayRoute, kind: 'shared-task' as const, resourceId: 'task-2', guest: true as const };
  assert.throws(() => routes.remember(guest), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
  assert.throws(() => routes.remember({ ...guest, guest: undefined, retired: true }), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
  assert.throws(() => routes.rememberGuest({ ...relayRoute, resourceId: 'share-9' }), /AGENT_NET_SHARING_VAULT_UNREADABLE/);
  assert.equal(fs.readFileSync(f.file(3), 'utf8'), before);
  assert.deepEqual(f.open().routes('shared-task').map(route => route.resourceId), ['task-1']);
});

test('joining a share hosted on another relay of this account is refused before any request', async t => {
  const owned: string[] = [];
  const f = fixture({ ownsPrivateRelay: route => { owned.push(route.networkId); return route.networkId === 'private:relay-a'; } });
  t.after(f.cleanup);
  const routes = f.open();
  const providerLink = routes.linkFor({ ...base, v: 3, networkId: 'private:relay-a' }, 'B'.repeat(43));
  assert.throws(() => routes.invitationRoute(providerLink, 'provider-share'), (error: { code?: string }) => error.code === 'PROVIDER_SHARE_SELF');
  const taskLink = routes.linkFor({ ...base, kind: 'shared-task', v: 3, networkId: 'private:relay-a' }, 'B'.repeat(43));
  assert.throws(() => routes.invitationRoute(taskLink, 'shared-task'), /SHARED_TASK_SELF_JOIN/);
  await assert.rejects(f.sharedTasks().tasks.join(taskLink, 'Guest'), /SHARED_TASK_SELF_JOIN/);
  const foreign = routes.linkFor({ ...base, v: 3, networkId: 'private:relay-b' }, 'B'.repeat(43));
  assert.equal(routes.invitationRoute(foreign, 'provider-share')?.route.networkId, 'private:relay-b');
  const legacyV2 = routes.linkFor({ ...base, networkId: 'private:relay-a' }, 'B'.repeat(43));
  assert.equal(routes.invitationRoute(legacyV2, 'provider-share')?.route.v, 2);
  assert.ok(owned.every(id => id.startsWith('private:')));
  assert.equal(f.requests(), 0);
  assert.equal(f.saved(2), null);
  assert.equal(f.saved(3), null);
});

test('services refuse member routes and deduplicate by origin like the desktop', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  assert.throws(() => routes.rememberService({ ...base, resourceId: 'pending-resource', memberId: 'member-1', seed }),
    /INVALID_AGENT_NET_SHARING_SERVICE/);
  assert.equal(f.saved(2), null);
  routes.rememberService({ ...base, resourceId: 'pending-resource' });
  routes.rememberService({ ...base, resourceId: 'pending-resource', region: 'cn' });
  routes.rememberService({ ...base, resourceId: 'pending-resource', hostDeviceId: 'other-device' });
  assert.equal(f.open().services().length, 1);
  routes.rememberService({ ...base, resourceId: 'pending-resource', networkId: 'public:other' });
  assert.equal(f.open().services().length, 2);
});

test('the shared alias helper merges into the latest stored route', t => {
  const f = fixture();
  t.after(f.cleanup);
  const routes = f.open();
  const ports = routes.providerShareAliasPorts({} as ProviderShareApi, { identityCard: async () => 'card', failed: error => { throw error; } });
  routes.remember({ ...base, aliases: { invitations: ['inv-1'] } });
  addProviderShareAlias(ports, base, 'invitations', 'inv-2');
  addProviderShareAlias(ports, base, 'invitations', 'inv-2');
  addProviderShareAlias(ports, base, 'members', 'member-1');
  assert.deepEqual(f.open().route('provider-share', 'share-1')?.aliases, { invitations: ['inv-1', 'inv-2'], members: ['member-1'] });
});

test('a per-request send check runs right before the relay fetch, after the client prepared the request', async t => {
  const log: string[] = [];
  const f = fixture({ fetch: async () => { log.push('fetch'); throw new Error('network is not part of this fixture'); } });
  t.after(f.cleanup);
  const guest: AgentNetSharingRoute = { ...base, v: 3, networkId: 'private:relay-a', guest: true };
  const routes = f.open();
  await assert.rejects(routes.request(guest, '/api/device-link/provider-shares/preview', { method: 'POST', body: {} },
    () => { log.push('check'); throw new Error('CALLER_CHANGED'); }), /CALLER_CHANGED/);
  assert.deepEqual(log, ['check'], 'a caller change while the request was being prepared sends nothing');
  await assert.rejects(routes.request(guest, '/api/device-link/provider-shares/preview', { method: 'POST', body: {} },
    () => { log.push('check'); }), /network is not part of this fixture/);
  assert.deepEqual(log, ['check', 'check', 'fetch']);
});

test('an alias written after the relay accepted is merged into a vault another instance changed meanwhile', t => {
  const f = fixture();
  t.after(f.cleanup);
  const stale = f.open(), other = f.open();
  stale.remember({ ...base, aliases: { invitations: ['inv-1'] } });
  const ports = stale.providerShareAliasPorts({} as ProviderShareApi, { failed: error => { throw error; }, identityCard: async () => '' });
  assert.equal(ports.route('share-1')?.aliases?.invitations?.length, 1);
  other.remember({ ...other.route('provider-share', 'share-1')!, aliases: { invitations: ['inv-1', 'inv-2'], requests: ['req-0'] } });
  addProviderShareAlias(ports, base, 'requests', 'req-1');
  assert.deepEqual(f.open().route('provider-share', 'share-1')?.aliases, { invitations: ['inv-1', 'inv-2'], requests: ['req-0', 'req-1'] });
});
