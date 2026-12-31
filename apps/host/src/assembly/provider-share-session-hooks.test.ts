import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { InvokeResultPayload, ProviderShareOwned, ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { providerShareAgentDeviceId } from '../../../desktop/src/main/device-link/providerShareGuestCore.ts';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { providerFastPolicy } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.ts';
import { createSubscriptionFastPolicies } from '../../../desktop/src/main/maker-host/subscriptionFastPolicyCore.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.ts';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../desktop/src/shared/providerShareInsights.ts';
import { createProviderGroupRemoteManage, type ProviderGroupRemoteCaller } from '../agent/wave4/providerGroup/remoteManage.ts';
import type { HostCrossRegionLinkClient } from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import { isSameRegionShare } from '../agent/wave4/providerShareSessionHooksCore.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostProviderShareCommand, type HostProviderShareCommand } from './provider-share-command.ts';
import { createHostProviderShareEvents } from './provider-share-events.ts';
import { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.ts';
import { createHostProviderShareSessionHooks, type HostProviderShareSessionHooksSources } from './provider-share-session-hooks.ts';
import { createRequestDocumentRegistry } from './request-document.ts';

const DEVICE = 'session-hooks-device';
const DESK = 'managed-desk';
const OTHER_DESK = 'managed-laptop';
const OPENAI = 'openai';
const JOINED = '2026-12-01T00:00:00.000Z';
const LINKS: Record<string, string> = { anthropic: 'a'.repeat(64), [OPENAI]: 'b'.repeat(64) };
const PROVIDER = {
  id: OPENAI, name: 'ChatGPT', source: 'builtin', auth: { method: 'oauth' }, subscriptionPool: OPENAI, connected: true, agents: ['codex'],
  models: { codex: [{ id: 'gpt-5', name: 'GPT-5', contextWindow: 200_000, supportsFastMode: true, efforts: [], defaultEffort: null }] }, routing: { codex: {} },
} as unknown as ProviderView;
const PEER_REGION = 'https://link.cn.fixture.invalid';
const HERE = { ...crossRegionParityShare('share-here', 'global'), providerId: OPENAI };
const THERE = { ...crossRegionParityShare('share-there', 'cn'), providerId: OPENAI };
const later = () => new Date(Date.now() + 3_600_000).toISOString();

function remoteShare(providerId: string, requestIds: string[]): ProviderShareOwned {
  return {
    shareId: 'share-' + providerId, providerId, providerLabel: providerId, hostDeviceId: DESK, createdAt: JOINED, members: [],
    requests: requestIds.map(requestId => ({ displayName: 'Guest', avatarUrl: null, region: 'global', requestId, pairingCode: '1234',
      createdAt: JOINED, expiresAt: later(), linkId: LINKS[providerId]! })),
  };
}

function insightsReply(remainingPercent: number): InvokeResultPayload {
  return { ok: true, result: { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: 1, balance: null,
      windows: [{ kind: 'session', label: null, remainingPercent, resetsAt: null, windowMinutes: 300 }] }] } } };
}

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
  async waitUntilOnline() { if (this.status !== 'online') throw new Error('offline'); }
  async openLink(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }) { options?.preSend?.(); this.opened.add(peer); return {}; }
  async invoke(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void }) {
    options?.preSend?.();
    options?.beforeDispatch?.();
    options?.onRequestWritten?.();
    return this.answer(peer);
  }
}

function latch() {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return { reached: reached.promise, release: () => gate.resolve(), async pass() { reached.resolve(); await gate.promise; } };
}

async function settled() {
  for (let turn = 0; turn < 8; turn++) await new Promise<void>(resolve => { setImmediate(resolve); });
}

let counter = 0;

