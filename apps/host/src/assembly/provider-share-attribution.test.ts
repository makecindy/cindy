import '../boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { AgentEvent, Session } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  createProviderShareOwnerViews, readProviderShareUsageHistory, type ProviderShareOwnerViewSources,
} from '../../../desktop/src/main/device-link/providerShareOwnerViewCore.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { ProviderGroupBinding } from '../../../desktop/src/main/provider-group/bindings.js';
import type { ProviderGroupRemoteHandlerDeps } from '../../../desktop/src/main/provider-group/remoteHandler.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProviderPartyUsageStore, currentProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { providerUsageLocalDay } from '../../../desktop/src/main/usage/providerUsageDates.js';
import { getReferenceModelPricing, readModelPriceOverridesSnapshot } from '../../../desktop/src/main/usage/referenceModelPricingCore.js';
import type { ProviderGroupInboundSources } from '../agent/wave4/providerGroup/inboundCore.js';
import { createShareWriteAuthority, type ShareWriteLease } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import {
  createHostPartyUsageGrant, createHostShareAttribution, hostPartyUsageAccount, type HostShareAttribution, type HostShareAttributionPolicyInputs,
} from './provider-share-attribution.js';
import type { HostProviderShareCommandDeps } from './provider-share-command.js';
import { createHostProviderShareLocalPolicy } from './provider-share-local-policy.js';
import type { HostShareInsightsSources } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerLocal } from './provider-share-owner-local.js';
import { createHostProviderShareOwnerState, type HostProviderShareOwnerStateDeps } from './provider-share-owner-state.js';
import { createHostShareUsageLedger } from './provider-share-usage.js';
import { createHostShareWriter } from './provider-share-writer.js';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.js';

const SELF = 'host-1';
const FILE = 'provider-usage-by-party.json';
const engine = 'acp-plugin:sample-plugin:sample';
const limit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 150 } as const;
const changed = { code: 'PRECONDITION_FAILED' };
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };
const noNetwork = async (): Promise<never> => { throw new Error('unexpected quota read'); };
const provider = { id: 'openai', connected: true, name: 'OpenAI', models: { chat: [{ id: 'm1', name: 'First' }] } } as unknown as ProviderView;

let sequence = 0;
function harness(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-attribution-')));
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'attribution-' + ++sequence, true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lease: ShareWriteLease = { profile: dir, assertCurrent() { atReplace(); }, assertDeliveryCurrent() {} };
  const state = { owner: 'u1', generation: 1, held: false, boundary: false, connected: true, authenticated: true, activeHost: true, counts: { total: 3, devices: 2, largestDevice: 2 } };
  const sources = {
    lease: () => lease, leaseProfile: () => dir,
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.generation }),
    shareScope: () => (state.held || !state.connected ? null : `scope-${state.owner}`), holdGeneration: () => 0, policyGeneration: () => 0,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    deliveryScope: () => state.owner,
  };
  const fileOf = (owner = state.owner) => path.join(dir, 'owners', owner, FILE);
  let replacing: { staged: Set<string>; run(): void } | null = null;
  function atReplace() {
    const hook = replacing;
    const folder = path.dirname(fileOf('u1'));
    if (!hook || !fs.existsSync(folder)) return;
    for (const name of fs.readdirSync(folder)) if (name.endsWith('.tmp')) hook.staged.add(name);
    if (hook.staged.size < 2) return;
    replacing = null;
    hook.run();
  }
  const account = () => (state.boundary ? null : { key: `cloud:${state.owner}:${state.generation}`, file: fileOf() });
  const authority = createShareWriteAuthority(sources);
  const grant = createHostPartyUsageGrant({ share: authority, sources, authority: createShareWriteAuthority, account });
  const admission = { profile: dir, assertCurrent() {} };
  const writer = createHostShareWriter({ authority: grant.authority, admission: () => admission, userDataDir: dir });
  const ledger = createHostShareUsageLedger({ writer, epoch: () => (state.held ? null : `${state.owner}:${state.generation}`) });
  const bindings = new Map<string, ProviderGroupBinding>();
  const failures: unknown[] = [];
  const notified: string[][] = [];
  const remoteModelAccess = createRemoteModelAccessStore({ filePath: () => path.join(dir, 'remote-model-access.json'), scopeKey: () => state.owner });
  const lifecycle = {
    runtimeKey: () => `scope-${state.owner}`,
    complete: () => [],
    async refresh() {},
    memberExists: () => false,
    captureMemberWrite: () => () => undefined,
  };
  const runHost = { limitUsage: () => state.counts };
  const policy: HostShareAttributionPolicyInputs = {
    capture() {
      const owner = state.owner;
      return { scope: `scope-${owner}`, check() { if (state.held || owner !== state.owner) throw Object.assign(new Error('scope expired'), { code: 'PRECONDITION_FAILED' }); } };
    },
    lifecycle: () => lifecycle,
    remoteModelAccess,
    runHost: () => (state.activeHost ? runHost : null),
    providers: { listProviders: async () => [provider] },
    pluginEngines: () => [{ providerId: engine, name: 'Engine', models: [{ id: 'm1' }] }],
    modelAvailable: () => true,
    async revalidateRemoteModelAccess(check) { check(); },
    ownedChanged() {}, catalogChanged() {}, providerChanged() {},
    prepareLogin: async () => {}, subscriptionLogin: () => null, subscriptionUsage: () => undefined, standaloneLogin: () => 'not-applicable', accountKind: () => 'org',
    deviceLinkApiBaseUrl: () => 'device', modelAccessApiBaseUrl: () => 'model', quotaGeneration: () => state.generation,
    usageService: { readClaudeSubscription: noNetwork, readXaiSubscription: noNetwork, readCodexRateLimits: noNetwork },
    serverApi: noNetwork,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, triggerRefresh: noNetwork },
  };
  const attribution = createHostShareAttribution({
    writer, grant, usage: ledger, selfDeviceId: () => SELF, holdGeneration: () => 0, isProfileHeld: () => state.held,
    session: { providerOf: id => (id.startsWith('engine') ? engine : id.startsWith('claude') ? 'anthropic' : 'openai'), bindingOf: id => bindings.get(id) ?? null },
    account,
    groupUsageChanged: (owner, day) => notified.push([owner, day]),
    recordFailed: error => failures.push(error),
    policy,
  });
  return {
    dir, state, sources, authority, writer, ledger, attribution, bindings, failures, notified, fileOf, remoteModelAccess,
    rows: (owner?: string) => (JSON.parse(fs.readFileSync(fileOf(owner), 'utf8')) as { rows: Array<Record<string, unknown>> }).rows,
    switchOwner(owner: string) { state.owner = owner; state.generation++; },
    beforeGroupReplace(run: () => void) { replacing = { staged: new Set(), run }; },
    replaced: () => replacing === null,
  };
}

