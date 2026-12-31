import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { buildProviderShareLink, createProviderShareApi, type ProviderShareReceived } from '@cindy/device-link';
import { PROVIDER_SHARE_HOST_COMMAND } from '@cindy/maker-shared/provider-share-host-contract';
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
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import { createHostNativeOwnerEvents } from '../assembly/manifest.js';
import { createProviderShareFamily } from '../assembly/provider-share.js';
import { createHostPartyUsageGrant } from '../assembly/provider-share-attribution.js';
import { wireHostShares } from '../assembly/provider-share-command.js';
import { createHostProviderShareEntry } from '../assembly/provider-share-entry.js';
import { createHostProviderShareEvents } from '../assembly/provider-share-events.js';
import { linkedSharesFile } from '../assembly/provider-share-linked-host.js';
import { createHostProviderShareLocalDomain, type HostProviderShareLocalDomainSources } from '../assembly/provider-share-local-domain.js';
import { createHostShareWriter, shareDeliveryScope } from '../assembly/provider-share-writer.js';
import { createHostSubscriptionAccountFactsSource } from '../assembly/subscription-account-facts.js';
import { createReceivedCatalogOutboundInvoker } from '../device-link/receivedCatalogTransportCore.js';
import { createEventHub } from '../events.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from './cleanup.mjs';
import { createShareConfirmations, serveShareEntry } from './provider-share-window.js';

