import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { buildProviderShareLink, createProviderShareApi, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { buildUserProvider, type ProviderView } from '@cindy/model-providers';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { configureProviderShareGuestPrefs } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.ts';
import { PROVIDER_SHARE_COMMAND_ACTIONS } from '../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.ts';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { setCustomProviders } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { createXaiSubscriptionUsageReader } from '../../../desktop/src/main/usage/xaiSubscriptionUsageRefresh.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { providerOAuthStorageKey, providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.ts';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../desktop/src/shared/providerShareInsights.ts';
import type { XaiSubscriptionUsageSnapshot } from '../../../desktop/src/shared/xaiSubscriptionUsage.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createHostUsageService } from '../agent/usage-service.ts';
import { SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.ts';
import { providerShareLocalRoute } from '../agent/wave4/providerShareCommandRoutesCore.ts';
import type { HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.ts';
import { ShareVaultAliasPendingError } from '../agent/wave4/providerShareVaultReceiptCore.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { createReceivedCatalogOutboundInvoker } from '../device-link/receivedCatalogTransportCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostPartyUsageGrant } from './provider-share-attribution.ts';
import { wireHostShares } from './provider-share-command.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.ts';
import { linkedSharesFile } from './provider-share-linked-host.ts';
import { createHostProviderShareLocalDomain, type HostProviderShareLocalDomainSources } from './provider-share-local-domain.ts';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.ts';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.ts';

const DEVICE = 'local-ports-device';
const SHARE = 'share-owned';
const MEMBER = 'member-one';
const CLAUDE = 'anthropic';
const CODEX = 'openai';
const XAI_EXTRA = 'xai-second';
const JOINED = '2026-12-01T00:00:00.000Z';
const HOUR = 3_600_000;
const UNAVAILABLE_CACHE_MS = 3_000;
const READY_CACHE_MS = 30_000;
const BASE = `${PARITY_ENDPOINT}/api/device-link/provider-shares`;
const LINK = 'a'.repeat(64);
const INVITATION = buildProviderShareLink('I'.repeat(43), PARITY_ENDPOINT, 'cindy');
const INSIGHTS = {
  version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
  quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: 1, balance: null,
    windows: [{ kind: 'session', label: null, remainingPercent: 72, resetsAt: null, windowMinutes: 300 }] }] }, usage: null,
};
const PEER_REGION = 'https://link.cn.fixture.invalid';
const RESHARE = { id: '11111111-1111-4111-8111-111111111111', key: 'relay-key-0000000001' };
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const later = () => new Date(Date.now() + HOUR).toISOString();
const inAnHour = () => Math.floor((Date.now() + HOUR) / 1000);
const settled = () => new Promise<void>(resolve => { setImmediate(resolve); });
const refuse = async (): Promise<never> => { throw new Error('unexpected read'); };
const readJson = (file: string) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> : null;
const scoped = {
  access: () => ownerScopedUserDataPath('remote-model-access.json'),
  notes: () => ownerScopedUserDataPath('provider-share-member-notes.json'),
  windows: () => ownerScopedUserDataPath('provider-share-approval-windows.json'),
  reshares: () => ownerScopedUserDataPath('provider-share-reshare.json'),
  prefs: () => ownerScopedUserDataPath('provider-share-guest-prefs.json'),
  fastPolicy: () => ownerScopedUserDataPath('provider-fast-policy.json'),
  runLimits: () => ownerScopedUserDataPath('remote-agent-limits.json'),
};

function writeScoped(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function latch() {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return { reached: reached.promise, release: () => gate.resolve(), async pass() { reached.resolve(); await gate.promise; } };
}

function view(id: string, native: string): ProviderView {
  return { id, name: id, source: 'builtin', connected: true, agents: ['claude-code'], auth: { method: 'oauth', native },
    models: { chat: [{ id: 'opus', name: 'Opus' }] } } as unknown as ProviderView;
}

const request = (requestId: string) => ({ ...person, requestId, pairingCode: '1234', createdAt: JOINED, expiresAt: later() });
const member = (memberId: string) => ({ ...person, memberId, status: 'active', joinedAt: JOINED });
const received = { ...crossRegionParityShare('share-received', 'global'), providerId: CLAUDE, hostDeviceId: 'owner-pc' } as ProviderShareReceived;

type ClaudeStatus = Awaited<ReturnType<HostSubscriptionAccountFactsDeps['claude']['refreshClaudeCliLoginStatus']>>;
let counter = 0;

const remaining = (percent: number) => ({ ...INSIGHTS, quota: { ...INSIGHTS.quota, accounts: [{ ...INSIGHTS.quota.accounts[0]!,
  windows: [{ ...INSIGHTS.quota.accounts[0]!.windows[0]!, remainingPercent: percent }] }] } });
const crossShare = (patch: Partial<ProviderShareReceived> = {}) => ({ ...crossRegionParityShare('share-cross', 'cn'), providerId: CLAUDE, ...patch }) as ProviderShareReceived;

class PeerClient implements HostCrossRegionLinkClient {
  status = 'idle';
  readonly opened = new Set<string>();
  readonly statuses = new Set<(status: string) => void>();
  constructor(private readonly answer: (peer: string) => Promise<InvokeResultPayload>) {}
  start() { this.status = 'online'; }
  stop() { this.drop('stopped'); }
  drop(status: string) { this.status = status; for (const listener of [...this.statuses]) listener(status); }
  getStatus() { return this.status; }
  getConnectionEpoch() { return 1; }
  getPeerLinkGeneration() { return 1; }
  isOutboundExplicitlyClosed() { return false; }
  onStatusChange(listener: (status: string) => void) { this.statuses.add(listener); return () => { this.statuses.delete(listener); }; }
  onFrame() { return () => {}; }
  onPeerStreamAccepted() { return () => {}; }
  isLinkReady(peer: string) { return this.status === 'online' && this.opened.has(peer); }
  needsLinkRecovery() { return false; }
  hasOfflineDirectPath() { return false; }
  async waitUntilOnline() {}
  async openLink(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }) { options?.preSend?.(); this.opened.add(peer); return {}; }
  async invoke(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void }) {
    options?.preSend?.();
    options?.beforeDispatch?.();
    options?.onRequestWritten?.();
    return this.answer(peer);
  }
}