function session(id: string, extra: Partial<Record<'agentDeviceId' | 'remoteHostId', string>> = {}, agentKind = 'codex', model = 'gpt'): Session {
  return { id, agentKind, model, agentDeviceId: extra.agentDeviceId ?? null, remoteHostId: extra.remoteHostId ?? null } as unknown as Session;
}

function done(tokens: number, epoch = 'e1', model = 'gpt'): AgentEvent {
  return { type: 'done', source: 'codex', data: { requestUsage: { epoch, models: [{ model, inputTokens: tokens, outputTokens: 10 }] } } } as unknown as AgentEvent;
}

const party = (rows: Array<Record<string, unknown>>) => rows.map(row => [row.party, row.deviceId, row.memberKey, row.providerId, row.inputTokens, row.turns]);

test('session usage is booked by the device that actually ran it, once per cumulative receipt, and stays with the account it started in', async t => {
  const h = harness(t);
  const recorder = h.attribution.session();
  const first = session('local-1');
  recorder.record(first, done(100));
  recorder.record(first, done(100));
  h.bindings.set('group-1', { providerId: 'openai', memberKey: 'device:host-1:openai', groupDeviceId: 'owner-pc', at: 1 });
  recorder.record(session('group-1'), done(40));
  recorder.record(session('remote-1', { remoteHostId: 'pc-2' }), done(500));
  recorder.record(session('share-1', { agentDeviceId: 'share:abc' }), done(700));
  const unbilled = session('unbilled-1');
  recorder.observeUnbilled(unbilled, done(900, 'e9'));
  recorder.record(unbilled, done(900, 'e9'));
  await recorder.settled();
  assert.deepEqual(h.failures, []);
  assert.deepEqual(party(h.rows()), [
    ['local', null, 'local', 'openai', 140, 4],
    ['group', 'owner-pc', 'device:host-1:openai', 'openai', 40, 1],
  ]);
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0]![0], 'owner-pc');
  const before = fs.readFileSync(h.fileOf(), 'utf8');
  h.switchOwner('u2');
  recorder.record(first, done(160));
  await recorder.settled();
  assert.equal(h.failures.length, 1);
  assert.equal((h.failures[0] as { code?: string }).code, 'PRECONDITION_FAILED');
  assert.equal(fs.existsSync(h.fileOf('u2')), false);
  assert.equal(fs.readFileSync(h.fileOf('u1'), 'utf8'), before);
  const next = h.attribution.session();
  next.record(session('local-2'), done(5, 'e2'));
  await next.settled();
  assert.deepEqual(party(h.rows('u2')), [['local', null, 'local', 'openai', 5, 1]]);
});

