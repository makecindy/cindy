import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { buildProviderShareLink, createProviderShareApi, type ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.js';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { configureProviderShareGuestPrefs } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { startHostProfileCutover } from '../agent/production-cutover.js';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import { linkedSharesFile } from '../assembly/provider-share-linked-host.js';
import type { wireHostShares } from '../assembly/provider-share-command.js';
import type { HostProviderShareLocalDomain, HostProviderShareLocalDomainSources } from '../assembly/provider-share-local-domain.js';
import { createHostSubscriptionAccountFactsSource } from '../assembly/subscription-account-facts.js';
import { createEventHub } from '../events.mjs';
import { hostOutbound } from '../outbound.mjs';
import { acquireHostServiceLease } from '../runtime-lock.js';
import { createHostServerApi } from '../server-api.js';

export const PROVIDER = 'anthropic';
export const SHARE = 'share-owned';
export const MEMBER = 'member-one';
export const DEVICE = 'share-entry-device';
export const CN_ENDPOINT = 'https://link.cn.fixture.invalid';
const JOINED = '2026-12-01T00:00:00.000Z';
const SHARES = '/api/device-link/provider-shares';
export type ShareRealm = 'cn' | 'global';
export const shareEndpoint = (realm: ShareRealm) => realm === 'cn' ? CN_ENDPOINT : PARITY_ENDPOINT;
export const LINK = 'a'.repeat(64);
const INVITATION = buildProviderShareLink('I'.repeat(43), PARITY_ENDPOINT, 'cindy');
export const RESHARE = '11111111-1111-4111-8111-111111111111';
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const later = () => new Date(Date.now() + 3_600_000).toISOString();
export const refuse = async (): Promise<never> => { throw new Error('unexpected read'); };
export const request = (requestId: string) => ({ ...person, requestId, pairingCode: '1234', createdAt: JOINED, expiresAt: later() });
const member = (memberId: string) => ({ ...person, memberId, status: 'active', joinedAt: JOINED });
export const custodyItem = (providerId: string, status: 'active' | 'stopped') => ({ custodyId: 'custody-1', providerId, providerLabel: 'Anthropic',
  deviceLinkShareId: SHARE, status, collaboratorsCount: 0, collaboratorPreview: [], updatedAt: JOINED });
export const receivedIn = (region: ShareRealm) =>
  ({ ...crossRegionParityShare('share-received', region), providerId: PROVIDER, hostDeviceId: 'owner-pc' }) as ProviderShareReceived;
export const received = receivedIn('global');
export const INSIGHTS = { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
  quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: 1, balance: null,
    windows: [{ kind: 'session', label: null, remainingPercent: 72, resetsAt: null, windowMinutes: 300 }] }] }, usage: null };

export const SAMPLE: Record<string, Record<string, unknown>> = {
  'get-fast-policy': { providerId: PROVIDER }, 'set-fast-policy': { providerId: PROVIDER, allowFast: false },
  'get-model-access': { providerId: PROVIDER }, 'set-model-access': { providerId: PROVIDER, models: ['opus'] },
  'get-member-token-limit': { providerId: PROVIDER, memberId: MEMBER }, 'set-member-token-limit': { providerId: PROVIDER, memberId: MEMBER, tokenLimit: null },
  'get-owner-token-limit': { providerId: PROVIDER }, 'set-owner-token-limit': { providerId: PROVIDER, tokenLimit: null },
  'get-visibility': { providerId: PROVIDER }, 'set-visibility': { providerId: PROVIDER, visibility: { quota: false } },
  'quota-account': { providerId: PROVIDER }, insights: { shareId: received.shareId, includeUsage: false },
  'set-run-limits': { limits: { total: 32, perDevice: 8 } }, owned: { range: '7d' }, 'own-usage': { providerId: PROVIDER, range: '7d' },
  'usage-history': { providerId: PROVIDER }, 'create-link': { providerId: PROVIDER }, 'revoke-link': { linkId: LINK },
  approve: { requestId: 'request-1' }, reject: { requestId: 'request-2' }, 'set-member': { memberId: MEMBER, status: 'pause' },
  'set-member-note': { memberId: MEMBER, note: 'friend' }, 'reshare-decide': { id: RESHARE, decision: 'reject' },
  'retry-model-catalog': { agentDeviceId: 'share:' + received.shareId }, preview: { link: INVITATION }, 'send-request': { link: INVITATION },
  'get-request': { requestId: 'request-out' }, withdraw: { requestId: 'request-out' }, 'accept-invitation': { memberId: 'member-invited' },
  leave: { memberId: received.memberId },
  'get-credential-consent': { shareId: received.shareId }, 'set-credential-consent': { shareId: received.shareId, skip: true },
  'get-custody': { providerId: PROVIDER }, 'set-custody': { providerId: PROVIDER, enabled: false },
};