export const PROVIDER = 'anthropic';
export const SHARE = 'share-owned';
export const MEMBER = 'member-one';
const DEVICE = 'share-entry-device';
const JOINED = '2026-12-01T00:00:00.000Z';
const BASE = `${PARITY_ENDPOINT}/api/device-link/provider-shares`;
export const LINK = 'a'.repeat(64);
const INVITATION = buildProviderShareLink('I'.repeat(43), PARITY_ENDPOINT, 'cindy');
export const RESHARE = '11111111-1111-4111-8111-111111111111';
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const later = () => new Date(Date.now() + 3_600_000).toISOString();
const refuse = async (): Promise<never> => { throw new Error('unexpected read'); };
const request = (requestId: string) => ({ ...person, requestId, pairingCode: '1234', createdAt: JOINED, expiresAt: later() });
const member = (memberId: string) => ({ ...person, memberId, status: 'active', joinedAt: JOINED });
export const received = { ...crossRegionParityShare('share-received', 'global'), providerId: PROVIDER, hostDeviceId: 'owner-pc' } as ProviderShareReceived;
const INSIGHTS = { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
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

let counter = 0;

export async function shareEntryFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-entry-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const owner = 'share-entry-' + ++counter;
  configureUserDataDir(profile);
  configureAppDataDir(path.join(profile, 'app-data'));
  commitVolatileAppSession('cloud', owner, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const ownerRoot = ownerScopedUserDataPath();
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, owner);
  t.after(() => { clearCurrentDbClient(client); db.close(); });

  const state = {
    held: false, routeGate: true, hold: 0, accountKind: 'org' as 'personal' | 'org',
    runs: { total: 3, devices: 1, largestDevice: 2 } as { total: number; devices: number; largestDevice: number } | null,
    requests: [request('request-1'), request('request-2')], members: [member(MEMBER)], received: [received],
    async beforePost(_route: string) {}, async beforeRoster() {}, async beforeStop() {}, async beforePeerReply() {}, async beforeQuota() {}, onPush() {},
  };
  const seen = { posts: [] as string[], pushes: [] as string[] };
  const boundaries = new Set<() => void>();
  const notify = () => { for (const listener of [...boundaries]) listener(); };

  async function shareServer(route: string, method: string): Promise<Response> {
    if (method === 'GET') {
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
    if (String(url).startsWith(BASE)) return shareServer(String(url).slice(BASE.length), init.method ?? 'GET');
    if (String(url).endsWith('/api/me/provider-shares/custody')) {
      const method = init.method ?? 'GET';
      if (method === 'GET') return Response.json({ enabled: true, consoleUrlPath: '/personal/provider-shares', items: [] });
      await state.beforePost('/custody');
      seen.posts.push('/custody');
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as { providerId?: string; enabled?: boolean } : {};
      return Response.json({
        item: {
          custodyId: 'custody-1',
          providerId: body.providerId ?? PROVIDER,
          providerLabel: 'Anthropic',
          deviceLinkShareId: SHARE,
          status: body.enabled ? 'active' : 'stopped',
          collaboratorsCount: 0,
          collaboratorPreview: [],
          updatedAt: JOINED,
        },
      });
    }
    if (/\/api\/me\/provider-shares\/custody\/[^/]+\/quota$/.test(String(url))) return Response.json({});
    assert.match(String(url), /\/api\/me\/identity-card$/);
    return Response.json({ card: 'synthetic-card' });
  });

  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  t.after(() => occupancy.release());
  const admission = occupancy.admission!;
  const lease = { profile: admission.profile, assertCurrent: () => admission.assertCurrent(), assertDeliveryCurrent: () => admission.assertCurrent() };
  const facts = createHostSubscriptionAccountFactsSource({
    owner: () => owner, held: () => state.held, holdGeneration: () => state.hold, codexHome: () => path.join(profile, 'codex-home'), signingIn: () => false,
    claude: { refreshClaudeCliLoginStatus: async () => ({ loggedIn: false }) as never, readClaudeCliPlanUsage: async () => null },
    codexRateLimits: { readRateLimits: refuse },
  });
  t.after(() => facts.close());
  const serverApi = createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' });
  const hub = createEventHub();
  const events = createHostProviderShareEvents({
    publish(event) { seen.pushes.push(event.channel); state.onPush(); hub.publish(event); }, ownerStamp: getActiveDataOwnerPushStamp, selfDeviceId: () => DEVICE,
  });
  const runs = { limitUsage: () => state.runs, activeControllers: () => [], async revalidateModelAccess() {} };
  const link = {
    invokeRemote: refuse, state: () => ({ enabled: true }) as never, getKnownDeviceName: () => null,
    createReceivedCatalogInvoke: (options, kind) => createReceivedCatalogOutboundInvoker({
      current: () => true, canRegister: () => true, ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime,
      authRealm: () => 'global', readRegionScope: () => 'global', profileHoldGeneration: () => state.hold,
      receivedShareHost: shareId => shareId === received.shareId ? received.hostDeviceId : null,
      isLinkReady: () => true, isOutboundExplicitlyClosed: () => false,
      connectionIdentity: () => ({ connection: state, connectionEpoch: 1, peerLinkGeneration: 1, closeEpoch: 0 }), readCloseEpoch: () => 0,
      captureShareRevocation: () => ({ stamp: 'current', assertCurrent() {} }),
      async invokeGuardedDeviceRead() { await state.beforePeerReply(); return { ok: true, result: INSIGHTS }; },
      onAccessChanged: () => () => {}, onSharePeerClosed: () => () => {}, registerStop: () => () => {},
    }, options, kind),
    providerShareRuns: runs, async abortProviderShareReshare() {},
  } as NonNullable<ReturnType<HostProviderShareLocalDomainSources['deviceLink']>>;
  const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
    userDataDir: profile, connected: () => true, onMembershipChange: () => () => {},
    onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
    effects: {
      activeControllers: () => [], abortControllers: () => state.beforeStop(), async forgetDirect(_target, check) { check(); return false; },
      async purgeControllers(_match, _strict, check) { check(); }, async pruneReshares(_match, check) { check(); },
      async reconcileLinked() { assert.fail('must use vault'); }, async withWriter() { assert.fail('must use ledger'); },
    },
    lists: {
      serverApi, endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime, ownerScopeKey: activeOwnerScopeKey,
      ownerPushStamp: getActiveDataOwnerPushStamp, shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global', isAuthenticated: () => true,
      isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
    },
    owned: { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
    directory: { revocation: () => null, read: refuse },
  };
  const relay = { online: () => true, onChanged: () => () => {} };
  const view = { id: PROVIDER, name: PROVIDER, source: 'builtin', connected: true, agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
    models: { chat: [{ id: 'opus', name: 'Opus' }] } } as unknown as ProviderView;
  const accountFacts: typeof facts = { ...facts, async facts(...args) { await state.beforeQuota(); return facts.facts(...args); } };
  const domain = createHostProviderShareLocalDomain({
    events, relay, lifecycle, deviceLink: () => link, remoteManage: () => null, groupOwner: () => null, lastKnownDeviceNames: () => ({}), selfDeviceId: () => DEVICE,
    endpoints: () => ({ authApiBaseUrl: PARITY_ENDPOINT, deviceLinkApiBaseUrl: PARITY_ENDPOINT, modelAccessApiBaseUrl: PARITY_ENDPOINT }),
    invitationApp: () => 'cindy', listProviders: async () => [view], catalog: () => ({ providers: [{ id: PROVIDER, models: { chat: [{ id: 'opus' }] } }] }),
    pluginEngines: { list: () => [], listForAdmission: async () => [], remoteUse: { isPluginEngineOfferedToGuests: () => false },
      remoteModelAccess: createRemoteModelAccessStore({ filePath: () => ownerScopedUserDataPath('remote-model-access.json'), scopeKey: activeOwnerScopeKey,
        withMutation: async (_id, work) => work() }) },
    remoteInvocationAllowed: () => true, pricing: { getGatewayModelPricing: async () => null }, usageService: () => null,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, async triggerRefresh() {} },
    accountKind: () => state.accountKind, serverApi, accountFacts, providerConfig: () => null, readProviderGroup: () => null, owner: () => owner,
    pushes: { providerChanged() {}, catalogChanged() {} },
  });
  t.after(() => domain.close());
  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
  t.after(() => { configureProviderShareApprovalWindows(null); configureProviderShareGuestPrefs({ resolvePath: null }); });

  const service = wireHostShares({
    lifecycle, relay, authority: { lease: () => lease, leaseProfile: () => profile }, ...domain.share,
  }, {
    admission: () => admission, deliveryScope: shareDeliveryScope, partyGrant: createHostPartyUsageGrant, writer: createHostShareWriter, ...domain.inputs,
    attribution: domain.attribution({ selfDeviceId: () => DEVICE, session: { providerOf: () => PROVIDER, bindingOf: () => null }, recordFailed(error) { throw error; } }),
    vault: {
      codec: () => codec, linkedSharesFile,
      routes: {
        network: { service: () => null, encryptedActive: () => false, allowLegacy: () => true, member: () => null, realm: 'global', serverRoot: PARITY_ENDPOINT,
          app: 'cindy', displayName: () => null, fetch: refuse, createWebSocket: () => assert.fail('unexpected socket'), identityCard: refuse },
        legacy: beforeDispatch => createProviderShareApi({ captureScope: () => ({ isCurrent: () => true }),
          request: (route, init) => serverApi(route, { method: init.method, body: init.body, baseUrl: PARITY_ENDPOINT, beforeDispatch }) }),
        extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic' },
      },
      linked: {
        createLinked: createProviderShareLinkedHost, member: () => null, official: () => null, realm: () => 'global', supportsLinked: () => false,
        now: Date.now, schedule: () => assert.fail('unexpected timer'), retryFailed: () => assert.fail(), executors: { invalidate() {} },
        business: () => assert.fail('unexpected call'),
      },
    },
  });
  t.after(() => service.close());
  const confirmations = createShareConfirmations();
  t.after(() => confirmations.close());
  const entry = createHostProviderShareEntry({
    service: () => service, lifecycle, events, reads: domain.reads, sessionControl: { profile, current: () => lease }, captureDocument: confirmations.captureDocument,
  });
  t.after(() => entry.close());
  assert.equal(await service.start(), true);
  const arrivals = new Map<string, () => void>();
  const family = createProviderShareFamily(() => entry);
  const bindings = family.bind();
  const openWindow = await serveShareEntry(t, {
    confirmations, held: () => state.held && state.routeGate, events: hub, requiresNativeOwnerEvent: createHostNativeOwnerEvents([family]),
    entry: { entries: entry.entries, bindings: { ...bindings, [PROVIDER_SHARE_HOST_COMMAND](args, caller) {
      const reply = bindings[PROVIDER_SHARE_HOST_COMMAND](args, caller);
      arrivals.get((args[0] as { action: string }).action)?.();
      return reply;
    } } },
  });

  return {
    profile, owner, state, seen, hub, events, domain, service, entry, notify, openWindow,
    writeScoped(name: string, value: unknown) {
      const file = ownerScopedUserDataPath(name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    },
    files(): Record<string, string> {
      const roots = [ownerRoot, ownerScopedUserDataPath()].filter(root => fs.existsSync(root));
      const files = roots.flatMap(root => fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).map(name => path.join(root, name)));
      return Object.fromEntries(files.sort().filter(file => fs.statSync(file).isFile()).map(file => [path.relative(profile, file), fs.readFileSync(file, 'utf8')]));
    },
    arrival: (action: string) => new Promise<void>(resolve => { arrivals.set(action, resolve); }),
    pushed: (channel: string) => seen.pushes.filter(push => push === channel).length,
    hold() { state.held = true; state.hold++; notify(); },
    async release() { state.held = false; notify(); assert.equal(await service.current()!.settled(), true); },
  };
}

const codec = {
  encrypt: (value: string) => Buffer.from(value).toString('base64'),
  decrypt: (value: string) => Buffer.from(value, 'base64').toString(),
};

export type ShareEntryFixture = Awaited<ReturnType<typeof shareEntryFixture>>;