test('owner token limits, owner views and usage history read the same party instance with pricing and fail closed on load failure or account change', async t => {
  const h = harness(t);
  const bundle = h.attribution.policy!;
  const local = createHostProviderShareLocalPolicy({ ...bundle.policy, captureOwner: () => () => undefined, assertCurrent() {} });
  const send = async (raw: { action: string } & Record<string, unknown>) => {
    const result = await local(registration, raw.action)!.prepare(raw, scope);
    return 'commit' in result ? result.commit(() => {}) : result.result;
  };
  await send({ action: 'set-owner-token-limit', providerId: engine, tokenLimit: limit });
  const recorder = h.attribution.session();
  const engineTask = session('engine-1');
  recorder.record(engineTask, done(90));
  await recorder.settled();
  await h.attribution.party.captureDevice('phone-1', 'device').record('phone-1', { kind: 'codex', providerId: engine, memberKey: 'local', samples: [{ model: 'gpt', turns: 1, inputTokens: 40, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  await h.attribution.party.captureDevice('relay-1', 'relay').record('relay-1', { kind: 'codex', providerId: engine, memberKey: 'local', samples: [{ model: 'gpt', turns: 1, inputTokens: 900, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 140);
  assert.equal(bundle.execution.ownerTokenLimitAllows(engine), true);
  const dispatch = bundle.execution.captureOwnerExecution(engine);
  recorder.record(engineTask, done(110));
  await recorder.settled();
  assert.equal(bundle.execution.ownerTokenLimitAllows(engine), false);
  assert.throws(dispatch, { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' });
  assert.deepEqual((await send({ action: 'get-owner-token-limit', providerId: engine }) as { status: { usedTokens: number } }).status.usedTokens, 160);

  recorder.record(session('claude-1', {}, 'claude-code', 'claude-sonnet-4-5'), { type: 'done', source: 'claude-code', data: {
    modelUsage: { 'claude-sonnet-4-5': { inputTokens: 1_000, outputTokens: 200, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01 } },
    modelUsageCumulativeStartsAtZero: true,
  } } as unknown as AgentEvent);
  await recorder.settled();
  const pricing = { gateway: async () => null, reference: getReferenceModelPricing, overrides: readModelPriceOverridesSnapshot };
  const viewSources = (partyUsage: ProviderShareOwnerViewSources['partyUsage'], usageStore: ProviderShareOwnerViewSources['usageStore']) => ({
    running: () => true, ownedShares: () => [], usageStore, partyUsage, pricing,
    deviceName: (id: string) => (id === 'phone-1' ? 'Phone' : null),
  }) as unknown as ProviderShareOwnerViewSources;
  const usageFile = path.join(h.dir, 'remote-agent', 'provider-share-usage.json');
  const handle = { complete: () => [], usage: () => h.ledger.views.usageStore(), markActive() {} };
  const ownerState = createHostProviderShareOwnerState({
    lifecycle: () => ({ owner: () => handle }),
    activeControllers: () => [], memberTokenLimit: () => null,
    approvals: { quietRequestIds: () => [], watchedRequests: () => [] },
    deviceNames: { known: id => (id === 'phone-1' ? 'Phone' : null), lastKnown: () => ({}) },
    pricing: { getGatewayModelPricing: async () => null },
    memberNotes: { read: () => ({}) }, reshares: () => [],
    partyUsage: h.attribution.ownerState.partyUsage,
  });
  const port = createHostProviderShareOwnerLocal({ ...ownerState, captureOwner: () => () => undefined, assertCurrent() {} });
  const read = async (raw: { action: string } & Record<string, unknown>) => {
    const prepared = await port(registration, raw.action)!.prepare(raw, scope);
    assert.ok('result' in prepared);
    return prepared.result;
  };
  const desktopView = createProviderShareOwnerViews(viewSources(() => createProviderPartyUsageStore(h.fileOf()), () => createProviderShareUsageStore(usageFile)));
  for (const providerId of [engine, 'openai', 'anthropic']) {
    assert.deepEqual(await read({ action: 'own-usage', providerId, range: 'all' }), await desktopView.ownUsage(providerId, 'all'));
    assert.deepEqual(await read({ action: 'usage-history', providerId }), await desktopView.usageHistory(providerId));
  }
  const own = await read({ action: 'own-usage', providerId: engine, range: 'all' }) as Awaited<ReturnType<typeof desktopView.ownUsage>>;
  assert.deepEqual(own.devices.map(row => [row.deviceId, row.deviceName]), [['phone-1', 'Phone']]);
  assert.deepEqual(own.relays.map(row => row.deviceId), ['relay-1']);
  const claude = await read({ action: 'own-usage', providerId: 'anthropic', range: 'all' }) as typeof own;
  assert.ok(claude.local?.models.some(model => model.model === 'claude-sonnet-4-5' && model.amount !== null));
  const pinned = ownerState.share()!;
  h.ledger.invalidate();
  assert.equal(h.ledger.state().ready, false);
  await bundle.policy.members().preloadUsage();
  assert.equal(h.ledger.state().ready, true);
  const insights = h.attribution.insights();
  assert.equal(insights.usage, h.ledger.views.usageStore());
  assert.equal(h.ledger.state().ready, true);
  h.ledger.invalidate();
  assert.equal(h.ledger.state().ready, false);
  const history = await readProviderShareUsageHistory({ ...viewSources(() => insights.partyUsage, () => insights.usage) }, engine);
  assert.equal(h.ledger.state().ready, true);
  assert.deepEqual(history, await readProviderShareUsageHistory(viewSources(() => createProviderPartyUsageStore(h.fileOf()),
    () => createProviderShareUsageStore(usageFile)), engine));

  const blocked = bundle.execution.captureOwnerExecution.bind(null, 'openai');
  const openai = blocked();
  h.switchOwner('u2');
  assert.throws(openai, changed);
  assert.throws(() => insights.partyUsage.query(engine, 'all'), changed);
  assert.throws(() => pinned.partyUsage(), changed);
  assert.equal((await read({ action: 'own-usage', providerId: engine, range: 'all' }) as typeof own).local, null);
  assert.equal(bundle.execution.ownerTokenLimitAllows(engine), true);
  fs.mkdirSync(path.dirname(h.fileOf('u3')), { recursive: true });
  fs.writeFileSync(h.fileOf('u3'), '{"version":1,"rows":');
  h.switchOwner('u3');
  assert.equal(bundle.execution.ownerTokenLimitAllows(engine), false);
  assert.throws(() => bundle.execution.readOwnerTokenLimitStatus(engine), changed);
  assert.throws(() => bundle.execution.captureOwnerExecution(engine), changed);
  await assert.rejects(read({ action: 'own-usage', providerId: engine, range: 'all' }), /could not be loaded/);
  assert.equal(fs.readFileSync(h.fileOf(), 'utf8'), '{"version":1,"rows":');
});

test('the group reporter sends only usage this device ran in other groups, never relays received reports and goes quiet after an account switch', async t => {
  const h = harness(t);
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const sent: Array<[string, { seq: number; sinceDay: string | null; rows: Array<{ memberKey: string; inputTokens: number }> }]> = [];
  const warnings: string[] = [];
  const seqs: number[] = [];
  let swapInSend = false;
  const reporter = h.attribution.groupReporter({
    now: () => 7, log: { warn: message => warnings.push(message) },
    setTimeout: (fn, ms) => { const timer = { fn, ms, live: true }; timers.push(timer); return timer; },
    clearTimeout: handle => { (handle as { live: boolean }).live = false; },
    loadLastSeq: () => 0, saveLastSeq: seq => seqs.push(seq),
    async send(owner, report, beforeSend) {
      beforeSend();
      sent.push([owner, report as never]);
    },
  });
  const fire = async () => {
    for (const timer of timers.splice(0)) if (timer.live) timer.fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(timers.length, 0);
  const reported = { day: '2026-12-20', providerId: 'openai', memberKey: 'device:member-pc:openai', kind: 'codex', model: 'gpt', turns: 1,
    inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 0 };
  assert.equal(await h.attribution.party.acceptReport('member-pc', { seq: 1, sinceDay: null, rows: [reported] }, () => {}), true);
  h.bindings.set('group-1', { providerId: 'openai', memberKey: 'device:host-1:openai', groupDeviceId: 'owner-pc', at: 1 });
  const recorder = h.attribution.session();
  recorder.record(session('group-1'), done(40));
  await recorder.settled();
  assert.deepEqual(timers.map(timer => timer.ms), [5_000]);
  await fire();
  assert.equal(sent.length, 1);
  const [owner, report] = sent[0]!;
  assert.equal(owner, 'owner-pc');
  assert.deepEqual(report.rows.map(row => [row.memberKey, row.inputTokens]), [['device:host-1:openai', 40]]);
  assert.deepEqual(seqs, [report.seq]);
  h.switchOwner('u2');
  h.bindings.set('group-2', { providerId: 'openai', memberKey: 'device:host-1:openai', groupDeviceId: 'owner-pc', at: 1 });
  const next = h.attribution.session();
  next.record(session('group-2'), done(70));
  await next.settled();
  assert.equal(timers.length, 0);
  reporter.notify('owner-pc', '2026-12-23');
  await fire();
  assert.equal(sent.length, 1);
  assert.deepEqual(warnings, ['provider group usage report failed']);
  reporter.dispose();
  assert.ok(timers.every(timer => !timer.live));
  timers.splice(0);
  assert.deepEqual(party(h.rows('u2')).map(row => row[0]), ['local', 'group']);
  const fresh = h.attribution.groupReporter({
    now: () => 9, log: { warn: message => warnings.push(message) },
    setTimeout: (fn, ms) => { const timer = { fn, ms, live: true }; timers.push(timer); return timer; },
    clearTimeout: handle => { (handle as { live: boolean }).live = false; },
    async send(owner, report, beforeSend) {
      if (swapInSend) h.switchOwner('u3');
      beforeSend();
      sent.push([owner, report as never]);
    },
  });
  assert.deepEqual(timers.map(timer => timer.ms), [20_000]);
  swapInSend = true;
  await fire();
  swapInSend = false;
  assert.equal(h.state.owner, 'u3');
  assert.equal(sent.length, 1);
  assert.deepEqual(warnings, ['provider group usage report failed', 'provider group usage report failed']);
  fresh.dispose();
});

test('a group report sent while usage is being saved carries exactly what is on disk, a failed or revoked save is never reported, and what lands is reported once', async t => {
  const h = harness(t);
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const sent: Array<{ owner: string; seq: number; tokens: number[]; disk: number[] }> = [];
  const warnings: string[] = [];
  let lastSeq = 0;
  const today = providerUsageLocalDay(Date.now());
  const onDisk = () => h.rows('u1').filter(row => row.party === 'group' && row.deviceId === 'owner-pc').map(row => row.inputTokens as number);
  const open = () => h.attribution.groupReporter({
    now: () => 7, log: { warn: message => warnings.push(message) },
    setTimeout: (fn, ms) => { const timer = { fn, ms, live: true }; timers.push(timer); return timer; },
    clearTimeout: handle => { (handle as { live: boolean }).live = false; },
    loadLastSeq: () => lastSeq, saveLastSeq: seq => { lastSeq = seq; },
    async send(owner, report, beforeSend) {
      beforeSend();
      sent.push({ owner, seq: report.seq, tokens: report.rows.map(row => row.inputTokens), disk: onDisk() });
    },
  });
  const armed = () => timers.filter(timer => timer.live).map(timer => timer.ms);
  const fireNow = () => { for (const timer of timers.splice(0)) if (timer.live) timer.fn(); };
  const fire = async () => { fireNow(); await new Promise(resolve => setImmediate(resolve)); };
  h.bindings.set('group-1', { providerId: 'openai', memberKey: 'device:host-1:openai', groupDeviceId: 'owner-pc', at: 1 });
  const recorder = h.attribution.session();
  const target = session('group-1');
  const use = async (total: number, atReplace?: () => void) => {
    if (atReplace) h.beforeGroupReplace(atReplace);
    recorder.record(target, done(total));
    await recorder.settled();
    assert.equal(h.replaced(), true);
  };
  const tokens = () => sent.map(report => report.tokens);

  const first = open();
  await use(40);
  assert.deepEqual(armed(), [5_000]);
  await fire();
  assert.deepEqual(tokens(), [[40]]);
  const reportNow = () => { first.notify('owner-pc', today); fireNow(); };

  await use(70, reportNow);
  assert.deepEqual(tokens(), [[40], [40]]);
  assert.deepEqual(armed(), [5_000]);
  await fire();
  assert.deepEqual(tokens(), [[40], [40], [70]]);

  await use(100, () => { reportNow(); throw new Error('disk full'); });
  assert.deepEqual(h.failures.map(error => (error as { code?: string }).code), ['INTERNAL']);
  assert.deepEqual(tokens().slice(3), [[70]]);
  assert.deepEqual(armed(), []);
  assert.deepEqual(warnings, []);

  await use(120, () => { h.state.held = true; reportNow(); });
  assert.deepEqual(h.failures.map(error => (error as { code?: string }).code), ['INTERNAL', 'PRECONDITION_FAILED']);
  assert.equal(sent.length, 4);
  assert.deepEqual(warnings, ['provider group usage report failed']);
  assert.deepEqual(armed(), [30_000]);
  h.state.held = false;
  await fire();
  assert.deepEqual(tokens().slice(4), [[70]]);
  assert.deepEqual(armed(), []);
  first.dispose();

  let second: ReturnType<typeof open> | undefined;
  await use(150, () => {
    second = open();
    assert.deepEqual(armed(), [20_000]);
  });
  assert.deepEqual(armed(), [5_000]);
  await fire();
  assert.deepEqual(tokens().slice(5), [[100]]);
  assert.deepEqual(armed(), []);

  await use(180, () => { h.switchOwner('u2'); second!.notify('owner-pc', today); fireNow(); });
  assert.equal(h.failures.length, 3);
  assert.equal(sent.length, 6);
  assert.deepEqual(onDisk(), [100]);
  assert.equal(fs.existsSync(h.fileOf('u2')), false);
  assert.deepEqual(armed(), [30_000]);
  second!.dispose();
  h.switchOwner('u1');
  const third = open();
  assert.deepEqual(armed(), [20_000]);
  await fire();
  assert.deepEqual(tokens().slice(6), [[100]]);
  third.dispose();
  for (const report of sent) assert.deepEqual([report.owner, report.tokens], ['owner-pc', report.disk]);
  assert.deepEqual(sent.map(report => report.seq), [...new Set(sent.map(report => report.seq))].sort((a, b) => a - b));
  assert.deepEqual(warnings.length, 2);
});

test('usage that lands while the account boundary or the account is changing still reaches the reporter of the account it was saved for, and no other', async t => {
  const h = harness(t);
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const sent: number[][] = [];
  const warnings: string[] = [];
  const open = () => h.attribution.groupReporter({
    now: () => 7, log: { warn: message => warnings.push(message) },
    setTimeout: (fn, ms) => { const timer = { fn, ms, live: true }; timers.push(timer); return timer; },
    clearTimeout: handle => { (handle as { live: boolean }).live = false; },
    async send(_owner, report, beforeSend) { beforeSend(); sent.push(report.rows.map(row => row.inputTokens)); },
  });
  const armed = () => timers.filter(timer => timer.live).map(timer => timer.ms);
  const fire = async () => {
    for (const timer of timers.splice(0)) if (timer.live) timer.fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  h.bindings.set('group-1', { providerId: 'openai', memberKey: 'device:host-1:openai', groupDeviceId: 'owner-pc', at: 1 });
  const recorder = h.attribution.session();
  const target = session('group-1');
  const landThen = async (total: number, afterReplace: () => void) => {
    let landed = 0;
    h.beforeGroupReplace(() => queueMicrotask(() => { landed = h.rows('u1').find(row => row.party === 'group')!.inputTokens as number; afterReplace(); }));
    recorder.record(target, done(total));
    await recorder.settled();
    assert.equal(landed, total);
    assert.deepEqual(h.failures, []);
  };
  const first = open();
  await landThen(40, () => { h.state.boundary = true; });
  h.state.boundary = false;
  assert.deepEqual(armed(), [5_000]);
  await fire();
  assert.deepEqual(sent, [[40]]);
  first.dispose();

  let other: ReturnType<typeof open> | undefined;
  await landThen(70, () => { h.switchOwner('u2'); other = open(); });
  assert.deepEqual(armed(), []);
  other!.dispose();
  h.switchOwner('u1');
  const back = open();
  assert.deepEqual(armed(), [20_000]);
  await fire();
  assert.deepEqual(sent, [[40], [70]]);
  back.dispose();
  assert.deepEqual(warnings, []);
});

test('run limits read live run counts through the same policy inputs and refuse a commit once the run host is replaced or revoked', async t => {
  const h = harness(t);
  const bundle = h.attribution.policy!;
  const local = createHostProviderShareLocalPolicy({ ...bundle.policy, captureOwner: () => () => undefined, assertCurrent() {} });
  const prepare = (raw: { action: string } & Record<string, unknown>) => local(registration, raw.action)!.prepare(raw, scope);
  const read = await prepare({ action: 'get-run-limits' }) as { result: { usage: unknown } };
  assert.deepEqual(read.result.usage, h.state.counts);
  const write = await prepare({ action: 'set-run-limits', limits: { total: 9, perDevice: 2 } });
  assert.ok('commit' in write);
  h.state.activeHost = false;
  await assert.rejects(write.commit(() => {}), changed);
  h.state.activeHost = true;
  const again = await prepare({ action: 'set-run-limits', limits: { total: 9, perDevice: 2 } });
  assert.ok('commit' in again);
  h.state.held = true;
  await assert.rejects(again.commit(() => {}), changed);
  h.state.held = false;
  const saved = await prepare({ action: 'set-run-limits', limits: { total: 9, perDevice: 2 } });
  assert.ok('commit' in saved);
  const value = await saved.commit(() => {}) as { value: { total: number }; usage: unknown };
  assert.equal(value.value.total, 9);
  assert.deepEqual(value.usage, h.state.counts);
});

test('the default account is the desktop party file of the current owner and is empty while the account boundary is pending', async t => {
  const h = harness(t);
  const account = hostPartyUsageAccount();
  assert.ok(account);
  const store = currentProviderPartyUsageStore();
  store.record({ kind: 'local' }, { kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [{ model: 'gpt', turns: 1, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  await store.flush();
  assert.equal(fs.existsSync(account.file), true);
  const writes = createHostPartyUsageGrant({ share: h.authority, sources: h.sources, authority: createShareWriteAuthority }).writes(h.writer);
  assert.ok(account.file.startsWith(h.dir + path.sep));
  const release = beginAppSessionBoundary();
  try {
    assert.equal(hostPartyUsageAccount(), null);
    await assert.rejects(writes.transact(account.file, async () => 1), changed);
  } finally {
    release();
  }
});

test('an ordinary signed-in account with no share lifecycle or relay keeps booking its own usage, usage from its own devices, its group usage and same-account group reports, and the owner limit counts it', async t => {
  const h = harness(t);
  h.state.connected = false;
  const bundle = h.attribution.policy!;
  const local = createHostProviderShareLocalPolicy({ ...bundle.policy, captureOwner: () => () => undefined, assertCurrent() {} });
  const prepared = await local(registration, 'set-owner-token-limit')!.prepare({ action: 'set-owner-token-limit', providerId: engine, tokenLimit: limit }, scope);
  if ('commit' in prepared) await prepared.commit(() => {});
  const recorder = h.attribution.session();
  recorder.record(session('engine-1'), done(90));
  h.bindings.set('group-1', { providerId: 'openai', memberKey: 'device:host-1:openai', groupDeviceId: 'owner-pc', at: 1 });
  recorder.record(session('group-1'), done(40));
  await recorder.settled();
  assert.deepEqual(h.failures, []);
  assert.deepEqual(party(h.rows()).map(row => [row[0], row[1], row[3], row[4]]), [
    ['local', null, engine, 90], ['local', null, 'openai', 40], ['group', 'owner-pc', 'openai', 40],
  ]);
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 100);
  const usageOf = (tokens: number) => ({ kind: 'codex', providerId: engine, memberKey: 'local', samples: [{ model: 'gpt', turns: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  await h.attribution.party.captureDevice('phone-1', 'device').record('phone-1', usageOf(10));
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 110);
  await assert.rejects(h.attribution.party.captureDevice('relay-1', 'relay').record('relay-1', usageOf(20)), changed);
  const reported = { day: '2026-12-20', providerId: 'openai', memberKey: 'device:member-pc:openai', kind: 'codex', model: 'gpt', turns: 1,
    inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: 0 };
  assert.equal(await h.attribution.party.acceptReport('member-pc', { seq: 1, sinceDay: null, rows: [reported] }, () => {}), true);
  assert.deepEqual(party(h.rows()).filter(row => row[0] === 'reported'), [['reported', 'member-pc', 'device:member-pc:openai', 'openai', 300, 1]]);
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 110);
  const inbound: ProviderGroupInboundSources['acceptReportedUsage'] = h.attribution.party.acceptReport;
  void inbound;
  // @ts-expect-error a report only counts once it is on disk, so it cannot fill the desktop fire-and-forget void slot
  const replace: ProviderGroupRemoteHandlerDeps['replaceReportedUsage'] = h.attribution.party.acceptReport;
  void replace;
  h.state.connected = true;
  await h.attribution.party.captureDevice('relay-1', 'relay').record('relay-1', usageOf(20));
  assert.deepEqual(party(h.rows()).filter(row => row[0] === 'device' || row[0] === 'relay').map(row => [row[0], row[1], row[4]]),
    [['device', 'phone-1', 10], ['relay', 'relay-1', 20]]);
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 110);
});

test('a local profile with no cloud sign-in keeps booking its own usage and usage from its own devices and stops reading it during a hold, while relayed guest usage and a signed-out profile stay refused', async t => {
  const h = harness(t);
  h.state.authenticated = false;
  commitVolatileAppSession('local', null, true);
  const recorder = h.attribution.session();
  recorder.record(session('local-1'), done(100));
  await recorder.settled();
  assert.deepEqual(h.failures, []);
  const usageOf = (tokens: number) => ({ kind: 'codex', providerId: 'openai', memberKey: 'local', samples: [{ model: 'gpt', turns: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  await h.attribution.party.captureDevice('phone-1', 'device').record('phone-1', usageOf(10));
  await assert.rejects(h.attribution.party.captureDevice('relay-1', 'relay').record('relay-1', usageOf(20)), changed);
  assert.deepEqual(party(h.rows()).map(row => [row[0], row[1], row[4]]), [['local', null, 100], ['device', 'phone-1', 10]]);
  h.state.held = true;
  assert.throws(() => h.attribution.party.views.partyUsage().groupOwners(), changed);
  h.state.held = false;
  const before = fs.readFileSync(h.fileOf(), 'utf8');
  commitVolatileAppSession('signed-out', null, true);
  recorder.record(session('local-2'), done(5, 'e2'));
  await recorder.settled();
  assert.equal(h.failures.length, 1);
  assert.equal((h.failures[0] as { code?: string }).code, 'PRECONDITION_FAILED');
  await assert.rejects(h.attribution.party.captureDevice('phone-1', 'device').record('phone-1', usageOf(1)), changed);
  assert.equal(fs.readFileSync(h.fileOf(), 'utf8'), before);
});

test('a share guest run is booked once as member usage on the share ledger and never as party usage, while runs for devices on this account and for relayed guests stay with the device that ran them', async t => {
  const h = harness(t);
  const bundle = h.attribution.policy!;
  const local = createHostProviderShareLocalPolicy({ ...bundle.policy, captureOwner: () => () => undefined, assertCurrent() {} });
  const prepared = await local(registration, 'set-owner-token-limit')!.prepare({ action: 'set-owner-token-limit', providerId: engine, tokenLimit: limit }, scope);
  if ('commit' in prepared) await prepared.commit(() => {});
  const run = (tokens: number) => ({ kind: 'codex', providerId: engine, memberKey: 'local',
    samples: [{ model: 'gpt', turns: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  const guestRun = (tokens: number) => h.ledger.transact(async store => { store.record('s1', 'm1', run(tokens)); await store.flush(); });
  const members = () => h.attribution.insights().usage.memberTokenSnapshot(new Set(['s1']), engine, 'm1').models;
  const ran = () => party(h.rows()).map(row => [row[0], row[1], row[4]]);
  await h.ledger.withWriter(async writable => {
    await h.ledger.openUsage(writable).reconcileMemberGenerations('global:owner-u1', SELF, [{ shareId: 's1', members: [{ memberId: 'm1', joinedAt: '2026-12-01T00:00:00.000Z' }] }]);
  });
  await guestRun(30);
  const guest = providerShareGuestPeer('s1', 'm1', 'guest-pc');
  for (const via of ['device', 'relay'] as const) assert.throws(() => h.attribution.party.captureDevice(guest, via), { code: 'PERMISSION_DENIED' }, via);
  await h.attribution.party.captureDevice('phone-1', 'device').record('phone-1', run(10));
  await h.attribution.party.captureDevice('relay-1', 'relay').record('relay-1', run(20));
  assert.deepEqual(members(), [{ model: 'gpt', tokens: 30 }]);
  assert.deepEqual(ran(), [['device', 'phone-1', 10], ['relay', 'relay-1', 20]]);
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 10);

  h.state.connected = false;
  await assert.rejects(guestRun(5), changed);
  await assert.rejects(h.attribution.party.captureDevice('relay-1', 'relay').record('relay-1', run(5)), changed);
  await h.attribution.party.captureDevice('phone-1', 'device').record('phone-1', run(5));
  h.state.connected = true;
  await h.ledger.preload();
  assert.deepEqual(members(), [{ model: 'gpt', tokens: 30 }]);
  assert.deepEqual(ran(), [['device', 'phone-1', 15], ['relay', 'relay-1', 20]]);
  assert.equal(bundle.execution.readOwnerTokenLimitStatus(engine).usedTokens, 15);
});

test('the attribution shell stays dormant, and besides it only the live usage recorder can write the party file', () => {
  const typed = (attribution: HostShareAttribution) => {
    const owner: NonNullable<HostProviderShareOwnerStateDeps['partyUsage']> = attribution.ownerState.partyUsage;
    const insights: Pick<HostShareInsightsSources, 'usage' | 'partyUsage'> = attribution.insights();
    const command: Pick<HostProviderShareCommandDeps, 'policy' | 'quota'> | undefined = attribution.policy;
    return [owner, insights, command];
  };
  void typed;
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support'));
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const users = files.filter(file =>
    /['"/](?:provider-share-attribution|providerSharePartyUsageCore|providerSharePartyGrantCore)(?:\.[jt]s)?['"]|\b(?:createHostShareAttribution|createHostPartyUsageGrant|createSharePartyUsage|createSharePartyGrant)\b/.test(read(file)));
  assert.deepEqual(users.sort(), ['agent/wave4/providerSharePartyGrantCore.ts', 'agent/wave4/providerSharePartyUsageCore.ts', 'assembly/provider-share-activation.ts', 'assembly/provider-share-attribution.ts', 'assembly/provider-share-local-ports.ts'].map(file => path.normalize(file)));
  assert.deepEqual(read(path.join('assembly', 'provider-share-local-ports.ts')).split('\n').map(line => line.trim())
    .filter(line => /provider-share-attribution|createHostShareAttribution|createHostPartyUsageGrant|providerSharePartyUsageCore|createSharePartyUsage|providerSharePartyGrantCore|createSharePartyGrant/.test(line)), [
    "import { createHostShareAttribution, type HostShareAttributionDeps, type HostShareAttributionPolicyInputs } from './provider-share-attribution.js';",
    "let attributed: { policy: NonNullable<ReturnType<typeof createHostShareAttribution>['policy']>; authority: SharePolicyAuthority } | null = null;",
    'const created = createHostShareAttribution({ ...base, ...input, policy: policyInputs(authority) });',
  ]);
  const writers = files.filter(file =>
    /createProviderPartyUsageStore|flushProviderPartyUsage|\.replaceReported\(|currentProviderPartyUsageStore\(\)\.(?:record|replaceReported|flush)/.test(read(file)));
  assert.deepEqual(writers.sort(), ['agent/provider-party-usage.ts', 'agent/wave4/providerSharePartyUsageCore.ts', 'assembly/provider-share-attribution.ts'].map(file => path.normalize(file)));
  for (const file of users) assert.doesNotMatch(read(file), /\bset(?:Timeout|Interval)\(|registerHostIpc|onEvent\(/);
});