export function latch() {
  const reached = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  return { reached: reached.promise, release: () => gate.resolve(), async pass() { reached.resolve(); await gate.promise; } };
}

export const codec = {
  encrypt: (value: string) => Buffer.from(value).toString('base64'),
  decrypt: (value: string) => Buffer.from(value, 'base64').toString(),
};

type DeviceLink = NonNullable<ReturnType<HostProviderShareLocalDomainSources['deviceLink']>>;

export type ShareHostForm = 'desktop-attached' | 'standalone' | 'unattended';

export async function createShareWorld(t: Pick<TestContext, 'after' | 'mock'>, options: { prefix: string; owner: string; attached?: boolean; form?: ShareHostForm }) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), options.prefix)));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(profile, 'app-data'));
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const state = {
    owner: options.owner, realm: 'global' as ShareRealm,
    held: false, routeGate: true, hold: 0, accountKind: 'personal' as 'personal' | 'org',
    runs: { total: 3, devices: 1, largestDevice: 2 } as { total: number; devices: number; largestDevice: number } | null,
    requests: [request('request-1'), request('request-2')], members: [member(MEMBER)], received: [received], cross: [] as ProviderShareReceived[],
    custody: [] as ReturnType<typeof custodyItem>[],
    async beforePost(_route: string) {}, async beforeRoster() {}, async beforeStop() {}, async beforePeerReply() {}, async beforeQuota() {}, onPush() {},
  };
  const seen = { posts: [] as string[], pushes: [] as string[], reads: 0 };
  const boundaries = new Set<() => void>();
  const notify = () => { for (const listener of [...boundaries]) listener(); };

  const databases = new Map<string, { db: Database.Database; client: ReturnType<typeof createDbClientForHandle> }>();
  let client: ReturnType<typeof createDbClientForHandle> | null = null;
  const leaveDatabase = () => { if (client) clearCurrentDbClient(client); client = null; };
  t.after(() => { leaveDatabase(); for (const { db } of databases.values()) db.close(); });

  function changeAccount(owner: string, realm: ShareRealm = 'global') {
    leaveDatabase();
    state.owner = owner;
    state.realm = realm;
    commitVolatileAppSession('cloud', owner, true);
  }
  function openDatabase() {
    const { owner } = state;
    let next = databases.get(owner);
    if (!next) {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
      databases.set(owner, next = { db, client: createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }) });
    }
    setCurrentDbClient(client = next.client, owner);
  }
  changeAccount(options.owner);
  openDatabase();

  async function shareServer(route: string, method: string): Promise<Response> {
    if (route.startsWith('/x/')) return Response.json({ shares: state.cross, credential: state.cross.length ? 'C'.repeat(43) : null, expiresAt: later(), directoryReadSupported: true });
    if (method === 'GET') {
      seen.reads++;
      if (route === '/received') return Response.json({ shares: state.received });
      if (route.startsWith('/requests/')) return Response.json({ requestId: route.split('/')[2], status: 'pending', pairingCode: '1234', expiresAt: later() });
      assert.equal(route, '');
      await state.beforeRoster();
      return Response.json({ shares: [{ shareId: SHARE, providerId: PROVIDER, providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: JOINED,
        requests: state.requests, members: state.members }] });
    }
    await state.beforePost(route);
    seen.posts.push(route);
    const [, kind, id, verb] = route.split('/');
    if (kind === 'requests' && (verb === 'approve' || verb === 'reject')) {
      state.requests = state.requests.filter(item => item.requestId !== id);
      if (verb === 'reject') return Response.json({});
      state.members = [...state.members, member('member-new')];
      return Response.json({ shareId: SHARE, memberId: 'member-new' });
    }
    if (kind === 'received' && verb === 'accept') return Response.json({ shareId: SHARE, memberId: id, status: 'active', ownerPaused: false });
    if (kind === 'members') return Response.json({ memberId: id, status: verb === 'pause' ? 'paused' : 'active' });
    if (route === '/links') return Response.json({ shareId: SHARE, invitation: 'I'.repeat(43), expiresAt: later(), linkId: LINK });
    if (kind === 'links') return Response.json({ linkId: LINK, status: 'withdrawn' });
    if (route === '/preview') return Response.json({ shareId: 'share-preview', providerId: PROVIDER, providerLabel: 'Anthropic', deviceName: 'OwnerPC',
      owner: person, state: 'unused', expiresAt: later() });
    if (route === '/requests') return Response.json({ requestId: 'request-out', status: 'pending', pairingCode: '1234', expiresAt: later() });
    if (verb === 'withdraw' || verb === 'leave') return Response.json({});
    return assert.fail('unexpected share request ' + route);
  }
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit = {}, dispatch?: () => void) => {
    dispatch?.();
    const base = [PARITY_ENDPOINT, CN_ENDPOINT].map(endpoint => endpoint + SHARES).find(prefix => String(url).startsWith(prefix));
    if (base) return shareServer(String(url).slice(base.length), init.method ?? 'GET');
    if (String(url).endsWith('/api/me/provider-shares/custody')) {
      if ((init.method ?? 'GET') === 'GET') return Response.json({ enabled: true, consoleUrlPath: '/personal/provider-shares', items: state.custody });
      await state.beforePost('/custody');
      seen.posts.push('/custody');
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as { providerId?: string; enabled?: boolean } : {};
      return Response.json({ item: custodyItem(body.providerId ?? PROVIDER, body.enabled ? 'active' : 'stopped') });
    }
    if (/\/api\/me\/provider-shares\/custody\/[^/]+\/quota$/.test(String(url))) return Response.json({});
    assert.match(String(url), /\/api\/me\/identity-card$/);
    return Response.json({ card: 'synthetic-card' });
  });

  async function occupy() {
    const form = options.form ?? (options.attached ? 'unattended' : 'desktop-attached');
    if (form === 'desktop-attached') {
      const { admission, release } = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
      return { admission: admission!, release };
    }
    const claimed = form === 'unattended' ? acquireHostServiceLease(profile) : undefined;
    assert.ok(!claimed || claimed.held);
    const service = claimed?.held ? claimed : undefined;
    const occupancy = await startHostProfileCutover(profile, undefined, '', () => state.held, () => service?.release(), service);
    assert.equal(occupancy.admission, null);
    return { admission: occupancy.runtimeAdmission, release() { try { occupancy.release(); } finally { service?.release(); } } };
  }
  const occupancy = await occupy();
  t.after(() => occupancy.release());
  const { admission } = occupancy;
  const lease = { profile: admission.profile, assertCurrent: () => admission.assertCurrent(), assertDeliveryCurrent: () => admission.assertCurrent() };
  const facts = createHostSubscriptionAccountFactsSource({
    owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold, codexHome: () => path.join(profile, 'codex-home'), signingIn: () => false,
    claude: { refreshClaudeCliLoginStatus: async () => ({ loggedIn: false }) as never, readClaudeCliPlanUsage: async () => null },
    codexRateLimits: { readRateLimits: refuse },
  });
  t.after(() => facts.close());
  const serverApi = createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' });
  const hub = createEventHub();
  const runs = { limitUsage: () => state.runs, activeControllers: () => [], async revalidateModelAccess() {} };
  const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
    userDataDir: profile, connected: () => true, onMembershipChange: () => () => {},
    onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
    effects: {
      activeControllers: () => [], abortControllers: () => state.beforeStop(), async forgetDirect(_target, check) { check(); return false; },
      async purgeControllers(_match, _strict, check) { check(); }, async pruneReshares(_match, check) { check(); },
      async reconcileLinked() { assert.fail('must use vault'); }, async withWriter() { assert.fail('must use ledger'); },
    },
    lists: {
      serverApi, endpoint: () => shareEndpoint(state.realm), authorityOwnerKey: () => state.owner, ownerLifetime: getDataOwnerLifetime, ownerScopeKey: activeOwnerScopeKey,
      ownerPushStamp: getActiveDataOwnerPushStamp, shareOwnerKey: () => 'cloud:' + state.owner, authRealm: () => state.realm, isAuthenticated: () => true,
      isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
    },
    owned: { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
    directory: { revocation: () => null, read: refuse },
  };
  const relay = { online: () => true, onChanged: () => () => {} };
  const view = { id: PROVIDER, name: PROVIDER, source: 'builtin', connected: true, agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
    models: { chat: [{ id: 'opus', name: 'Opus' }] } } as unknown as ProviderView;
  const accountFacts: typeof facts = { ...facts, async facts(...args) { await state.beforeQuota(); return facts.facts(...args); } };
  const domainSources = (deviceLink: () => DeviceLink | null): Omit<HostProviderShareLocalDomainSources, 'events'>
    & { pluginEngines: { remoteModelAccess: ReturnType<typeof createRemoteModelAccessStore> } } => ({
    relay, lifecycle, deviceLink, remoteManage: () => null, groupOwner: () => null, lastKnownDeviceNames: () => ({}), selfDeviceId: () => DEVICE,
    endpoints: () => ({ authApiBaseUrl: shareEndpoint(state.realm), deviceLinkApiBaseUrl: shareEndpoint(state.realm), modelAccessApiBaseUrl: shareEndpoint(state.realm) }),
    invitationApp: () => 'cindy', listProviders: async () => [view], catalog: () => ({ providers: [{ id: PROVIDER, models: { chat: [{ id: 'opus' }] } }] }),
    pluginEngines: { list: () => [], listForAdmission: async () => [], remoteUse: { isPluginEngineOfferedToGuests: () => false },
      remoteModelAccess: createRemoteModelAccessStore({ filePath: () => ownerScopedUserDataPath('remote-model-access.json'), scopeKey: activeOwnerScopeKey,
        withMutation: async (_id, work) => work() }) },
    remoteInvocationAllowed: () => true, pricing: { getGatewayModelPricing: async () => null }, usageService: () => null,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, async triggerRefresh() {} },
    accountKind: () => state.accountKind, serverApi, accountFacts, providerConfig: () => null, readProviderGroup: () => null, owner: () => state.owner,
    pushes: { providerChanged() {}, catalogChanged() {} },
  });
  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
  t.after(() => { configureProviderShareApprovalWindows(null); configureProviderShareGuestPrefs({ resolvePath: null }); });
  const attribution: Parameters<HostProviderShareLocalDomain['attribution']>[0] = {
    selfDeviceId: () => DEVICE, session: { providerOf: () => PROVIDER, bindingOf: () => null }, recordFailed(error) { throw error; },
  };
  const vault = (): Parameters<typeof wireHostShares>[1]['vault'] => ({
    codec: () => codec, linkedSharesFile,
    routes: {
      network: { service: () => null, encryptedActive: () => false, allowLegacy: () => true, member: () => null, realm: state.realm, serverRoot: shareEndpoint(state.realm),
        app: 'cindy', displayName: () => null, fetch: refuse, createWebSocket: () => assert.fail('unexpected socket'), identityCard: refuse },
      legacy: beforeDispatch => createProviderShareApi({ captureScope: () => ({ isCurrent: () => true }),
        request: (route, init) => serverApi(route, { method: init.method, body: init.body, baseUrl: shareEndpoint(state.realm), beforeDispatch }) }),
      extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic' },
    },
    linked: {
      createLinked: createProviderShareLinkedHost, member: () => null, official: () => null, realm: () => state.realm, supportsLinked: () => false,
      now: Date.now, schedule: () => assert.fail('unexpected timer'), retryFailed: () => assert.fail(), executors: { invalidate() {} },
      business: () => assert.fail('unexpected call'),
    },
  });

  return {
    profile, state, seen, hub, runs, relay, lifecycle, admission, lease, serverApi, domainSources, attribution, vault, changeAccount, openDatabase, notify,
    listeners: () => boundaries.size,
    files(roots: readonly string[] = [ownerScopedUserDataPath()]): Record<string, string> {
      const files = [...new Set(roots)].filter(root => fs.existsSync(root))
        .flatMap(root => fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).map(name => path.join(root, name)));
      return Object.fromEntries(files.sort().filter(file => fs.statSync(file).isFile()).map(file => [path.relative(profile, file), fs.readFileSync(file, 'utf8')]));
    },
  };
}

export type ShareWorld = Awaited<ReturnType<typeof createShareWorld>>;