async function fixture(t: TestContext, crossRegion = false) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-local-ports-')));
  const owner = 'local-ports-' + ++counter;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);
  const db = new Database(':memory:');
  db.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, owner);

  const state = {
    held: false, hold: 0, quotaHeld: false, quotaHold: 0, policy: 0, accountKind: 'org' as 'personal' | 'org',
    runs: { total: 3, devices: 1, largestDevice: 2 } as { total: number; devices: number; largestDevice: number } | null,
    requests: [request('request-1')], members: [member(MEMBER)], claude: { loggedIn: false } as ClaudeStatus,
    used: new Map<string, number>(), configured: true,
    received: [received], cross: [crossShare()], managed: [] as string[], group: {} as object | null,
    async beforeCrossReply() {}, async beforeSave() {}, async beforePost(_route: string) {}, async beforeUsage(_id: string) {}, async beforePeerReply() {},
    async renewal(_token: string | null): Promise<Response> { throw new Error('unexpected sign-in request'); },
  };
  const seen = { cross: [] as string[], groups: [] as object[], posts: [] as string[], pushes: [] as string[], published: [] as string[], aborted: [] as string[], peerReads: [] as unknown[][], claude: 0, codex: [] as string[], xai: [] as string[] };
  const boundaries = new Set<() => void>();
  const relays = new Set<() => void>();
  const clients: PeerClient[] = [];
  const notify = () => { for (const listener of [...boundaries]) listener(); };

  async function shareServer(route: string, method: string): Promise<Response> {
    if (method === 'GET') {
      if (route === '/received') return Response.json({ shares: state.received });
      if (route.startsWith('/requests/')) return Response.json({ requestId: route.split('/')[2], status: 'pending', pairingCode: '1234', expiresAt: later() });
      assert.equal(route, '');
      return Response.json({ shares: [{ shareId: SHARE, providerId: CLAUDE, providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: JOINED,
        requests: state.requests, members: state.members }] });
    }
    await state.beforePost(route);
    seen.posts.push(route);
    const [, kind, id, verb] = route.split('/');
    if (kind === 'requests' && (verb === 'approve' || verb === 'reject')) {
      if (!state.requests.some(item => item.requestId === id)) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      state.requests = state.requests.filter(item => item.requestId !== id);
      if (verb === 'reject') return Response.json({});
      state.members = [...state.members, member('member-new')];
      return Response.json({ shareId: SHARE, memberId: 'member-new' });
    }
    if (kind === 'received' && verb === 'accept') return Response.json({ shareId: SHARE, memberId: id, status: 'active', ownerPaused: false });
    if (kind === 'members') return Response.json({ memberId: id, status: verb === 'pause' ? 'paused' : 'active' });
    if (route === '/links') return Response.json({ shareId: SHARE, invitation: 'I'.repeat(43), expiresAt: later(), linkId: LINK });
    if (kind === 'links') return Response.json({ linkId: LINK, status: 'withdrawn' });
    if (route === '/preview') return Response.json({ shareId: 'share-preview', providerId: CLAUDE, providerLabel: 'Anthropic', deviceName: 'OwnerPC',
      owner: person, state: 'unused', expiresAt: later() });
    if (route === '/requests') return Response.json({ requestId: 'request-out', status: 'pending', pairingCode: '1234', expiresAt: later() });
    if (verb === 'withdraw' || verb === 'leave') return Response.json({});
    return assert.fail('unexpected share request ' + route);
  }
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit = {}, dispatch?: () => void) => {
    if (String(url).startsWith(BASE)) {
      dispatch?.();
      return shareServer(String(url).slice(BASE.length), init.method ?? 'GET');
    }
    if (String(url).startsWith(PEER_REGION)) {
      dispatch?.();
      assert.match(String(url), /\/provider-shares\/x\/(session|directory)$/);
      return Response.json({ shares: state.cross, credential: state.cross.length ? 'C'.repeat(43) : null, expiresAt: later(), directoryReadSupported: true });
    }
    if (String(url).endsWith('/api/me/provider-shares/custody')) {
      dispatch?.();
      const method = init.method ?? 'GET';
      if (method === 'GET') return Response.json({ enabled: true, consoleUrlPath: '/personal/provider-shares', items: [] });
      await state.beforePost('/custody');
      seen.posts.push('/custody');
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as { providerId?: string; enabled?: boolean } : {};
      return Response.json({
        item: {
          custodyId: 'custody-1',
          providerId: body.providerId ?? CLAUDE,
          providerLabel: 'Anthropic',
          deviceLinkShareId: SHARE,
          status: body.enabled ? 'active' : 'stopped',
          collaboratorsCount: 0,
          collaboratorPreview: [],
          updatedAt: JOINED,
        },
      });
    }
    if (/\/api\/me\/provider-shares\/custody\/[^/]+\/quota$/.test(String(url))) {
      dispatch?.();
      return Response.json({});
    }
    if (String(url).endsWith('/api/me/identity-card')) {
      dispatch?.();
      return Response.json({ card: 'synthetic-card' });
    }
    return state.renewal(new URLSearchParams(String(init.body)).get('refresh_token'));
  });

  const codec = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt(value: string) {
    if (value === 'unreadable') throw new Error('unreadable');
    return Buffer.from(value, 'base64').toString();
  } };
  const [credentials, desktop] = await Promise.all([createCredentialStore({ userDataDir: profile, codec }), createCredentialStore({ userDataDir: profile, codec })]);
  const openConfig = () => createHostProviderConfig({ profileDir: profile, ownerId: owner, openExternal: refuse, credentials,
    isProfileHeld: () => state.held, profileHoldGeneration: () => state.hold });
  const configs = [openConfig()];
  setCustomProviders([{ ...buildUserProvider({ id: XAI_EXTRA, name: 'Second xAI', auth: { method: 'apiKey' }, runtimes: {} }), auth: { method: 'oauth', native: 'xai' } }]);
  const grok = () => configs.at(-1)!.grok;
  const xaiKey = (id: string) => `owner_${dataOwnerStorageKey(owner)}_${id === 'xai' ? providerSecretStorageKey('xai') : providerOAuthStorageKey(id)}`;
  const codexHome = path.join(profile, 'codex-home');

  const facts = createHostSubscriptionAccountFactsSource({
    owner: () => owner, held: () => state.held, holdGeneration: () => state.hold, codexHome: () => codexHome, signingIn: () => false,
    claude: { async refreshClaudeCliLoginStatus() { seen.claude++; return state.claude; }, async readClaudeCliPlanUsage() { return null; } },
    codexRateLimits: { readRateLimits: refuse },
  });

  const xaiReaders = new Map<string, () => Promise<XaiSubscriptionUsageSnapshot | null>>();
  function xaiReader(id: string) {
    let cached: XaiSubscriptionUsageSnapshot | null = null;
    let cachedToken = grok().peekGrokAccessToken(id);
    const record = async (value: XaiSubscriptionUsageSnapshot | null) => {
      if (state.held) return;
      cached = value;
      cachedToken = grok().peekGrokAccessToken(id);
    };
    const reader = createXaiSubscriptionUsageReader({
      loginGeneration: () => 0,
      async readCredentials() {
        if (state.held || !grok().hasGrokOAuthLogin(id)) return null;
        const accessToken = await grok().getGrokAccessToken(id).catch(() => null);
        return accessToken ? { accessToken, loginGeneration: 0, renewalPending: false } : null;
      },
      async fetchSnapshot({ accessToken }) {
        seen.xai.push(accessToken);
        const used = state.used.get(accessToken)!;
        return { creditUsagePercent: used, resetsAt: inAnHour(), updatedAt: Date.now(), accountFingerprint: null };
      },
      recordSnapshot: record, clearSnapshot: () => record(null), readCachedSnapshot: async () => cached, now: Date.now,
      isUnauthorizedError: () => false, isRateLimitedError: () => false, onRefreshError(error) { throw error; },
    });
    return async () => {
      if (state.held) return cached;
      const token = grok().peekGrokAccessToken(id);
      if (token !== cachedToken) {
        cached = null;
        cachedToken = token;
        await reader.syncForCredentialChange();
      }
      return reader.read();
    };
  }
  const usageService = createHostUsageService({
    current: () => true, assertCurrent() {}, refuseWhileHeld() {}, isProfileHeld: () => state.held, emitScoped() {},
    usage: {
      async readClaudeSubscriptionUsageSnapshot() {
        const used = state.used.get(state.claude.email!)!;
        await state.beforeUsage(CLAUDE);
        return { source: 'oauth-endpoint', updatedAt: Date.now(), fiveHour: { utilization: used, resetsAt: inAnHour(), severity: 'normal' } } as never;
      },
      codexRateLimits: {
        async readRateLimits() {
          const { email } = (readJson(path.join(codexHome, 'auth.json')) as { account: { email: string } }).account;
          seen.codex.push(email);
          await state.beforeUsage(CODEX);
          return { rateLimits: { limitId: 'codex', limitName: 'Codex', planType: 'plus', secondary: null,
            primary: { usedPercent: state.used.get(email)!, windowDurationMins: 300, resetsAt: inAnHour() } } } as never;
        },
        consumeResetCredit: refuse, readAccountIdentity: async () => ({ email: null, accountId: null }) as never,
      },
      async readXaiSubscriptionUsageSnapshot(id) {
        const key = id ?? 'xai';
        if (!xaiReaders.has(key)) xaiReaders.set(key, xaiReader(key));
        const usage = await xaiReaders.get(key)!();
        await state.beforeUsage(key);
        return usage;
      },
    },
  });

  const serverApi = createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' });
  const runs = { limitUsage: () => state.runs, activeControllers: () => [], async revalidateModelAccess() {} };
  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const lease = occupancy.admission!;
  const deliveryLease = { profile: lease.profile, assertCurrent: () => lease.assertCurrent(), assertDeliveryCurrent: () => lease.assertCurrent() };
  const events = createHostProviderShareEvents({ publish(event) { seen.published.push(event.channel); }, ownerStamp: getActiveDataOwnerPushStamp, selfDeviceId: () => DEVICE });

  const lifecycle: HostProviderShareLocalDomainSources['lifecycle'] = {
    userDataDir: profile, connected: () => true, onMembershipChange: () => () => {},
    onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
    effects: {
      activeControllers: () => [], async abortControllers() {}, async forgetDirect(_target, check) { check(); return false; },
      async purgeControllers(_match, _strict, check) { check(); }, async pruneReshares(_match, check) { check(); },
      async reconcileLinked() { assert.fail('must use vault'); }, async withWriter() { assert.fail('must use ledger'); },
    },
    lists: {
      serverApi, endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime, ownerScopeKey: activeOwnerScopeKey,
      ownerPushStamp: getActiveDataOwnerPushStamp, shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global', isAuthenticated: () => true,
      isBoundaryPending: () => false, isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => state.policy,
    },
    owned: { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
    directory: { revocation: () => null, read: refuse },
  };
  const relay = { online: () => true, onChanged(listener: () => void) { relays.add(listener); return () => { relays.delete(listener); }; } };
  const link: ReturnType<HostProviderShareLocalDomainSources['deviceLink']> = {
    async invokeRemote(_deviceId, _channel, _args, options) {
      options?.preSend?.();
      const shares = [{ shareId: 'share-managed', providerId: CLAUDE, providerLabel: 'Anthropic', requests: state.managed.map(id => ({ ...request(id), linkId: LINK })) }];
      return { ok: true, result: { result: { ready: true, shares }, respondedAt: Date.now() } };
    },
    state: () => ({ enabled: true }) as never,
    getKnownDeviceName: () => null,
    createReceivedCatalogInvoke: (options, kind) => createReceivedCatalogOutboundInvoker({
      current: () => true, canRegister: () => true, ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime,
      authRealm: () => 'global', readRegionScope: () => 'global', profileHoldGeneration: () => state.hold,
      receivedShareHost: shareId => shareId === received.shareId ? received.hostDeviceId : null,
      isLinkReady: () => true, isOutboundExplicitlyClosed: () => false,
      connectionIdentity: () => ({ connection: state, connectionEpoch: 1, peerLinkGeneration: 1, closeEpoch: 0 }), readCloseEpoch: () => 0,
      captureShareRevocation: () => ({ stamp: 'current', assertCurrent() {} }),
      async invokeGuardedDeviceRead(read) {
        seen.peerReads.push([read.channel, ...read.args]);
        await state.beforePeerReply();
        return { ok: true, result: INSIGHTS };
      },
      onAccessChanged: () => () => {}, onSharePeerClosed: () => () => {}, registerStop: () => () => {},
    }, options, kind),
    providerShareRuns: runs,
    async abortProviderShareReshare(_match, key) { seen.aborted.push(key); },
  };
  const sources: HostProviderShareLocalDomainSources = {
    events, relay, deviceLink: () => link,
    lifecycle: { ...lifecycle, lists: { ...lifecycle.lists, isProfileHeld: () => state.held || state.quotaHeld },
      owned: { ...lifecycle.owned, profileHoldGeneration: () => state.hold + state.quotaHold } },
    remoteManage: () => ({ captureConnection: () => () => {} }),
    groupOwner: () => state.group && { identity: state.group, notifyFastPolicyChanged: (identity => async () => { seen.groups.push(identity); })(state.group) },
    ...(crossRegion ? { crossRegion: input => createHostProviderShareGuestCrossRegionLive({
      ...input, authRealm: () => 'global', userId: () => 'user-1', device: () => ({ id: DEVICE, name: 'Desk', platform: 'darwin' }), changed() {}, appVersion: () => '1.0.0',
      endpoints: region => region === 'cn' ? { authApiBaseUrl: 'https://auth.cn.fixture.invalid', deviceLinkApiBaseUrl: PEER_REGION }
        : { authApiBaseUrl: PARITY_ENDPOINT, deviceLinkApiBaseUrl: PARITY_ENDPOINT },
      createClient() {
        const client = new PeerClient(async peer => {
          seen.cross.push(peer);
          await state.beforeCrossReply();
          return { ok: true, result: remaining(41) };
        });
        clients.push(client);
        return client;
      },
    }) } : {}), lastKnownDeviceNames: () => ({}), selfDeviceId: () => DEVICE,
    endpoints: () => ({ authApiBaseUrl: PARITY_ENDPOINT, deviceLinkApiBaseUrl: PARITY_ENDPOINT, modelAccessApiBaseUrl: PARITY_ENDPOINT }),
    invitationApp: () => 'cindy',
    listProviders: async () => [view(CLAUDE, 'claude'), view(CODEX, 'codex'), view('xai', 'xai'), view(XAI_EXTRA, 'xai')],
    catalog: () => ({ providers: [{ id: CLAUDE, models: { chat: [{ id: 'opus' }] } }] }),
    pluginEngines: { list: () => [], listForAdmission: async () => [], remoteUse: { isPluginEngineOfferedToGuests: () => false },
      remoteModelAccess: createRemoteModelAccessStore({ filePath: scoped.access, scopeKey: activeOwnerScopeKey,
        async withMutation(_id, work) { await state.beforeSave(); return work(); } }) },
    remoteInvocationAllowed: () => true, pricing: { getGatewayModelPricing: async () => null }, usageService: () => usageService,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, async triggerRefresh() {} },
    accountKind: () => state.accountKind, serverApi, accountFacts: facts, providerConfig: () => state.configured ? configs.at(-1)! : null,
    readProviderGroup: () => null,
    owner: () => owner,
    pushes: { providerChanged() { seen.pushes.push('provider'); }, catalogChanged(id) { seen.pushes.push('catalog:' + id); } },
  };
  const domain = createHostProviderShareLocalDomain(sources);
  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });

  function wire() {
    return wireHostShares({
      lifecycle, relay,
      authority: { lease: () => deliveryLease, leaseProfile: () => profile },
      ...domain.share,
    }, {
      admission: () => lease, deliveryScope: shareDeliveryScope, partyGrant: createHostPartyUsageGrant, writer: createHostShareWriter,
      ...domain.inputs,
      attribution: domain.attribution({ selfDeviceId: () => DEVICE, session: { providerOf: () => CLAUDE, bindingOf: () => null }, recordFailed(error) { throw error; } }),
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
  }
  const service = wire();
  t.after(async () => {
    domain.close();
    await service.close();
    facts.close();
    for (const config of configs) await config.close();
    setCustomProviders([]);
    configureProviderShareApprovalWindows(null);
    configureProviderShareGuestPrefs({ resolvePath: null });
    clearCurrentDbClient(client);
    db.close();
    commitVolatileAppSession('signed-out', null, true);
    occupancy.release();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  assert.equal(await service.start(), true);
  await domain.crossRegion()?.live.refresh('cn');
  async function send(action: string, args: Record<string, unknown> = {}) {
    const controller = new AbortController();
    const registration = { connection: Symbol(action), document: 'main', owner: getActiveDataOwnerPushStamp(), signal: controller.signal };
    const port = service.current()!.command.local(registration, action as never);
    assert.ok(port, 'no port for ' + action);
    const prepared = await port.prepare({ action, ...args }, { registration, signal: controller.signal, assertCurrent() {} });
    const result = 'commit' in prepared ? await prepared.commit(() => {}) : prepared.result;
    port.assertCurrent();
    return result;
  }
  const outcome = (action: string, args?: Record<string, unknown>) => send(action, args).then(
    result => ({ ok: true as const, result }), (error: { code?: string }) => ({ ok: false as const, code: error.code }));
  return {
    profile, owner, state, seen, facts, domain, sources, service, events, clients, notify, grok, xaiKey, codexHome, desktop, send, outcome,
    async quota(id: string) {
      const { state: found, windows } = await send('quota-account', { providerId: id }) as { state: string; windows: Array<{ remainingPercent: number }> };
      return [found, ...windows.map(row => row.remainingPercent)];
    },
    listeners: () => [boundaries.size, relays.size],
    async insights(shareId: string) {
      const reply = await outcome('insights', { shareId, includeUsage: false });
      return reply.ok ? (reply.result as typeof INSIGHTS).quota.accounts[0]!.windows[0]!.remainingPercent : 'refused';
    },
    hold() { state.held = true; state.hold++; notify(); },
    async release() { state.held = false; notify(); assert.equal(await service.current()!.settled(), true); },
    restartConfig() { configs.push(openConfig()); },
    codexLogin(email: string, used: number) {
      state.used.set(email, used);
      bindNativeProviderAuth('openai');
      writeScoped(path.join(codexHome, 'auth.json'), { account: { email }, tokens: { access_token: 'at-' + email, account_id: 'workspace-' + email } });
    },
    claudeLogin(email: string, used: number) {
      state.used.set(email, used);
      bindNativeProviderAuth('anthropic');
      state.claude = { loggedIn: true, email } as ClaudeStatus;
    },
    desktopXai(id: string, account: string, token: string, used: number, expiresIn = 24 * HOUR) {
      state.used.set('at-' + token, used);
      desktop.write(xaiKey(id), JSON.stringify({ identity: account + '@example.invalid', access_token: 'at-' + token, refresh_token: 'rt-' + token,
        obtained_at: Date.now(), expires_at: Date.now() + expiresIn }));
      if (id === 'xai') bindNativeProviderAuth('xai');
    },
    desktopXaiOut(id: string) {
      desktop.remove(xaiKey(id));
      if (id === 'xai') unbindNativeProviderAuth('xai', { revoked: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const isReady = (reply: Awaited<ReturnType<Fixture['outcome']>>) => reply.ok && (reply.result as { state: string }).state === 'ready';
const clock = (t: TestContext) => t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
async function pass(t: TestContext, ms = UNAVAILABLE_CACHE_MS) {
  await settled();
  await settled();
  t.mock.timers.tick(ms);
}
async function xaiQuota(t: TestContext, f: Fixture, id: string) {
  const first = await f.quota(id);
  await pass(t);
  const next = await f.quota(id);
  assert.ok(first[0] === 'unavailable' || first[1] === next[1], 'an outdated quota was shown first');
  return next;
}

const SAMPLE: Record<string, Record<string, unknown>> = {
  'get-fast-policy': { providerId: CLAUDE }, 'set-fast-policy': { providerId: CLAUDE, allowFast: false },
  'get-model-access': { providerId: CLAUDE }, 'set-model-access': { providerId: CLAUDE, models: ['opus'] },
  'get-member-token-limit': { providerId: CLAUDE, memberId: MEMBER }, 'set-member-token-limit': { providerId: CLAUDE, memberId: MEMBER, tokenLimit: null },
  'get-owner-token-limit': { providerId: CLAUDE }, 'set-owner-token-limit': { providerId: CLAUDE, tokenLimit: null },
  'quota-account': { providerId: CLAUDE }, insights: { shareId: received.shareId, includeUsage: false },
  'set-run-limits': { limits: { total: 32, perDevice: 8 } }, owned: { range: '7d' }, 'own-usage': { providerId: CLAUDE, range: '7d' },
  'usage-history': { providerId: CLAUDE }, 'create-link': { providerId: CLAUDE }, 'revoke-link': { linkId: LINK },
  approve: { requestId: 'request-1' }, reject: { requestId: 'request-2' }, 'set-member': { memberId: MEMBER, status: 'pause' },
  'set-member-note': { memberId: MEMBER, note: 'friend' }, 'reshare-decide': { id: 'reshare-unknown', decision: 'approve' },
  'retry-model-catalog': { agentDeviceId: 'share:' + received.shareId }, preview: { link: INVITATION }, 'send-request': { link: INVITATION },
  'get-request': { requestId: 'request-out' }, withdraw: { requestId: 'request-out' }, 'accept-invitation': { memberId: 'member-invited' },
  leave: { memberId: received.memberId },
  'set-credential-consent': { shareId: received.shareId, skip: true },
  'get-custody': { providerId: CLAUDE }, 'set-custody': { providerId: CLAUDE, enabled: false },
};

test('every share action that needs this computer is answered by one of the eight ports', async t => {
  const f = await fixture(t);
  f.state.requests.push(request('request-2'));
  const refused: string[] = [];
  const routes = new Set<string>();
  for (const action of PROVIDER_SHARE_COMMAND_ACTIONS) {
    const route = providerShareLocalRoute(action);
    if (!route) continue;
    routes.add(route);
    const reply = await f.outcome(action, SAMPLE[action]);
    if (!reply.ok) refused.push(`${action} ${reply.code}`);
  }
  assert.deepEqual([...routes].sort(), ['custody', 'guest-read', 'guest-request', 'owner-view', 'owner-write', 'policy', 'quota', 'reshare']);
  assert.deepEqual(refused, ['reshare-decide NOT_FOUND']);
});

test('insights of a received share go through the guarded device read and are dropped once the desktop takes over', async t => {
  const f = await fixture(t);
  const args = { shareId: received.shareId, includeUsage: false };
  const result = await f.send('insights', args) as { quota: { accounts: Array<{ windows: Array<{ remainingPercent: number }> }> } };
  assert.equal(result.quota.accounts[0]!.windows[0]!.remainingPercent, 72);
  assert.deepEqual(f.seen.peerReads, [[PROVIDER_SHARE_INSIGHTS_CHANNEL, { version: 1, includeUsage: false }]]);
  const reply = latch();
  f.state.beforePeerReply = reply.pass;
  const pending = f.outcome('insights', args);
  await reply.reached;
  f.hold();
  reply.release();
  assert.equal((await pending).ok, false);
});

test('the owner view shows quiet and watched requests of the wired events and refuses once its session is gone', async t => {
  const f = await fixture(t);
  const until = Date.now() + 5 * 60_000;
  writeScoped(scoped.windows(), { quietUntil: { [CLAUDE]: until }, watches: [{ hostDeviceId: 'remote-host', providerId: CLAUDE, until }] });
  f.state.requests = [request('request-quiet')];
  await f.service.current()!.command.lifecycle.refresh('test');
  f.events.watchedObserver()('remote-host', [{ shareId: 'share-remote', providerId: CLAUDE, providerLabel: 'Anthropic', requests: [request('request-watched')] }]);
  const owned = await f.send('owned', { range: '7d' }) as { quietRequestIds: string[]; watchedRequests: Array<{ request: { requestId: string }; hostDeviceId: string }> };
  assert.deepEqual(owned.quietRequestIds, ['request-quiet']);
  assert.deepEqual(owned.watchedRequests.map(row => [row.request.requestId, row.hostDeviceId]), [['request-watched', 'remote-host']]);

  const approvals = f.domain.share.ownerView.share()!;
  assert.deepEqual(approvals.quietRequestIds(), ['request-quiet']);
  assert.equal(await f.service.stop(), true);
  assert.throws(approvals.quietRequestIds, { code: 'PRECONDITION_FAILED' });
  assert.throws(approvals.watchedRequests, { code: 'PRECONDITION_FAILED' });
  assert.equal(f.service.current(), undefined);
  const before = f.seen.published.length;
  await f.domain.share.ownerView.fastPolicyChanged(CLAUDE, () => {});
  assert.equal(f.seen.published.length, before);
});

test('saving the Fast policy pushes each change once, and a pending local alias adds no push of its own', async t => {
  const f = await fixture(t);
  const owned = () => f.seen.published.filter(channel => channel === PROVIDER_SHARE_IPC.OWNED_CHANGED).length;
  const before = owned();
  assert.deepEqual(await f.send('set-fast-policy', { providerId: CLAUDE, allowFast: false }), { supported: true, allowFast: false });
  assert.deepEqual([f.seen.pushes, owned() - before], [['provider', 'catalog:' + CLAUDE], 1]);
  assert.deepEqual(await f.send('get-fast-policy', { providerId: CLAUDE }), { supported: true, allowFast: false });
  const management = f.domain.inputs.management(f.service.writer);
  assert.equal(f.domain.inputs.management(f.service.writer), management);
  management.onPending(new ShareVaultAliasPendingError('approve'));
  assert.deepEqual([f.seen.pushes, owned() - before], [['provider', 'catalog:' + CLAUDE], 1]);
});

test('owner decisions go through one gate: each is saved once, unknown targets are refused, a stopped reshare ends its runs', async t => {
  const f = await fixture(t);
  f.state.members.push(member('member-two'));
  await f.send('approve', { requestId: 'request-1' });
  assert.equal((await f.outcome('approve', { requestId: 'request-gone' })).ok, false);
  assert.deepEqual(f.state.members.map(row => row.memberId), [MEMBER, 'member-two', 'member-new']);

  await f.send('set-model-access', { providerId: CLAUDE, memberId: MEMBER, models: ['opus'] });
  const saved = readJson(scoped.access());
  assert.match(JSON.stringify(saved), /opus/);
  assert.deepEqual(await f.outcome('set-model-access', { providerId: CLAUDE, memberId: 'member-gone', models: ['opus'] }), { ok: false, code: 'NOT_FOUND' });
  assert.deepEqual(readJson(scoped.access()), saved);

  await Promise.all([f.send('set-member-note', { memberId: MEMBER, note: 'first' }), f.send('set-member-note', { memberId: 'member-two', note: 'second' })]);
  assert.match(JSON.stringify(readJson(scoped.notes())), /first.*second|second.*first/);

  writeScoped(scoped.reshares(), { records: [{ ...RESHARE, name: 'Helper', avatar: null, state: 'approved', requestedAt: Date.now(), shareId: SHARE, memberId: MEMBER, deviceId: 'guest-pc' }] });
  await f.send('reshare-decide', { id: RESHARE.id, decision: 'reject' });
  await settled();
  assert.match(JSON.stringify(readJson(scoped.reshares())), /"state":"rejected"/);
  assert.deepEqual(f.seen.aborted, [RESHARE.key]);
  assert.deepEqual(await f.outcome('reshare-decide', { id: 'reshare-gone', decision: 'approve' }), { ok: false, code: 'NOT_FOUND' });
  assert.deepEqual(f.seen.aborted, [RESHARE.key]);
});

const LOSSES: Record<string, (f: Fixture) => void> = {
  'the share grant is revoked': f => { f.state.policy++; },
  'the desktop takes over': f => { f.hold(); },
  'the account switches': () => { commitVolatileAppSession('cloud', 'local-ports-other', true); },
  'the share session closes': f => { void f.service.close(); },
};
for (const [loss, lose] of Object.entries(LOSSES)) {
  test(`nothing is written on either account when ${loss} during a save`, async t => {
    const f = await fixture(t);
    writeScoped(scoped.reshares(), { records: [{ ...RESHARE, name: 'Helper', avatar: null, state: 'approved', requestedAt: Date.now(), shareId: SHARE, memberId: MEMBER, deviceId: 'guest-pc' }] });
    const paths = () => Object.values(scoped).map(file => file());
    const files = paths();
    const before = new Map(files.map(file => [file, readJson(file)]));
    const save = latch();
    f.state.beforeSave = save.pass;
    const pending = f.outcome('set-model-access', { providerId: CLAUDE, memberId: MEMBER, models: ['opus'] });
    await save.reached;
    lose(f);
    save.release();
    assert.equal((await pending).ok, false);
    for (const [action, args] of [['set-member-note', { memberId: MEMBER, note: 'late' }], ['set-owner-token-limit', { providerId: CLAUDE, tokenLimit: null }],
      ['set-member', { memberId: MEMBER, status: 'pause' }], ['reshare-decide', { id: RESHARE.id, decision: 'reject' }],
      ['set-fast-policy', { providerId: CLAUDE, allowFast: false }], ['set-run-limits', { limits: { total: 16 } }],
      ['set-credential-consent', { shareId: received.shareId, skip: true }]] as const) {
      const reply = await f.outcome(action, args);
      assert.ok(!reply.ok && reply.code !== 'NOT_FOUND', action + ' ' + JSON.stringify(reply));
    }
    for (const file of new Set([...files, ...paths()])) assert.deepEqual(readJson(file), before.get(file) ?? null, file);
    assert.deepEqual([f.seen.posts, f.seen.pushes, f.seen.aborted], [[], [], []]);
  });
}

test('an approval answered after the desktop took over reports no success', async t => {
  const f = await fixture(t);
  const post = latch();
  f.state.beforePost = post.pass;
  const pending = f.outcome('approve', { requestId: 'request-1' });
  await post.reached;
  f.hold();
  post.release();
  assert.equal((await pending).ok, false);
});

for (const [id, sign] of [[CLAUDE, 'claudeLogin'], [CODEX, 'codexLogin']] as const) {
  test('quota never shows the previous account after the desktop switched it during a hold: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    assert.deepEqual(await f.quota(id), ['unavailable']);
    f[sign]('a@example.invalid', 20);
    f.facts.invalidate(id, 'default', 'login');
    await pass(t);
    assert.deepEqual(await f.quota(id), ['ready', 80]);
    f.hold();
    f[sign]('b@example.invalid', 65);
    assert.equal(isReady(await f.outcome('quota-account', { providerId: id })), false);
    await f.release();
    await pass(t);
    assert.deepEqual(await f.quota(id), ['ready', 35]);
  });

  test('quota read while its account is switched is dropped, and the next read belongs to the new account: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    f[sign]('a@example.invalid', 20);
    const usage = latch();
    f.state.beforeUsage = usage.pass;
    const pending = f.outcome('quota-account', { providerId: id });
    await usage.reached;
    f[sign]('b@example.invalid', 65);
    f.facts.invalidate(id, 'default', 'account-switch');
    usage.release();
    assert.equal(isReady(await pending), false);
    await pass(t);
    assert.deepEqual(await f.quota(id), ['ready', 35]);
  });

  test('an account switched outside Cindy is noticed once the login facts expire: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    f[sign]('a@example.invalid', 20);
    assert.deepEqual(await f.quota(id), ['ready', 80]);
    f[sign]('b@example.invalid', 65);
    await pass(t, SUBSCRIPTION_ACCOUNT_FACTS_TTL_MS);
    assert.notDeepEqual(await f.quota(id), ['ready', 80]);
    await pass(t);
    assert.deepEqual(await f.quota(id), ['ready', 35]);
  });
}

for (const id of ['xai', XAI_EXTRA]) {
  test('xAI quota follows the login the desktop left behind a hold, without a manual reset: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    assert.deepEqual(await f.quota(id), ['unavailable']);
    const login = f.grok();
    const steps: Array<[() => void, unknown[]]> = [
      [() => f.desktopXai(id, 'a', 'a', 20), ['ready', 80]],
      [() => f.desktopXai(id, 'a', 'a-renewed', 30), ['ready', 70]],
      [() => f.desktopXai(id, 'b', 'b', 65), ['ready', 35]],
      [() => f.desktopXaiOut(id), ['unavailable']],
      [() => f.desktopXai(id, 'c', 'c', 10), ['ready', 90]],
      [() => {}, ['ready', 90]],
    ];
    for (const [change, expected] of steps) {
      f.hold();
      change();
      assert.equal(isReady(await f.outcome('quota-account', { providerId: id })), false);
      await f.release();
      await pass(t);
      assert.deepEqual(await xaiQuota(t, f, id), expected);
    }
    assert.equal(f.grok(), login);
    assert.deepEqual(f.seen.xai, ['at-a', 'at-a-renewed', 'at-b', 'at-c']);
  });

  test('xAI quota read while the desktop replaces the login is dropped: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    f.desktopXai(id, 'a', 'a', 20);
    assert.deepEqual(await xaiQuota(t, f, id), ['ready', 80]);
    await pass(t, READY_CACHE_MS);
    const usage = latch();
    f.state.beforeUsage = usage.pass;
    const pending = f.outcome('quota-account', { providerId: id });
    await usage.reached;
    f.hold();
    f.desktopXai(id, 'b', 'b', 65);
    await f.release();
    usage.release();
    assert.equal(isReady(await pending), false);
    await pass(t);
    assert.deepEqual(await xaiQuota(t, f, id), ['ready', 35]);
  });

  test('this computer renewing the same xAI login while reading quota keeps the result: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    f.desktopXai(id, 'a', 'a', 20, 60_000);
    f.state.used.set('at-a2', 25);
    f.state.renewal = async token => {
      assert.equal(token, 'rt-a');
      return Response.json({ access_token: 'at-a2', refresh_token: 'rt-a2', expires_in: 86_400 });
    };
    assert.deepEqual(await xaiQuota(t, f, id), ['ready', 75]);
    assert.equal(JSON.parse(f.sources.providerConfig()!.readStoredXaiLogin(id)!).access_token, 'at-a2');
  });

  test('an xAI login that cannot be read shows no quota and is used again once it can: ' + id, async t => {
    clock(t);
    const f = await fixture(t);
    f.desktopXai(id, 'a', 'a', 20);
    assert.deepEqual(await xaiQuota(t, f, id), ['ready', 80]);
    const file = path.join(f.profile, 'safe-storage', f.xaiKey(id) + '.enc');
    const saved = fs.readFileSync(file, 'utf8');
    f.hold();
    fs.writeFileSync(file, 'unreadable');
    await f.release();
    await pass(t);
    assert.deepEqual(await xaiQuota(t, f, id), ['unavailable']);
    fs.writeFileSync(file, saved);
    await pass(t);
    assert.deepEqual(await xaiQuota(t, f, id), ['ready', 80]);
  });
}

test('quota obeys the hold reported to it even before the share session has seen it', async t => {
  clock(t);
  const f = await fixture(t);
  f.desktopXai('xai', 'a', 'a', 20);
  assert.deepEqual(await xaiQuota(t, f, 'xai'), ['ready', 80]);
  f.state.quotaHeld = true;
  assert.deepEqual(await f.quota('xai'), ['unavailable']);
  f.state.quotaHeld = false;
  f.claudeLogin('b@example.invalid', 35);
  const usage = latch();
  f.state.beforeUsage = usage.pass;
  const pending = f.outcome('quota-account', { providerId: CLAUDE });
  await usage.reached;
  f.state.quotaHold++;
  usage.release();
  assert.equal(isReady(await pending), false);
  await pass(t);
  assert.deepEqual([await f.quota(CLAUDE), await xaiQuota(t, f, 'xai')], [['ready', 65], ['ready', 80]]);
});

test('a run admitted under a revoked share grant is stopped at its next check', async t => {
  const f = await fixture(t);
  const check = f.service.attribution.policy!.execution.captureOwnerExecution(CLAUDE);
  check();
  f.state.policy++;
  assert.throws(check);
});

test('a missing provider config stops xAI quota, and a rebuilt one brings it back as a new login', async t => {
  clock(t);
  const f = await fixture(t);
  f.desktopXai('xai', 'a', 'a', 20);
  assert.deepEqual(await xaiQuota(t, f, 'xai'), ['ready', 80]);
  f.state.configured = false;
  assert.deepEqual(await f.quota('xai'), ['unavailable']);
  f.restartConfig();
  f.state.configured = true;
  await pass(t);
  assert.deepEqual(await xaiQuota(t, f, 'xai'), ['ready', 80]);
});

test('quota and group scheduling share one set of account facts, so one login is read once for both, until the domain closes', async t => {
  const f = await fixture(t);
  f.claudeLogin('a@example.invalid', 20);
  const [group, ...shown] = await Promise.all([f.facts.facts('anthropic', 'default', () => {}), f.quota(CLAUDE), f.quota(CLAUDE)]);
  assert.equal(group?.identity, 'a@example.invalid');
  assert.deepEqual([shown, f.seen.claude], [[['ready', 80], ['ready', 80]], 1]);
  f.domain.close();
  assert.deepEqual(await f.quota(CLAUDE), ['unavailable']);
});

test('run limits use the live counts of the device link and refuse when remote tasks are unavailable', async t => {
  const f = await fixture(t);
  await f.send('set-run-limits', { limits: { total: 32, perDevice: 8 } });
  const limits = async () => {
    const { value, usage } = await f.send('get-run-limits') as { value: { total: number }; usage: unknown };
    return [value.total, usage];
  };
  assert.deepEqual(await limits(), [32, f.state.runs]);
  f.state.runs = null;
  for (const action of ['get-run-limits', 'reset-run-limits', 'set-run-limits']) {
    assert.deepEqual(await f.outcome(action, { limits: { total: 16 } }), { ok: false, code: 'PRECONDITION_FAILED' }, action);
  }
  f.state.runs = { total: 3, devices: 1, largestDevice: 2 };
  assert.deepEqual(await limits(), [32, f.state.runs]);
});

test('usage recorded through the share attribution shows up in the owner view at once', async t => {
  const f = await fixture(t);
  const local = async () => (await f.send('own-usage', { providerId: CLAUDE, range: '7d' }) as { local: { models: Array<{ model: string; inputTokens: number }> } | null }).local;
  assert.equal(await local(), null);
  await f.service.attribution.party.recorder().local({ kind: 'claude-code', providerId: CLAUDE, memberKey: 'self',
    samples: [{ model: 'opus', turns: 1, inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  assert.deepEqual((await local())!.models.map(row => [row.model, row.inputTokens]), [['opus', 120]]);
});

test('a cross-region share is read only over its own connection, before, during and after a takeover', async t => {
  const f = await fixture(t, true);
  assert.deepEqual([await f.insights('share-cross'), f.seen.cross.length, f.seen.peerReads.length], [41, 1, 0]);
  assert.deepEqual([await f.insights(received.shareId), f.seen.cross.length, f.seen.peerReads.length], [72, 1, 1]);
  const reply = latch();
  f.state.beforeCrossReply = reply.pass;
  const pending = f.insights('share-cross');
  await reply.reached;
  f.hold();
  reply.release();
  assert.deepEqual([await pending, await f.insights('share-cross')], ['refused', 'refused']);
  assert.deepEqual([f.seen.cross.length, f.seen.peerReads.length], [2, 1]);
});

test('without a cross-region connection only shares of this region can be read', async t => {
  const f = await fixture(t);
  f.state.received = [received, crossShare()];
  await f.service.current()!.command.access.receivedShares()!.requests().refresh('test');
  assert.deepEqual([await f.insights('share-cross'), await f.insights(received.shareId), f.seen.peerReads.length], ['refused', 72, 1]);
});

test('stopping and starting the share service swaps every attached piece, and closing leaves nothing behind', async t => {
  const f = await fixture(t, true);
  const attached = f.listeners();
  const first = [f.domain.session(), f.domain.crossRegion()];
  assert.ok(first.every(Boolean));
  assert.equal(await f.service.stop(), true);
  assert.deepEqual([f.domain.session(), f.domain.crossRegion(), f.clients.map(client => client.status), f.listeners()], [null, null, ['stopped'], [1, 0]]);

  assert.equal(await f.service.start(), true);
  await f.domain.crossRegion()!.live.refresh('cn');
  assert.ok(f.domain.session() !== first[0] && f.domain.crossRegion() !== first[1]);
  assert.deepEqual([await f.insights('share-cross'), f.listeners(), f.clients.map(client => client.status)], [41, attached, ['stopped', 'online']]);
  f.domain.close();
  assert.deepEqual([f.domain.session(), await f.insights('share-cross'), await f.insights(received.shareId)], [null, 'refused', 'refused']);
  await f.service.close();
  assert.deepEqual([f.clients.map(client => client.status), f.listeners(), f.seen.peerReads.length], [['stopped', 'stopped'], [0, 0], 0]);
});

test('requests on a share managed on another computer appear in the owner view of the same session', async t => {
  const f = await fixture(t);
  f.state.managed = ['request-managed'];
  const watch = { hostDeviceId: 'managed-desk', providerId: CLAUDE, linkId: LINK, until: Date.now() + 5 * 60_000 };
  writeScoped(scoped.windows(), { quietUntil: {}, watches: [watch] });
  f.domain.remoteManage.onApprovalWatchRegistered({ ...watch, readShares: () => assert.fail('the captured reader must not be used') });
  const watched = async () => {
    await f.service.current()!.command.lifecycle.refresh('test');
    for (let turn = 0; turn < 8; turn++) await settled();
    return (await f.send('owned', { range: '7d' }) as { watchedRequests: Array<{ request: { requestId: string } }> }).watchedRequests.map(row => row.request.requestId);
  };
  assert.deepEqual(await watched(), ['request-managed']);
  f.domain.remoteManage.forgetWatchedRequest('request-managed');
  assert.deepEqual(await watched(), []);
});

test('a Fast policy saved through the owner view reaches the current group once and never the one it replaced', async t => {
  const f = await fixture(t);
  const [first, second] = [f.state.group, {}];
  await f.send('set-fast-policy', { providerId: CLAUDE, allowFast: false });
  await f.send('set-fast-policy', { providerId: CLAUDE, allowFast: false });
  f.state.group = second;
  await f.send('set-fast-policy', { providerId: CLAUDE, allowFast: true });
  assert.deepEqual([f.seen.groups.length, f.seen.groups[0] === first, f.seen.groups[1] === second], [2, true, true]);
});

test('the local domain stays dormant: only it loads the local ports, nothing loads it, and no channel is registered', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = (name: string, factory: string) => fs.readdirSync(root, { recursive: true }).map(String).filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.')
    && [`/${name}.js'`, `/${name}.ts'`, factory].some(text => fs.readFileSync(path.join(root, file), 'utf8').includes(text))).sort();
  const files = (...names: string[]) => names.map(name => path.join('assembly', name));
  assert.deepEqual(users('provider-share-local-ports', 'createHostProviderShareLocalPorts'), files('provider-share-local-domain.ts', 'provider-share-local-ports.ts'));
  assert.deepEqual(users('provider-share-local-domain', 'createHostProviderShareLocalDomain'),
    [...files('provider-share-local-domain.ts'), path.join('test-support', 'provider-share-entry-fixture.ts')]);
  assert.equal(findHostIpcEntry('provider-share:command'), undefined);
});
