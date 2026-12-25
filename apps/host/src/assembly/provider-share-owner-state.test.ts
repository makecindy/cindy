import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createProviderShareOwnerViews } from '../../../desktop/src/main/device-link/providerShareOwnerViewCore.ts';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { createProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.ts';
import { getReferenceModelPricing, readModelPriceOverridesSnapshot } from '../../../desktop/src/main/usage/referenceModelPricingCore.ts';
import type { ProviderShareReshareRecord } from '../../../desktop/src/main/device-link/providerShareReshareStore.ts';
import type { ModelPricingCatalog } from '../../../desktop/src/shared/regionalMoney.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createShareLifecycleCore, type ShareOwnerHandle } from '../agent/wave4/providerShareLifecycleCore.ts';
import { createProviderShareOwnerState } from '../agent/wave4/providerShareOwnerStateLocalCore.ts';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.ts';
import { createHostProviderShareOwnerLocal, type HostProviderShareOwnerLocalDeps } from './provider-share-owner-local.ts';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.ts';
import { createHostProviderShareOwnerState, type HostProviderShareOwnerStateDeps } from './provider-share-owner-state.ts';

const deviceId = 'owner-state-device';
const joined = '2026-12-01T00:00:00.000Z';
const member = { shareId: 'share-a', memberId: 'member-a' };
const guests = [providerShareGuestPeer(member.shareId, member.memberId, 'guest-1'), providerShareGuestPeer(member.shareId, member.memberId, 'guest-2')];
const person = { displayName: 'Guest', avatarUrl: null, region: 'global' as const };
const row = (requests = false) => ({
  shareId: member.shareId, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: deviceId, createdAt: joined,
  members: [{ ...person, memberId: member.memberId, status: 'active' as const, joinedAt: joined }],
  requests: requests ? [{ ...person, requestId: 'request-a', pairingCode: '1234', createdAt: joined, expiresAt: joined }] : [],
});
const idle = { shareId: 'share-b', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: deviceId, createdAt: joined, members: [], requests: [] };
const sample = (model: string, turns: number) => ({ model, turns, inputTokens: 1_000 * turns, outputTokens: 200 * turns, cacheReadTokens: 50, cacheCreateTokens: 10, sdkCostUsd: 0.25 * turns });
const tokenLimit = { state: 'recorded' as const, enabled: true, windowStart: '2026-12-17', windowEnd: '2026-12-23', nextWindowAt: 1, usedTokens: 10, limitTokens: 100, wouldBlock: false, blocked: false };
const reshare: ProviderShareReshareRecord = { ...member, deviceId: 'guest-1', id: 'reshare-a', key: 'k', name: 'Friend', avatar: null, state: 'pending', requestedAt: 5 } as ProviderShareReshareRecord;
const quiet = ['request-a'];
const watched = [{ request: { requestId: 'request-w' }, share: { shareId: 'remote', providerId: 'anthropic', providerLabel: 'A' }, hostDeviceId: 'remote-host' }] as never;
const names = { known: { 'device-known': 'Studio' } as Record<string, string>, lastKnown: { 'device-cached': 'Laptop', 'device-known': 'Old name' } as Record<string, string> };
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };
const code = (expected: string) => (error: { code?: string }) => error.code === expected;
const gate = () => {
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  return { wait: () => { entered.resolve(); return release.promise; }, entered: entered.promise, release: () => release.resolve() };
};