async function fixture(context: TestContext, crossRegion = false) {
  const t = lifoCleanup(context);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-session-hooks-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const owner = 'session-hooks-' + ++counter;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, owner);
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  t.after(() => configureProviderShareApprovalWindows(null));
  const occupancy = await acquireHostAdmission(profile, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;
  const writeLease = { profile, assertCurrent() { if (state.leaseLost) throw Object.assign(new Error('lease'), { code: 'WRITE_LEASE_LOST' }); lease.assertCurrent(); } };

  const state = {
    connected: true, online: true, held: false, hold: 0, policy: 0, leaseLost: false, relayBroken: false,
    closeEpoch: 0, reachable: true, shares: { [DESK]: [], [OTHER_DESK]: [] } as Record<string, ProviderShareOwned[]>,
    async beforeSend() {}, async beforeReply() {}, async afterWrite() {}, async inGroup() {},
    group: {} as object | null, pushFails: false, onCatalogPush() {}, here: [HERE] as ProviderShareReceived[], there: [THERE] as ProviderShareReceived[], async beforeInsights() {},
  };
  const seen = { here: 0, there: 0, requested: [] as Array<{ hostDeviceId: string; request: { requestId: string } }>, owned: 0, reads: [] as string[], pushes: [] as string[], groups: [] as object[], writes: 0, group: [] as boolean[] };
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();
  const clients: PeerClient[] = [];
  const subscribe = (set: Set<() => void>) => (listener: () => void) => { set.add(listener); return () => { set.delete(listener); }; };
  const fire = (set: Set<() => void>) => { for (const listener of [...set]) listener(); };

  context.mock.method(hostOutbound, 'outboundFetch', async (url: string, _init: RequestInit = {}, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/api/me/identity-card')) return Response.json({ card: 'synthetic-card' });
    if (url.startsWith(PEER_REGION + '/api/device-link/provider-shares/x/')) {
      return Response.json({ shares: state.there, credential: state.there.length ? 'C'.repeat(43) : null, expiresAt: later(), directoryReadSupported: true });
    }
    assert.ok(url.startsWith(PARITY_ENDPOINT + '/api/device-link/provider-shares'), 'unexpected request ' + url);
    return Response.json({ shares: url.endsWith('/received') ? state.here : [] });
  });

  const invoke = async (deviceId: string, _channel: string, args: unknown[], options?: { preSend?: () => void }) => {
    const { command } = args[0] as { command: { action: string; providerId: string } };
    if (command.action === 'owned') await state.beforeSend();
    options?.preSend?.();
    const reply = (result: unknown) => ({ ok: true, result: { result, respondedAt: Date.now() } });
    if (command.action === 'create-link') return reply({ link: 'https://cindy.app/s#x', linkId: LINKS[command.providerId], expiresAt: later() });
    if (command.action !== 'owned') return reply({ ok: true });
    seen.reads.push(deviceId);
    const shares = structuredClone(state.shares[deviceId]!);
    await state.beforeReply();
    return reply({ ready: true, shares });
  };
  const link = { getRemoteLinkCloseEpoch: () => state.closeEpoch, invokeRemote: invoke, invokeBackground: invoke };

  const events = createHostProviderShareEvents({
    publish({ channel, payload }) {
      if (channel === PROVIDER_SHARE_IPC.OWNED_CHANGED) seen.owned++;
      if (channel === PROVIDER_SHARE_IPC.REQUESTED) seen.requested.push((payload as { event: (typeof seen.requested)[number] }).event);
    },
    ownerStamp: getActiveDataOwnerPushStamp, selfDeviceId: () => DEVICE,
  });
  const policies = createSubscriptionFastPolicies({ readProviderGroup: () => null, readProviderGroupBinding: () => null } as never);
  const session = policies.createSubscriptionFastPolicy('session-one', () => OPENAI);
  t.after(session.subscribe(async () => { seen.group.push(session.isAllowed()); }));

  const lifecycle = {
    userDataDir: profile, connected: () => state.connected, onMembershipChange: () => () => {}, onBoundary: subscribe(boundaries),
    effects: {
      activeControllers: () => [], async abortControllers() {}, async forgetDirect(_target: unknown, check: () => void) { check(); return false; },
      async purgeControllers(_match: unknown, _strict: unknown, check: () => void) { check(); }, async pruneReshares(_match: unknown, check: () => void) { check(); },
      async reconcileLinked(_roster: unknown, check: () => void) { check(); }, async withWriter(work: (check: () => void) => Promise<void>) { await work(() => undefined); },
    },
    lists: {
      serverApi: createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
      endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime, ownerScopeKey: activeOwnerScopeKey,
      ownerPushStamp: getActiveDataOwnerPushStamp, shareOwnerKey: () => 'cloud:' + activeOwnerScopeKey(), authRealm: () => 'global' as const,
      isAuthenticated: () => true, isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => state.held, encryptedSharing: () => false,
      sharingPolicyGeneration: () => state.policy,
    },
    owned: { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
    directory: { revocation: () => null, read: async (): Promise<never> => assert.fail('unexpected directory read') },
  };
  const relay = { online: () => state.online, onChanged(listener: () => void) {
    if (state.relayBroken) throw new Error('relay is broken');
    return subscribe(relayListeners)(listener);
  } };

  let manage: ReturnType<typeof createProviderGroupRemoteManage> | null = null;
  const sources: HostProviderShareSessionHooksSources = {
    events, session: { lifecycle, relay }, deviceLink: () => link, remoteManage: () => manage,
    groupOwner: () => state.group && { identity: state.group, notifyFastPolicyChanged: (identity => async () => {
      seen.groups.push(identity);
      await state.inGroup();
      await policies.notifySubscriptionFastPolicyChanged();
    })(state.group) },
    sameRegionInsights: () => async (_peer, channel, _args, options) => {
      assert.equal(channel, PROVIDER_SHARE_INSIGHTS_CHANNEL);
      options?.preSend?.();
      seen.here++;
      await state.beforeInsights();
      return insightsReply(72);
    },
    pushes: {
      providerChanged() { if (state.pushFails) throw new Error('window is gone'); seen.pushes.push('provider'); },
      catalogChanged(id) { seen.pushes.push('catalog:' + id); state.onCatalogPush(); },
    },
    fastPolicyStore: {
      allows: id => providerFastPolicy.allows(id),
      async set(...args) { await providerFastPolicy.set(...args); seen.writes++; await state.afterWrite(); },
    },
  };
  const hooks = createHostProviderShareSessionHooks(sources);
  t.after(() => hooks.close());

  const registry = createRequestDocumentRegistry();
  function openManage() {
    const lifetime = new AbortController();
    t.after(() => lifetime.abort());
    manage = createProviderGroupRemoteManage({
      sessionControl: { profile: lease.profile, current: () => lease }, lifetime: lifetime.signal, readOwner: getActiveDataOwnerPushStamp,
      isProfileHeld: () => state.held, holdGeneration: () => state.hold, localDeviceId: () => DEVICE,
      captureDocument: (ctx, readOwner, delivery) => registry.capture(ctx as never, readOwner, delivery), deviceLink: () => link,
      captureRemoteAccess: () => () => state.reachable, readDeviceCatalog: async () => [], rememberClipboardText() {}, ...hooks.remoteManage,
    });
  }
  openManage();
  async function manageShare(command: Record<string, unknown>, deviceId = DESK) {
    const signal = new AbortController().signal, stamp = getActiveDataOwnerPushStamp(), document = 'doc-' + ++counter;
    const ctx: ProviderGroupRemoteCaller = { caller: 'local', callerDocument: document, owner: stamp, signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
    registry.bindAuthenticatedRequest(ctx as never, { connection: Symbol(document), document, owner: stamp, signal });
    return manage!.remoteManage({ action: 'remote-manage', deviceId, request: { action: 'manage-share', command } }, ctx);
  }

  async function open() {
    let command: HostProviderShareCommand;
    const { serverApi, authRealm } = lifecycle.lists;
    const cross = crossRegion ? hooks.openCrossRegion({
      serverApi, userDataDir: profile, epoch: () => command.lifecycle.runtimeKey(), onScopeChange: lifecycle.onBoundary,
      writable: () => command.authority.assertCurrent(), holdGeneration: () => state.hold,
    }, input => createHostProviderShareGuestCrossRegionLive({
      ...input, authRealm, userId: () => 'user-1', changed() {}, appVersion: () => '1.0.0',
      device: () => ({ id: DEVICE, name: 'Desk', platform: 'darwin' }),
      endpoints: region => ({ authApiBaseUrl: region === 'cn' ? 'https://auth.cn.fixture.invalid' : PARITY_ENDPOINT, deviceLinkApiBaseUrl: region === 'cn' ? PEER_REGION : PARITY_ENDPOINT }),
      createClient() {
        const client = new PeerClient(async () => { seen.there++; await state.beforeInsights(); return insightsReply(41); });
        clients.push(client);
        return client;
      },
    })) : null;
    command = createHostProviderShareCommand({
      lifecycle: cross ? { ...lifecycle, lists: { ...lifecycle.lists, crossRegion: cross.guestCrossRegion } } : lifecycle, relay, guestRead: hooks.guestRead,
      authority: { lease: () => writeLease, leaseProfile: () => profile },
      ownerView: { listProviders: async () => [PROVIDER], ...hooks.ownerView },
    });
    t.after(() => command.stop());
    const detach = hooks.events.attach(command);
    await command.start();
    await cross?.live.refresh('cn');
    await settled();
    return { command, cross, async stop() { await command.stop(); detach(); } };
  }
  const main = await open();
  let current = main;

  async function insights(shareId: string) {
    const controller = new AbortController();
    const registration = { connection: Symbol('insights'), document: 'main', owner: getActiveDataOwnerPushStamp(), signal: controller.signal };
    const scope = { registration, signal: controller.signal, assertCurrent() {} };
    const port = current.command.local(registration, 'insights')!;
    const prepared = await port.prepare({ action: 'insights', shareId, includeUsage: false }, scope).catch(() => null);
    if (!prepared || !('result' in prepared)) return 'refused';
    return (prepared.result as { quota: { accounts: Array<{ windows: Array<{ remainingPercent: number }> }> } }).quota.accounts[0]!.windows[0]!.remainingPercent;
  }
  async function save(allowFast: boolean) {
    const controller = new AbortController();
    const registration = { connection: Symbol('save'), document: 'main', owner: getActiveDataOwnerPushStamp(), signal: controller.signal };
    const prepared = await current.command.local(registration, 'set-fast-policy')!
      .prepare({ action: 'set-fast-policy', providerId: OPENAI, allowFast }, { registration, signal: controller.signal, assertCurrent() {} });
    return 'commit' in prepared ? prepared.commit(() => {}) : prepared.result;
  }
  return {
    owner, state, seen, hooks, events, main, open, manageShare, save, insights, clients,
    use(next: typeof main) { current = next; },
    refused: (allowFast: boolean) => save(allowFast).then(() => null, (error: { code?: string }) => error.code ?? String(error)),
    policyFile: () => { const file = ownerScopedUserDataPath('provider-fast-policy.json'); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as unknown : null; },
    listeners: () => [boundaries.size, relayListeners.size],
    boundary: () => fire(boundaries),
    async refresh() { await current.command.lifecycle.refresh('test'); await settled(); },
    async reconnect() {
      state.connected = state.online = false;
      fire(relayListeners);
      fire(boundaries);
      state.connected = state.online = true;
      fire(relayListeners);
      fire(boundaries);
      await current.command.lifecycle.refresh('test');
      await settled();
    },
    takeRequested: () => seen.requested.splice(0).map(item => [item.hostDeviceId, item.request.requestId]),
    watched: () => events.watchedRequests().map(item => item.request.requestId),
    takeReads: () => seen.reads.splice(0),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

test('requests for links created on another computer arrive once through the session events and go away once answered', async t => {
  const f = await fixture(t);
  await f.manageShare({ action: 'create-link', providerId: 'anthropic' });
  await f.manageShare({ action: 'create-link', providerId: OPENAI });
  assert.deepEqual(f.hooks.watching(), [DESK]);
  f.takeReads();
  f.state.shares[DESK] = [remoteShare('anthropic', ['request-a']), remoteShare(OPENAI, ['request-b'])];
  await f.refresh();
  assert.deepEqual(f.takeReads(), [DESK]);
  assert.deepEqual(f.takeRequested(), [[DESK, 'request-a'], [DESK, 'request-b']]);
  await f.refresh();
  assert.deepEqual([f.takeRequested(), f.watched()], [[], ['request-a', 'request-b']]);
  await f.manageShare({ action: 'approve', requestId: 'request-a' });
  assert.deepEqual(f.watched(), ['request-b']);
  await f.refresh();
  assert.deepEqual([f.takeRequested(), f.watched()], [[], ['request-b']]);
});

test('a watched computer that drops its link and comes back is still read, and stops being read once access is revoked', async t => {
  const f = await fixture(t);
  await f.manageShare({ action: 'create-link', providerId: 'anthropic' });
  f.state.closeEpoch++;
  f.state.shares[DESK] = [remoteShare('anthropic', ['request-a'])];
  await f.refresh();
  assert.deepEqual(f.takeRequested(), [[DESK, 'request-a']]);
  f.state.reachable = false;
  f.takeReads();
  f.state.shares[DESK] = [remoteShare('anthropic', ['request-b'])];
  await f.refresh();
  assert.deepEqual([f.takeReads(), f.takeRequested()], [[], []]);
});

test('reconnecting and reopening the session keep one subscription each, and the pending watch carries over', async t => {
  const f = await fixture(t);
  await f.manageShare({ action: 'create-link', providerId: 'anthropic' });
  const attached = f.listeners();
  await f.reconnect();
  await f.reconnect();
  assert.deepEqual(f.listeners(), attached);
  f.takeReads();
  f.state.shares[DESK] = [remoteShare('anthropic', ['request-a'])];
  await f.refresh();
  assert.deepEqual([f.takeReads(), f.takeRequested()], [[DESK], [[DESK, 'request-a']]]);

  assert.throws(() => f.hooks.events.attach(f.main.command), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.hooks.session(), f.main.command);
  await f.main.stop();
  assert.deepEqual([f.hooks.session(), f.hooks.watching(), f.listeners()], [null, [], [0, 0]]);
  await f.manageShare({ action: 'create-link', providerId: OPENAI }, OTHER_DESK);

  f.takeReads();
  const next = await f.open();
  f.use(next);
  assert.deepEqual(f.listeners(), attached);
  assert.deepEqual(f.hooks.watching(), [DESK, OTHER_DESK]);
  f.takeReads();
  f.takeRequested();
  f.state.shares = { [DESK]: [remoteShare('anthropic', ['request-c'])], [OTHER_DESK]: [remoteShare(OPENAI, ['request-d'])] };
  await f.refresh();
  assert.deepEqual([f.takeReads().sort(), f.takeRequested().sort()], [[DESK, OTHER_DESK], [[DESK, 'request-c'], [OTHER_DESK, 'request-d']]]);
  await f.main.stop();
  assert.equal(f.hooks.session(), next.command);
  await next.stop();
  assert.deepEqual(f.listeners(), [0, 0]);
});

const LOSSES: Record<string, (f: Fixture) => unknown> = {
  'the desktop takes over': f => { f.state.held = true; f.state.hold++; f.boundary(); },
  'the desktop took over and already gave it back': f => { f.state.hold++; },
  'the account switches': f => { commitVolatileAppSession('cloud', f.owner + '-next', true); f.boundary(); },
  'the share policy changes': f => { f.state.policy++; f.boundary(); },
  'the session stops': f => f.main.stop(),
  'the hooks close': f => { f.hooks.close(); },
  'access to that computer is revoked': f => { f.state.reachable = false; },
  'that computer reconnects': f => { f.state.closeEpoch++; },
};
for (const [loss, lose] of Object.entries(LOSSES)) {
  test(`a watch read is neither sent nor used late when ${loss}`, async t => {
    const f = await fixture(t);
    await f.manageShare({ action: 'create-link', providerId: 'anthropic' });
    f.takeReads();
    f.state.shares[DESK] = [remoteShare('anthropic', ['request-late'])];
    const reply = latch(), send = latch();
    f.state.beforeReply = reply.pass;
    void f.refresh();
    await reply.reached;
    f.state.beforeReply = async () => {};
    f.state.shares[DESK] = [remoteShare('anthropic', ['request-fresh'])];
    await lose(f);
    reply.release();
    await settled();
    assert.deepEqual([...f.takeRequested().map(([, id]) => id), ...f.watched()].filter(id => id === 'request-late'), []);

    const g = await fixture(t);
    await g.manageShare({ action: 'create-link', providerId: 'anthropic' });
    g.takeReads();
    g.state.beforeSend = send.pass;
    void g.refresh();
    await send.reached;
    g.state.beforeSend = () => new Promise(() => {});
    await lose(g);
    send.release();
    await settled();
    assert.deepEqual(g.takeReads(), []);
  });
}

test('a session that fails to attach leaves nothing behind and can be attached again', async t => {
  const f = await fixture(t);
  await f.main.stop();
  f.state.relayBroken = true;
  assert.throws(() => f.hooks.events.attach(f.main.command), /relay is broken/);
  assert.deepEqual([f.hooks.session(), f.listeners()], [null, [0, 0]]);
  f.state.relayBroken = false;
  f.hooks.events.attach(f.main.command)();
  f.hooks.close();
  assert.throws(() => f.hooks.events.attach(f.main.command), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.listeners(), [0, 0]);
});

test('a cross-region connection opened for a session that never attaches is let go by the next one', async t => {
  const f = await fixture(t, true);
  const attached = f.listeners();
  const listeners = new Set<() => void>();
  const onScopeChange = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const openUnused = () => f.hooks.openCrossRegion({ onScopeChange }, input => { input.onScopeChange(() => {}); return f.main.cross!; });
  assert.throws(() => f.hooks.openCrossRegion({ onScopeChange }, input => { input.onScopeChange(() => {}); throw new Error('no endpoint'); }), /no endpoint/);
  assert.equal(listeners.size, 0);
  openUnused();
  openUnused();
  assert.equal(listeners.size, 1);
  await f.main.stop();
  await f.open();
  assert.deepEqual([listeners.size, f.listeners()], [0, attached]);
  openUnused();
  f.hooks.close();
  assert.throws(openUnused, { code: 'PRECONDITION_FAILED' });
  assert.equal(listeners.size, 0);
});

test('saving the Fast policy refreshes the group once per real change, from the one policy file', async t => {
  const f = await fixture(t);
  const pushed = ['provider', 'catalog:' + OPENAI];
  assert.deepEqual(await f.save(true), { supported: true, allowFast: true });
  assert.deepEqual([f.seen.group, f.seen.pushes.splice(0)], [[], pushed]);
  assert.deepEqual(await f.save(false), { supported: true, allowFast: false });
  assert.deepEqual([f.seen.group, f.seen.pushes.splice(0), f.policyFile()], [[false], pushed, { providers: { [OPENAI]: false } }]);
  await Promise.all([f.save(false), f.save(false)]);
  assert.deepEqual(f.seen.group, [false]);
  await Promise.all([f.save(true), f.save(true)]);
  assert.deepEqual([f.seen.group, f.seen.writes], [[false, true], 6]);
  await f.main.stop();
  const next = await f.open();
  f.use(next);
  await f.save(false);
  assert.deepEqual(f.seen.group, [false, true, false]);
});

test('a failed push or group refresh leaves the saved Fast policy in place and is not replayed', async t => {
  const f = await fixture(t);
  f.state.pushFails = true;
  f.state.inGroup = async () => { throw new Error('group is busy'); };
  assert.deepEqual(await f.save(false), { supported: true, allowFast: false });
  assert.deepEqual([f.seen.writes, f.seen.groups.length, f.seen.pushes, f.seen.group], [1, 1, ['catalog:' + OPENAI], []]);
  f.state.inGroup = async () => {};
  await f.save(false);
  await settled();
  assert.deepEqual([f.seen.writes, f.seen.groups.length, f.policyFile()], [2, 1, { providers: { [OPENAI]: false } }]);
});

test('a group owner replaced while the Fast policy is saved is not told, and neither is its successor until the next change', async t => {
  const f = await fixture(t);
  const [first, second] = [f.state.group!, {}];
  await f.save(false);
  const write = latch();
  f.state.afterWrite = write.pass;
  const pending = f.refused(true);
  await write.reached;
  f.state.group = second;
  write.release();
  assert.equal(await pending, 'PRECONDITION_FAILED');
  assert.deepEqual(f.policyFile(), { providers: { [OPENAI]: true } });
  assert.deepEqual([f.seen.groups.length, f.seen.groups[0] === first], [1, true]);
  f.state.afterWrite = async () => {};
  await f.save(false);
  assert.deepEqual([f.seen.groups.length, f.seen.groups[1] === second], [2, true]);
  f.state.group = null;
  assert.deepEqual(await f.save(true), { supported: true, allowFast: true });
  assert.equal(f.seen.groups.length, 2);
});

test('a group owner gone after the Fast policy is stored but before it is told is reported, and saving again under its successor succeeds', async t => {
  const f = await fixture(t);
  const successor = {};
  f.state.onCatalogPush = () => { f.state.group = null; };
  assert.equal(await f.refused(false), 'PRECONDITION_FAILED');
  assert.deepEqual([f.seen.group, f.seen.groups.length, f.policyFile()], [[], 0, { providers: { [OPENAI]: false } }]);
  f.state.onCatalogPush = () => {};
  f.state.group = successor;
  assert.deepEqual(await f.save(false), { supported: true, allowFast: false });
  await f.save(true);
  assert.deepEqual([f.seen.groups.length, f.seen.groups[0] === successor], [1, true]);
});

test('quota and usage of a received share are read only over the connection of the region it lives in', async t => {
  const f = await fixture(t, true);
  assert.equal(f.hooks.crossRegion(), f.main.cross);
  assert.deepEqual([await f.insights(THERE.shareId), f.seen.there, f.seen.here], [41, 1, 0]);
  assert.deepEqual([await f.insights(HERE.shareId), f.seen.there, f.seen.here], [72, 1, 1]);
});

const INSIGHT_LOSSES: Record<string, (f: Fixture) => unknown> = {
  'the desktop takes over': LOSSES['the desktop takes over']!,
  'the desktop took over and already gave it back': f => { f.state.hold++; f.boundary(); },
  'the account switches': LOSSES['the account switches']!,
  'the share policy changes': LOSSES['the share policy changes']!,
  'the session stops': f => f.main.stop(),
};
const THERE_LOSSES: Record<string, (f: Fixture) => unknown> = {
  ...INSIGHT_LOSSES,
  'the owner revokes the share': async f => { f.state.there = []; await f.main.cross!.live.refresh('cn'); },
  'the owner pauses the share': async f => { f.state.there = [{ ...THERE, status: 'paused' }]; await f.main.cross!.live.refresh('cn'); },
  'the hooks close': f => { f.hooks.close(); },
  'the write lease is lost': f => { f.state.leaseLost = true; },
  'the other region drops the connection': f => { f.clients.at(-1)!.drop('offline'); },
};
for (const [share, losses] of [[THERE, THERE_LOSSES], [HERE, INSIGHT_LOSSES]] as const) {
  const there = share === THERE;
  for (const [loss, lose] of Object.entries(losses)) {
    test(`a ${there ? 'cross-region' : 'same-region'} quota read is refused, and not retried elsewhere, when ${loss}`, async t => {
      const f = await fixture(t, true);
      const reply = latch();
      f.state.beforeInsights = reply.pass;
      const pending = f.insights(share.shareId);
      await reply.reached;
      f.state.beforeInsights = async () => {};
      await lose(f);
      reply.release();
      assert.equal(await pending, 'refused');
      assert.deepEqual([f.seen.there, f.seen.here], there ? [1, 0] : [0, 1]);
      if (there) {
        await f.insights(THERE.shareId);
        assert.equal(f.seen.here, 0);
      }
    });
  }
}

test('a quota read asked for directly sends nothing once the write lease is lost', async t => {
  for (const crossRegion of [false, true]) {
    const f = await fixture(t, crossRegion);
    const read = (share: ProviderShareReceived) => f.hooks.guestRead.invokeShare()!(providerShareAgentDeviceId(share.shareId), PROVIDER_SHARE_INSIGHTS_CHANNEL, [share.shareId, false], {});
    assert.equal((await read(HERE)).ok, true);
    f.state.leaseLost = true;
    for (const share of [HERE, THERE]) await assert.rejects(read(share), { code: 'WRITE_LEASE_LOST' });
    assert.deepEqual([f.seen.here, f.seen.there], [1, 0]);
  }
});

test('a share is read in this region only when it is the one active share owned here', async t => {
  const variants: Record<string, ProviderShareReceived[]> = {
    'owned in the other region': [{ ...HERE, owner: { ...HERE.owner, region: 'cn' } }], paused: [{ ...HERE, status: 'paused' }], missing: [],
  };
  for (const crossRegion of [false, true]) {
    const f = await fixture(t, crossRegion);
    assert.equal(await f.insights(HERE.shareId), 72);
    if (!crossRegion) assert.equal(await f.insights(THERE.shareId), 'refused');
    for (const [name, rows] of Object.entries(variants)) {
      f.state.here = rows;
      await f.main.command.access.receivedShares()!.requests().refresh('test');
      assert.equal(await f.insights(HERE.shareId), 'refused', name);
    }
    assert.deepEqual([f.seen.here, f.seen.there], [1, 0]);
  }
  assert.equal(isSameRegionShare([HERE, HERE], HERE.shareId, 'global'), false);
});

test('each session reads through its own cross-region connection and leaves nothing behind, whichever side closes first', async t => {
  const f = await fixture(t, true);
  const attached = f.listeners();
  assert.equal(await f.insights(THERE.shareId), 41);
  await f.main.stop();
  assert.deepEqual([f.hooks.session(), f.hooks.crossRegion(), f.clients.map(client => client.status), f.listeners()], [null, null, ['stopped'], [0, 0]]);
  assert.equal(await f.insights(THERE.shareId), 'refused');

  const next = await f.open();
  f.use(next);
  assert.deepEqual([f.hooks.crossRegion() === next.cross, f.listeners()], [true, attached]);
  const watchers = f.clients.at(-1)!.statuses.size;
  assert.equal(await f.insights(THERE.shareId), 41);
  assert.deepEqual([f.clients.map(client => client.status), f.clients.at(-1)!.statuses.size, f.listeners(), f.seen.there], [['stopped', 'online'], watchers, attached, 2]);
  f.hooks.close();
  assert.deepEqual([f.hooks.crossRegion(), await f.insights(THERE.shareId), await f.insights(HERE.shareId)], [null, 'refused', 'refused']);
  await next.stop();
  assert.deepEqual([f.clients.map(client => client.status), f.listeners(), f.seen.here], [['stopped', 'stopped'], [0, 0], 0]);
});

const REFUSALS: Record<string, (f: Fixture) => unknown> = {
  'the desktop holds the profile': f => { f.state.held = true; f.state.hold++; f.boundary(); },
  'the write lease is lost': f => { f.state.leaseLost = true; },
  'the hooks are closed': f => { f.hooks.close(); },
};
for (const [reason, lose] of Object.entries(REFUSALS)) {
  test(`the Fast policy is neither saved nor announced when ${reason}`, async t => {
    const f = await fixture(t);
    await f.save(false);
    f.seen.pushes.splice(0);
    await lose(f);
    assert.ok(await f.refused(true));
    assert.deepEqual([f.policyFile(), f.seen.writes, f.seen.pushes, f.seen.group], [{ providers: { [OPENAI]: false } }, 1, [], [false]]);
  });
}

test('a Fast policy saved just before the account switches is announced to neither account', async t => {
  const f = await fixture(t);
  const write = latch();
  f.state.afterWrite = write.pass;
  const pending = f.refused(false);
  await write.reached;
  const saved = f.policyFile();
  commitVolatileAppSession('cloud', f.owner + '-next', true);
  f.boundary();
  write.release();
  assert.ok(await pending);
  assert.deepEqual([saved, f.policyFile()], [{ providers: { [OPENAI]: false } }, null]);
  await assert.rejects(f.hooks.ownerView.fastPolicyChanged(OPENAI, () => { throw new Error('scope is gone'); }), /scope is gone/);
  assert.deepEqual([f.seen.pushes, f.seen.groups], [[], []]);
});

test('only the local domain and guest execution load the session hooks', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.')
    && /provider-share-session-hooks|createHostProviderShareSessionHooks|providerShareSessionHooksCore/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users.sort(), [
    path.join('agent', 'wave4', 'providerShareGuestExecutionCore.ts'),
    path.join('assembly', 'provider-share-local-domain.ts'),
    path.join('assembly', 'provider-share-session-hooks.ts'),
  ].sort());
  assert.equal(findHostIpcEntry('provider-share:command'), undefined);
});