let counter = 0;
function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-owner-state-'));
  const usageFile = path.join(root, 'remote-agent', 'provider-share-usage.json');
  const owner = 'owner-state-' + ++counter;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', owner, true);
  const state = { connected: true, hold: 0, shares: [row(true), idle] as object[], list: undefined as (() => Promise<void>) | undefined, calls: 0 };
  const boundaries = new Set<() => void>();
  t.mock.method(hostOutbound, 'outboundFetch', async (_url: string, _request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    state.calls++;
    await state.list?.();
    return Response.json({ shares: state.shares });
  });
  const effects: HostShareLifecycleSources['effects'] = {
    activeControllers: () => [...guests, 'ordinary-device'],
    async forgetDirect(_target, check) { check(); return false; },
    async abortControllers() {},
    async purgeControllers(_match, _strict, check) { check(); },
    async pruneReshares(_match, check) { check(); },
    async reconcileLinked(_roster, check) { check(); },
    async withWriter(work) { await work(() => undefined); },
  };
  const sources: HostShareLifecycleSources = {
    userDataDir: root, effects, connected: () => state.connected,
    onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
    onMembershipChange() { return () => undefined; },
    lists: {
      serverApi: createHostServerApi({ token: () => 'synthetic-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
      endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
      ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
      shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global',
      isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => false,
      encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
    },
    owned: { selfDeviceId: () => deviceId, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold },
    directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
  };
  let lifecycle = createHostShareLifecycle(sources);
  const parties = { current: createProviderPartyUsageStore(path.join(root, 'provider-usage-by-party.json')) as ProviderPartyUsageStore };
  const marks: number[] = [];
  const wrapped = new WeakMap<ShareOwnerHandle, ShareOwnerHandle>();
  const pricing = { gateway: null as Promise<ModelPricingCatalog | null> | null };
  const deps: HostProviderShareOwnerStateDeps = {
    lifecycle: () => ({
      owner() {
        const handle = lifecycle.owner();
        if (!handle) return null;
        let view = wrapped.get(handle);
        if (!view) {
          view = { ...handle, markActive: ms => { marks.push(ms ?? -1); handle.markActive(ms); } };
          wrapped.set(handle, view);
        }
        return view;
      },
    }),
    activeControllers: () => effects.activeControllers(),
    memberTokenLimit: (providerId, memberId) => providerId === 'anthropic' && memberId === member.memberId ? tokenLimit : null,
    approvals: { quietRequestIds: () => quiet, watchedRequests: () => watched },
    deviceNames: { known: id => names.known[id] ?? null, lastKnown: () => names.lastKnown },
    pricing: { getGatewayModelPricing: () => pricing.gateway ?? Promise.resolve(null) },
    memberNotes: { read: () => ({ [member.memberId]: 'Teammate' }) },
    reshares: () => [reshare],
    partyUsage: () => parties.current,
  };
  const ownerState = createHostProviderShareOwnerState(deps);
  const ownerView: Pick<HostProviderShareOwnerLocalDeps, 'share' | 'gatewayPricing'> = ownerState;
  const port = createHostProviderShareOwnerLocal({ ...ownerView, captureOwner: () => () => undefined, assertCurrent() {} });
  const read = async (raw: Record<string, unknown>) => {
    const prepared = await port(registration, String(raw.action))!.prepare(raw, scope);
    assert.ok('result' in prepared);
    return prepared.result;
  };
  const desktop = () => createProviderShareOwnerViews({
    running: () => true,
    ownedShares: () => lifecycle.complete() ?? [],
    usageStore: () => createProviderShareUsageStore(usageFile),
    partyUsage: () => parties.current,
    reshares: () => [reshare],
    memberNotes: () => ({ [member.memberId]: 'Teammate' }),
    activeControllers: () => effects.activeControllers(),
    memberTokenLimit: deps.memberTokenLimit,
    quietRequestIds: () => quiet,
    watchedRequests: () => watched,
    deviceName: id => names.known[id] ?? names.lastKnown[id] ?? null,
    pricing: { gateway: async () => null, reference: getReferenceModelPricing, overrides: readModelPriceOverridesSnapshot },
  });
  const seedUsage = async (turns: number) => {
    const ledger = createProviderShareUsageStore(usageFile);
    ledger.record(member.shareId, member.memberId, { kind: 'claude-code', providerId: 'anthropic', memberKey: 'member-key-a', samples: [sample('claude-sonnet-4-5', turns)] });
    ledger.record(member.shareId, member.memberId, { kind: 'claude-code', providerId: 'xd', memberKey: 'member-key-a', samples: [sample('gateway-model', 1)] });
    await ledger.flush();
  };
  const seedParty = async (store: ProviderPartyUsageStore, turns: number) => {
    const usage = (model: string) => ({ kind: 'claude-code', providerId: 'anthropic', memberKey: 'self', samples: [sample(model, turns)] });
    store.record({ kind: 'local' }, usage('claude-sonnet-4-5'));
    store.record({ kind: 'device', deviceId: 'device-known' }, usage('claude-sonnet-4-5'));
    store.record({ kind: 'device', deviceId: 'device-cached' }, usage('claude-haiku-4-5'));
    store.record({ kind: 'relay', deviceId: 'device-unknown' }, usage('claude-sonnet-4-5'));
    store.record({ kind: 'local' }, { kind: 'claude-code', providerId: 'xd', memberKey: 'self', samples: [sample('gateway-model', 1)] });
    await store.flush();
  };
  t.after(async () => {
    await lifecycle.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, usageFile, state, sources, deps, parties, marks, pricing, port, read, desktop, seedUsage, seedParty,
    notify: () => { for (const listener of boundaries) listener(); },
    get lifecycle() { return lifecycle; },
    async restart() { await lifecycle.stop(); lifecycle = createHostShareLifecycle(sources); },
  };
}

test('owner-state assembly is dormant: no production importer and no channel', () => {
  const src = path.join(import.meta.dirname, '..');
  const localPorts = path.join('assembly', 'provider-share-local-ports.ts');
  const localPortsUse = [
    "import type { ProviderShareOwnerStateSources } from '../agent/wave4/providerShareOwnerStateLocalCore.js';\n",
    "import { createHostProviderShareOwnerState } from './provider-share-owner-state.js';\n",
  ];
  const importers = fs.readdirSync(src, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-owner-state|providerShareOwnerStateLocalCore/.test(
      (file === localPorts ? localPortsUse : []).reduce((text, use) => text.replace(use, ''), fs.readFileSync(path.join(src, file), 'utf8'))));
  assert.deepEqual(importers.sort(), [path.join('assembly', 'provider-share-owner-state.ts')]);
  assert.equal(findHostIpcEntry('provider-share:command'), undefined);
});

test('owner-state matches the desktop owner views once the owner generation is complete and settled', async t => {
  const f = setup(t);
  await f.seedUsage(3);
  await f.seedParty(f.parties.current, 2);
  await f.lifecycle.start();
  const desktop = f.desktop();
  for (const range of ['7d', 'month', 'all'] as const) {
    const host = await f.read({ action: 'owned', range });
    assert.deepEqual(host, await desktop.ownerState(range));
  }
  const owned = await f.read({ action: 'owned', range: 'all' }) as { ready: boolean; shares: Array<{ members: Array<Record<string, unknown>> }>; quietRequestIds: unknown };
  assert.equal(owned.ready, true);
  const seen = owned.shares[0]!.members[0]!;
  assert.equal(seen.note, 'Teammate');
  assert.equal(seen.runningTasks, 2);
  assert.deepEqual(seen.tokenLimit, tokenLimit);
  assert.equal((seen.reshares as unknown[]).length, 1);
  assert.equal((seen.models as unknown[]).length, 2);
  assert.deepEqual(owned.quietRequestIds, quiet);
  assert.deepEqual(await f.read({ action: 'owned', range: '7d', includeUsage: false }), await desktop.ownerState('7d', false));
  assert.deepEqual(await f.read({ action: 'shared-provider-ids' }), { ready: true, providerIds: ['anthropic'] });
  assert.deepEqual(await f.read({ action: 'shared-provider-ids' }), desktop.sharedProviderIds());
  const own = await f.read({ action: 'own-usage', providerId: 'anthropic', range: '7d' }) as { devices: Array<{ deviceName: string | null }>; relays: Array<{ deviceName: string | null }> };
  assert.deepEqual(own, await desktop.ownUsage('anthropic', '7d'));
  assert.deepEqual(own.devices.map(item => item.deviceName).sort(), ['Laptop', 'Studio']);
  assert.deepEqual(own.relays.map(item => item.deviceName), [null]);
  assert.deepEqual(await f.read({ action: 'own-usage', providerId: 'xd', range: 'all' }), await desktop.ownUsage('xd', 'all'));
  for (const providerId of ['anthropic', 'xd', 'openai']) {
    assert.deepEqual(await f.read({ action: 'usage-history', providerId }), await desktop.usageHistory(providerId));
  }
  assert.deepEqual(f.marks, [60_000, 60_000, 60_000, 60_000]);
});

test('owner-state answers ready:false until the roster is complete and still marks a live owner active', async t => {
  const f = setup(t);
  await f.seedParty(f.parties.current, 1);
  assert.deepEqual(await f.read({ action: 'owned', range: '7d' }), { ready: false, shares: [] });
  assert.deepEqual(await f.read({ action: 'shared-provider-ids' }), { ready: false, providerIds: [] });
  const offline = await f.read({ action: 'own-usage', providerId: 'anthropic', range: '7d' }) as { local: unknown };
  assert.ok(offline.local);
  const history = await f.read({ action: 'usage-history', providerId: 'anthropic' }) as { members: unknown[]; self: { days: unknown[] } };
  assert.deepEqual(history.members, []);
  assert.ok(history.self.days.length > 0);
  assert.deepEqual(f.marks, []);
  const list = gate();
  f.state.list = list.wait;
  const started = f.lifecycle.start();
  await list.entered;
  assert.ok(f.lifecycle.owner()?.running());
  assert.equal(f.lifecycle.owner()?.complete(), null);
  assert.equal(f.lifecycle.owner()?.usage(), null);
  assert.deepEqual(await f.read({ action: 'owned', range: '7d' }), { ready: false, shares: [] });
  assert.deepEqual(await f.read({ action: 'owned', range: '7d', includeUsage: false }), { ready: false, includeUsage: false, shares: [] });
  assert.deepEqual(f.marks, [60_000]);
  f.state.list = undefined;
  list.release();
  await started;
  const ready = await f.read({ action: 'owned', range: '7d' }) as { ready: boolean; shares: unknown[] };
  assert.equal(ready.ready, true);
  assert.equal(ready.shares.length, 2);
  assert.deepEqual(f.marks, [60_000, 60_000]);
});

test('owner-state refuses a reply when the owner generation changes while pricing is loading', async t => {
  const f = setup(t);
  await f.seedUsage(1);
  await f.lifecycle.start();
  for (const change of [() => { f.state.hold++; }, () => { f.state.connected = false; f.notify(); }]) {
    const pricing = Promise.withResolvers<ModelPricingCatalog | null>();
    f.pricing.gateway = pricing.promise;
    const pending = f.port(registration, 'owned')!.prepare({ action: 'owned', range: 'all' }, scope);
    await new Promise(resolve => setImmediate(resolve));
    change();
    pricing.resolve(null);
    await assert.rejects(pending, code('PRECONDITION_FAILED'));
    f.pricing.gateway = null;
    assert.deepEqual(await f.read({ action: 'owned', range: 'all' }), { ready: false, shares: [] });
    f.state.connected = true;
    f.notify();
    await f.lifecycle.refresh();
    assert.equal((await f.read({ action: 'owned', range: 'all' }) as { ready: boolean }).ready, true);
  }
});

test('owner-state pins the party store of its account and refuses a reply after it changes', async t => {
  const f = setup(t);
  const first = f.parties.current;
  const second = createProviderPartyUsageStore(path.join(f.root, 'other-account-party.json'));
  await f.seedParty(first, 1);
  await f.seedParty(second, 4);
  const pricing = Promise.withResolvers<ModelPricingCatalog | null>();
  f.pricing.gateway = pricing.promise;
  const pending = f.port(registration, 'own-usage')!.prepare({ action: 'own-usage', providerId: 'xd', range: 'all' }, scope);
  await new Promise(resolve => setImmediate(resolve));
  f.parties.current = second;
  pricing.resolve(null);
  await assert.rejects(pending, code('PRECONDITION_FAILED'));
  f.pricing.gateway = null;
  const after = await f.read({ action: 'own-usage', providerId: 'anthropic', range: 'all' }) as { local: { models: Array<{ turns: number }> } };
  assert.equal(after.local.models[0]!.turns, 4);
  const state = createProviderShareOwnerState({
    lifecycle: () => ({ owner: () => null }), partyUsage: () => f.parties.current, activeControllers: () => [], memberNotes: () => ({}),
    reshares: () => [], memberTokenLimit: () => null, approvals: f.deps.approvals, knownDeviceName: () => null, lastKnownDeviceNames: () => ({}),
  }).share()!;
  assert.equal(state.partyUsage(), second);
  f.parties.current = first;
  assert.throws(() => state.partyUsage(), code('PRECONDITION_FAILED'));
});

test('owner-state usage reader is read-only, follows each committed transaction and survives restart', async t => {
  const f = setup(t);
  await f.seedUsage(1);
  await f.lifecycle.start();
  const reader = f.lifecycle.owner()!.usage()!;
  assert.deepEqual(Object.keys(reader).sort(), ['history', 'memberTokenSnapshot', 'preload', 'query']);
  const turns = (rows: ReturnType<typeof reader.query>) => rows.flatMap(item => item.models).find(model => model.providerId === 'anthropic')?.turns;
  assert.equal(turns(reader.query(new Set([member.shareId]), 'all')), 1);
  await f.seedUsage(5);
  assert.equal(turns(reader.query(new Set([member.shareId]), 'all')), 1);
  await f.lifecycle.refresh();
  const fresh = f.lifecycle.owner()!.usage()!;
  assert.equal(turns(fresh.query(new Set([member.shareId]), 'all')), 6);
  assert.equal(turns(reader.query(new Set([member.shareId]), 'all')), 1);
  const owned = await f.read({ action: 'owned', range: 'all' }) as { shares: Array<{ members: Array<{ models: Array<{ providerId: string; turns: number }> }> }> };
  assert.equal(owned.shares[0]!.members[0]!.models.find(model => model.providerId === 'anthropic')?.turns, 6);
  const snapshot = fresh.memberTokenSnapshot(new Set([member.shareId]), 'anthropic', member.memberId);
  assert.equal(snapshot.available, true);
  f.state.hold++;
  assert.equal(f.lifecycle.owner(), null);
  assert.throws(() => fresh.query(new Set([member.shareId]), 'all'), /Share usage expired/);
  await assert.rejects(fresh.preload(), /Share usage expired/);
  assert.throws(() => fresh.history(new Set([member.shareId])), /Share usage expired/);
  assert.throws(() => fresh.memberTokenSnapshot(new Set([member.shareId]), 'anthropic', member.memberId), /Share usage expired/);
  await f.restart();
  await f.lifecycle.start();
  const restored = f.lifecycle.owner()!.usage()!;
  assert.equal(turns(restored.query(new Set([member.shareId]), 'all')), 6);
  assert.deepEqual(await f.read({ action: 'usage-history', providerId: 'anthropic' }), await f.desktop().usageHistory('anthropic'));
});

test('owner-state fails closed without a bound lifecycle and resolves device names in desktop order', async () => {
  const unbound = createHostProviderShareOwnerLocal({
    ...createHostProviderShareOwnerState({
      lifecycle: () => null, activeControllers: () => [], memberTokenLimit: () => null,
      approvals: { quietRequestIds: () => [], watchedRequests: () => [] },
      deviceNames: { known: () => null, lastKnown: () => ({}) }, pricing: { getGatewayModelPricing: async () => null },
      partyUsage: () => { throw new Error('party store must not be read without a lifecycle'); },
    }),
    captureOwner: () => () => undefined, assertCurrent() {},
  });
  for (const raw of [{ action: 'owned', range: '7d' }, { action: 'shared-provider-ids' }, { action: 'own-usage', providerId: 'anthropic', range: '7d' }, { action: 'usage-history', providerId: 'anthropic' }]) {
    await assert.rejects(unbound(registration, raw.action)!.prepare(raw, scope), code('PRECONDITION_FAILED'));
  }
  const lastKnown = Object.assign(Object.create({ inherited: 'Proto' }) as Record<string, string>, { cached: 'Laptop', known: 'Old' });
  const state = createProviderShareOwnerState({
    lifecycle: () => ({ owner: () => null }), partyUsage: () => ({}) as ProviderPartyUsageStore, activeControllers: () => [],
    memberNotes: () => ({}), reshares: () => [], memberTokenLimit: () => null, approvals: { quietRequestIds: () => [], watchedRequests: () => [] },
    knownDeviceName: id => (id === 'known' ? 'Studio' : id === 'blank' ? '' : null), lastKnownDeviceNames: () => lastKnown,
  }).share()!;
  assert.deepEqual(['known', 'cached', 'blank', 'inherited', 'constructor', 'missing'].map(id => state.deviceName(id)), ['Studio', 'Laptop', '', null, null, null]);
  assert.equal(state.running(), false);
  assert.equal(state.usageStore(), null);
  assert.throws(() => state.ownedShares(), code('PRECONDITION_FAILED'));
  state.markActive(60_000);
});

test('owner-state lifecycle handle forwards the mark-active duration to the owned snapshot', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-owner-mark-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marks: Array<number | undefined> = [];
  const shares = [{ ...row(), members: [] }];
  let events: Parameters<Parameters<typeof createShareLifecycleCore>[0]['openSnapshot']>[0]['events'] | undefined;
  const core = createShareLifecycleCore({
    userDataDir: root, connected: () => true, onBoundary: () => () => undefined, onMembershipChange: () => () => undefined,
    effects: {
      activeControllers: () => [], abortControllers: async () => {}, purgeControllers: async () => {}, pruneReshares: async () => {},
      reconcileLinked: async () => {}, forgetDirect: async () => false, withWriter: async work => { await work(() => undefined); },
    },
    scope: () => ({ key: 'k', ownerScope: 'cloud:o', deviceId }),
    openUsage: check => createProviderShareUsageStore(path.join(root, 'usage.json'), { transactionCheck: check }),
    openSnapshot: hooks => {
      events = hooks.events;
      let ready = false;
      return {
        async refresh() { ready = await hooks.events.prepareSnapshot(shares, { complete: true, current: hooks.current }); },
        loaded: () => (ready ? shares : null), complete: () => (ready ? shares : null), memberBlocked: () => false,
        guestAccess: () => ({ denied: 'snapshot-not-loaded' }), onChanged: () => () => undefined, revision: () => 0,
        markActive: durationMs => { marks.push(durationMs); }, applyLinkRevocation() {}, applyRequestDecision() {}, applyMemberChange() {}, stop() {},
      };
    },
  });
  t.after(() => core.stop());
  assert.equal(core.owner(), null);
  await core.start();
  const handle = core.owner()!;
  assert.ok(handle.usage());
  events!.reconcile(new Map());
  assert.equal(handle.usage(), null);
  assert.equal(handle.complete(), null);
  await core.refresh();
  assert.ok(handle.usage());
  assert.deepEqual(handle.complete()?.map(share => share.shareId), [member.shareId]);
  handle.markActive(60_000);
  handle.markActive();
  assert.deepEqual(marks, [60_000, undefined]);
  await core.stop();
  handle.markActive(60_000);
  assert.equal(handle.usage(), null);
  assert.deepEqual(marks, [60_000, undefined]);
});
