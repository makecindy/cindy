import '../boot-settings.js';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { currentProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { DEFAULT_REMOTE_AGENT_LIMITS } from '../../../desktop/src/shared/remoteAgentLimits.js';
import { createHostSharePolicyInputs, type HostSharePolicyInputs } from './provider-share-policy-inputs.js';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostProviderShareCommand, type HostProviderShareCommandDeps } from './provider-share-command.js';
import { createSharePolicyInputs } from '../agent/wave4/providerSharePolicyInputsCore.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { memberTokenLimitStatus } from '../../../desktop/src/main/device-link/providerShareBudgetCalculation.js';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.js';
import { createHostProviderShareLocalPolicy } from './provider-share-local-policy.js';

const engine = 'acp-plugin:sample-plugin:sample';
const limit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 5000 } as const;
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };

function stores() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-policy-inputs-'));
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  const file = path.join(root, 'remote-model-access.json');
  const remoteModelAccess = createRemoteModelAccessStore({ filePath: () => file, scopeKey: () => 'owner-a' });
  const party = createProviderPartyUsageStore(path.join(root, 'party.json'));
  return { file, remoteModelAccess, party, root, cleanup };
}

test('owner command reads personal usage and sets a limit only inside commit', async t => {
  const { remoteModelAccess, party, file, cleanup } = stores();
  t.after(cleanup);
  party.record({ kind: 'local' }, { providerId: engine, kind: 'plugin', memberKey: 'a',
    samples: [{ model: 'm1', turns: 1, inputTokens: 4900, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
  await party.flush();
  const saved: string[] = [];
  const policy = createHostProviderShareLocalPolicy({
    remoteModelAccess,
    pluginEngines: () => [{ providerId: engine, name: 'Sample', models: [] }],
    captureOwner: () => () => undefined,
    assertCurrent() {},
    afterSaved: async change => { saved.push(change.providerId); },
    owner: {
      requireRunning() {},
      async refreshHost() {},
      async preloadUsage() {},
      readStatus: provider => memberTokenLimitStatus(party.tokenSnapshot(provider, 30), remoteModelAccess.read(provider).ownerTokenLimit),
    },
  });
  const prepare = (action: string) => policy(registration, action)!.prepare({ action, providerId: engine, tokenLimit: limit }, scope);
  const write = await prepare('set-owner-token-limit');
  assert.ok('commit' in write);
  assert.equal(fs.existsSync(file), false);
  const view = await write.commit(() => undefined);
  assert.deepEqual(view, { version: 1, providerName: 'Sample', tokenLimit: limit, status: memberTokenLimitStatus(party.tokenSnapshot(engine, 30), limit) });
  assert.deepEqual(await prepare('get-owner-token-limit'), { result: view });
  assert.deepEqual(saved, [engine]);
});

function sample(providerId: string, inputTokens: number, model = 'm1', cacheReadTokens = 0) {
  return { kind: 'chat', providerId, memberKey: 'account-a',
    samples: [{ model, turns: 1, inputTokens, outputTokens: 0, cacheReadTokens, cacheCreateTokens: 0, sdkCostUsd: 0 }] };
}

const provider = { id: 'openai', connected: true, name: 'OpenAI',
  models: { chat: [{ id: 'm1', name: 'First' }, { id: 'm2', name: 'Second' }] } } as unknown as ProviderView;
const unavailable = { code: 'PRECONDITION_FAILED' };
const guest = { providerId: 'openai', memberId: 'guest' };
const ownerWrite = { action: 'set-owner-token-limit', providerId: engine, tokenLimit: limit };
const memberWrite = { ...guest, action: 'set-member-token-limit', tokenLimit: limit };
const rangeWrite = { ...guest, action: 'set-model-access', models: ['m1'] };
const runWrite = { action: 'set-run-limits', limits: { total: 50, perDevice: 4 } };
const noNetwork = async (): Promise<never> => { throw new Error('unexpected quota read'); };

function latch() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { release, waiting };
}

let sequence = 0;
function fixture(t: TestContext) {
  const { root, file, cleanup } = stores();
  configureUserDataDir(root);
  const key = 'share-policy-' + ++sequence;
  commitVolatileAppSession('cloud', key, true);
  const party = currentProviderPartyUsageStore();
  const usage = createProviderShareUsageStore(path.join(root, 'share-usage.json'));
  t.after(async () => { await Promise.all([party.flush(), usage.flush()]); cleanup(); });
  const events: string[] = [];
  const state = {
    key, grant: 1, held: false, revoked: false, running: true, complete: true,
    member: true, joined: 1, metered: true, ownerReady: true, modelReady: true,
    activeHost: true, counts: { total: 5, devices: 2, largestDevice: 3 },
    beforeSave: async () => {}, refresh: async () => {}, list: async () => {}, revalidate: async () => {},
  };
  const remoteModelAccess = createRemoteModelAccessStore({
    filePath: () => file, scopeKey: () => state.key,
    async withMutation(_providerId, work) { await state.beforeSave(); return work(); },
  });
  const has = (id: string, memberId: string) =>
    id === 'openai' && memberId === 'guest' && state.member && state.complete;
  const lifecycle = {
    runtimeKey: () => state.key,
    complete: () => state.complete ? [{
      shareId: 's1', providerId: 'openai', providerLabel: 'Owner label', hostDeviceId: 'host-a',
      createdAt: '2026-12-01T00:00:00Z', requests: [],
      members: state.member ? [{
        memberId: 'guest', joinedAt: String(state.joined), status: 'active' as const,
        displayName: 'Guest', region: 'global' as const, avatarUrl: null,
      }] : [],
    }] : null,
    async refresh(reason?: string) { assert.equal(reason, 'management'); await state.refresh(); },
    memberExists: has,
    captureMemberWrite(memberId: string, providerId: string) {
      const joined = state.joined;
      return () => {
        if (joined !== state.joined || !has(providerId, memberId)) throw new Error('member changed');
      };
    },
  };
  const host = { limitUsage: () => state.counts };
  const inputs: HostSharePolicyInputs = {
    capture() {
      const grant = state.grant;
      return { scope: state.key, check() {
        if (state.held || state.revoked || grant !== state.grant) throw new Error('scope expired');
      } };
    },
    lifecycle: () => state.running ? lifecycle : null,
    remoteModelAccess,
    partyUsageReady: value => state.ownerReady && value === party,
    memberUsage: () => state.metered ? usage : null,
    runHost: () => state.activeHost ? host : null,
    providers: {
      async listProviders(options) {
        assert.deepEqual(options, { allowSideEffects: false });
        await state.list();
        return [provider];
      },
    },
    pluginEngines: () => [{ providerId: engine, name: 'Engine', models: [{ id: 'm1' }] }],
    modelAvailable: () => state.modelReady,
    async revalidateRemoteModelAccess(check) { await state.revalidate(); check(); events.push('revalidate'); },
    ownedChanged() { events.push('owned'); },
    catalogChanged(id) { events.push('catalog:' + id); },
    providerChanged() { events.push('provider'); },
    prepareLogin: async () => {},
    subscriptionLogin: () => null,
    subscriptionUsage: () => undefined,
    standaloneLogin: () => 'not-applicable',
    accountKind: () => 'org',
    deviceLinkApiBaseUrl: () => 'device',
    modelAccessApiBaseUrl: () => 'model',
    quotaGeneration: () => state.grant,
    usageService: { readClaudeSubscription: noNetwork, readXaiSubscription: noNetwork, readCodexRateLimits: noNetwork },
    serverApi: noNetwork,
    enterpriseQuota: { readSnapshot: () => null, readQuotaClear: () => null, triggerRefresh: noNetwork },
  };
  const bundle = createHostSharePolicyInputs(inputs) satisfies Pick<HostProviderShareCommandDeps, 'policy' | 'quota'>;
  const makePolicy = (policy: typeof bundle.policy) => createHostProviderShareLocalPolicy({
    ...policy, captureOwner: () => inputs.capture().check, assertCurrent: () => inputs.capture().check(),
  });
  const policy = makePolicy(bundle.policy);
  const prepare = (raw: { action: string } & Record<string, unknown>) => policy(registration, raw.action)!.prepare(raw, scope);
  const send = async (raw: Parameters<typeof prepare>[0]) => {
    const result = await prepare(raw);
    return 'commit' in result ? result.commit(() => {}) : result.result;
  };
  return { inputs, state, root, party, usage, events, file, remoteModelAccess, prepare, send, makePolicy, ...bundle };
}

test('the owner window includes local and own devices only and enforces the inclusive cutoff', async t => {
  const f = fixture(t);
  f.party.record({ kind: 'local' }, sample(engine, 3200));
  f.party.record({ kind: 'device', deviceId: 'tablet' }, sample(engine, 1799, 'm2'));
  f.party.record({ kind: 'relay', deviceId: 'relay' }, sample(engine, 10000));
  f.party.record({ kind: 'group', deviceId: 'group' }, sample(engine, 20000));
  f.party.record({ kind: 'local' }, sample('openai', 5000));
  await f.party.flush();
  const result = await f.send(ownerWrite);
  const status = f.execution.readOwnerTokenLimitStatus(engine);
  assert.equal(status.usedTokens, 4999);
  assert.deepEqual(result, { version: 1, providerName: 'Engine', tokenLimit: limit, status });
  assert.equal(f.execution.ownerTokenLimitAllows(engine), true);
  const dispatch = f.execution.captureOwnerExecution(engine);
  f.party.record({ kind: 'device', deviceId: 'phone' }, sample(engine, 1));
  assert.equal(f.execution.ownerTokenLimitAllows(engine), false);
  assert.throws(dispatch, { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' });
  assert.throws(() => f.execution.assertOwnerTokenLimit(engine), { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' });
  assert.deepEqual(f.events, ['revalidate', 'owned', 'catalog:' + engine]);
  await f.send({ ...ownerWrite, tokenLimit: { ...limit, enabled: false } });
  assert.equal(f.execution.ownerTokenLimitAllows(engine), true);
  assert.equal(f.execution.readOwnerTokenLimitStatus(engine).wouldBlock, true);
  await f.send({ ...ownerWrite, tokenLimit: null });
  assert.equal(f.remoteModelAccess.read(engine).ownerTokenLimit, null);
  assert.equal(f.execution.readOwnerTokenLimitStatus(engine).limitTokens, null);
});

test('the active party store defines cache accounting and rolling date boundaries', async t => {
  const f = fixture(t);
  const now = new Date(2026, 11, 23, 12).getTime();
  let day = now;
  const store = createProviderPartyUsageStore(f.file + '.history', { now: () => day });
  for (const days of [45, 30, 29, 0]) {
    day = now - days * 86_400_000;
    store.record({ kind: 'local' }, sample('openai', days + 1, 'm1', 300));
  }
  await store.flush();
  const { execution } = createSharePolicyInputs({ ...f.inputs, partyUsage: () => store });
  const result = execution.readOwnerTokenLimitStatus('openai');
  assert.deepEqual(result, memberTokenLimitStatus(store.tokenSnapshot('openai', 30), null));
  const updated = { tokenSnapshot(providerId: string, days: number) {
    assert.deepEqual([providerId, days], ['openai', 30]);
    return { available: true, models: [{ model: 'm1', tokens: 31 }], windowStart: '2026-11-24',
      windowEnd: '2026-12-23', nextWindowAt: now + 43_200_000 };
  } };
  const future = createSharePolicyInputs({ ...f.inputs, partyUsage: () => updated });
  assert.equal(future.execution.readOwnerTokenLimitStatus('openai').usedTokens, 31);
});

test('unknown owner data never becomes a free execution even without a configured limit', async t => {
  const f = fixture(t);
  const dispatch = f.execution.captureOwnerExecution(engine);
  f.state.ownerReady = false;
  assert.throws(dispatch, unavailable);
  assert.equal(f.execution.ownerTokenLimitAllows(engine), false);
  await assert.rejects(f.send(ownerWrite), unavailable);
  await assert.rejects(f.send({ ...ownerWrite, action: 'get-owner-token-limit' }), unavailable);
  assert.equal(fs.existsSync(f.file), false);
  f.state.ownerReady = true;
  assert.equal(f.execution.ownerTokenLimitAllows('../bad'), false);
  const empty = f.party.tokenSnapshot(engine, 30);
  for (const value of [{ ...empty, available: false }, { ...empty, models: [{ model: 'm1', tokens: -1 }] },
    { ...empty, models: [{ model: 'm1', tokens: Number.MAX_SAFE_INTEGER }, { model: 'm2', tokens: 1 }] }]) {
    const store = { tokenSnapshot: () => value };
    const bad = createSharePolicyInputs({ ...f.inputs, partyUsage: () => store });
    assert.equal(bad.execution.ownerTokenLimitAllows(engine), false);
    const prepared = await f.makePolicy(bad.policy)(registration, ownerWrite.action)!.prepare(ownerWrite, scope);
    assert.ok('commit' in prepared);
    await assert.rejects(prepared.commit(() => {}), unavailable);
  }
  assert.equal(fs.existsSync(f.file), false);
});

test('parsing rejects malformed commands before the authority or usage lookup', async t => {
  const f = fixture(t);
  f.state.running = false;
  for (const raw of [
    { ...ownerWrite, providerId: '../x' }, { ...ownerWrite, tokenLimit: { ...limit, maxTokens: 0 } },
    { ...ownerWrite, tokenLimit: { ...limit, maxTokens: Number.NaN } }, { ...ownerWrite, tokenLimit: undefined },
    { ...memberWrite, memberId: '' }, { ...rangeWrite, models: [123] }, { ...runWrite, limits: { total: -1 } },
  ]) await assert.rejects(f.send(raw), { code: 'INVALID_PARAMS' });
  assert.equal(fs.existsSync(f.file), false);
});

test('real member history is scoped to this share, member, provider and input/output tokens', async t => {
  const f = fixture(t);
  f.usage.record('s1', 'guest', sample('openai', 4800, 'm1', 9000));
  f.usage.record('s1', 'guest', sample('openai', 200, 'm2'));
  f.usage.record('s2', 'guest', sample('openai', 9000));
  f.usage.record('s1', 'other', sample('openai', 9000));
  f.usage.record('s1', 'guest', sample('anthropic', 9000));
  await f.usage.flush();
  const view = await f.send(memberWrite) as { status: { blocked: boolean; usedTokens: number } };
  assert.equal(view.status.usedTokens, 5000);
  assert.equal(view.status.blocked, true);
  assert.deepEqual(await f.send({ ...guest, action: 'get-member-token-limit' }), view);
  assert.deepEqual(f.events, ['revalidate', 'owned', 'provider']);
  assert.equal(f.execution.readOwnerTokenLimitStatus('openai').usedTokens, 0);
  const budget = { basis: 'member-input-output-7d', enabled: true, recommendedModel: 'm2',
    rules: [{ id: 'first', maxPercent: 50, models: ['m1'] }] };
  const write = await f.prepare({ ...rangeWrite, models: ['m1', 'm2'], memberBudget: budget });
  assert.ok('commit' in write);
  budget.rules[0]!.models[0] = 'changed';
  const saved = await write.commit(() => {}) as { budgetStatus: { recommendedModel: string; rules: { blocked: boolean }[] } };
  assert.equal(saved.budgetStatus.rules[0]!.blocked, true);
  assert.equal(saved.budgetStatus.recommendedModel, 'm2');
  assert.deepEqual(await f.send({ ...guest, action: 'get-model-access' }), saved);
  f.state.modelReady = false;
  const disabled = await f.send({ ...guest, action: 'get-model-access' }) as typeof saved;
  assert.equal(disabled.budgetStatus.recommendedModel, null);
  await f.send({ ...ownerWrite, providerId: 'openai' });
  const record = f.remoteModelAccess.read('openai', 'guest');
  assert.deepEqual(record.ownerTokenLimit, limit);
  assert.deepEqual(record.memberTokenLimit, limit);
  assert.deepEqual(record.models, ['m1', 'm2']);
  assert.deepEqual(record.memberBudget?.rules[0]?.models, ['m1']);
  await f.send({ ...memberWrite, tokenLimit: null });
  assert.equal(f.remoteModelAccess.read('openai', 'guest').memberTokenLimit, null);
  assert.deepEqual(f.remoteModelAccess.read('openai').ownerTokenLimit, limit);
});

test('the existing owner-scoped run limit store supports read, patch and reset with live counts', async t => {
  const f = fixture(t);
  const read = { action: 'get-run-limits' };
  const initial = await f.send(read) as { value: typeof DEFAULT_REMOTE_AGENT_LIMITS; usage: typeof f.state.counts };
  assert.deepEqual(initial.value, DEFAULT_REMOTE_AGENT_LIMITS);
  assert.deepEqual(initial.usage, f.state.counts);
  const saved = await f.send(runWrite) as typeof initial;
  assert.equal(saved.value.total, 50);
  assert.equal(saved.value.perDevice, 4);
  assert.deepEqual((await f.send(read) as typeof initial).value, saved.value);
  const reset = await f.prepare({ action: 'reset-run-limits' });
  assert.ok('commit' in reset);
  f.state.activeHost = false;
  await assert.rejects(reset.commit(() => {}), unavailable);
  await assert.rejects(f.send(read), unavailable);
  f.state.activeHost = true;
  assert.equal((await f.send(read) as typeof initial).value.total, 50);
  assert.deepEqual((await f.send({ action: 'reset-run-limits' }) as typeof initial).value, initial.value);
  f.state.counts.total = -1;
  await assert.rejects(f.send(runWrite), unavailable);
});

for (const [name, invalidate] of [
  ['hold', (f: ReturnType<typeof fixture>) => { f.state.held = true; }],
  ['lease revoked', (f: ReturnType<typeof fixture>) => { f.state.revoked = true; }],
  ['policy replaced', (f: ReturnType<typeof fixture>) => { f.state.grant++; }],
  ['same owner restart', (f: ReturnType<typeof fixture>) => { f.state.key += ':2'; }],
  ['runtime stopped', (f: ReturnType<typeof fixture>) => { f.state.running = false; }],
] as const) {
  test(name + ' invalidates all prepared writes and the captured dispatch', async t => {
    const f = fixture(t);
    const dispatch = f.execution.captureOwnerExecution(engine);
    const commands = [ownerWrite, memberWrite, rangeWrite, runWrite, { action: 'reset-run-limits' }];
    const writes = await Promise.all(commands.map(command => f.prepare(command)));
    invalidate(f);
    for (const write of writes) {
      assert.ok('commit' in write);
      await assert.rejects(write.commit(() => {}), /scope expired|unavailable/);
    }
    assert.throws(dispatch, /scope expired|unavailable/);
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(f.events, []);
  });
}

for (const [name, command, invalidate] of [
  ['owner usage removed', ownerWrite, (f: ReturnType<typeof fixture>) => { f.state.ownerReady = false; }],
  ['member usage removed', memberWrite, (f: ReturnType<typeof fixture>) => { f.state.metered = false; }],
  ['owner lease lost', ownerWrite, (f: ReturnType<typeof fixture>) => { f.state.revoked = true; }],
  ['hold', rangeWrite, (f: ReturnType<typeof fixture>) => { f.state.held = true; }],
  ['member removed', rangeWrite, (f: ReturnType<typeof fixture>) => { f.state.member = false; }],
  ['member rejoined', memberWrite, (f: ReturnType<typeof fixture>) => { f.state.joined++; }],
  ['generation replaced', rangeWrite, (f: ReturnType<typeof fixture>) => { f.state.grant++; }],
] as const) {
  test('the store rechecks before updating while queued: ' + name, async t => {
    const f = fixture(t);
    await f.send({ ...ownerWrite, tokenLimit: { ...limit, maxTokens: 12 } });
    const before = fs.readFileSync(f.file, 'utf8');
    const saved = [...f.events];
    const entered = latch(), release = latch();
    f.state.beforeSave = () => { entered.release(); return release.waiting; };
    const pending = f.send(command);
    await entered.waiting;
    invalidate(f);
    release.release();
    await assert.rejects(pending, /scope expired|unavailable|member changed/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
    assert.deepEqual(f.events, saved);
  });
}

test('revocation while refreshing cannot bind a command to a rejoined member', async t => {
  const f = fixture(t);
  f.state.refresh = async () => { f.state.joined++; };
  await assert.rejects(f.send(memberWrite), /member changed/);
  await assert.rejects(f.send(rangeWrite), /member changed/);
  assert.equal(fs.existsSync(f.file), false);
});

test('revocation while resolving the provider name suppresses both member reads', async t => {
  const f = fixture(t);
  f.state.list = async () => { f.state.joined++; };
  for (const action of ['get-member-token-limit', 'get-model-access']) {
    await assert.rejects(f.send({ ...guest, action }), /member changed/);
  }
  assert.deepEqual(f.events, []);
});

test('losing the active owner while resolving the provider prevents a stale read or save', async t => {
  const f = fixture(t);
  f.state.list = async () => { f.state.key += ':replaced'; };
  for (const action of ['get-owner-token-limit', 'set-owner-token-limit']) {
    await assert.rejects(f.send({ ...ownerWrite, providerId: 'openai', action }), unavailable);
  }
  assert.equal(fs.existsSync(f.file), false);
});

test('a partial roster is never treated as a successful management refresh', async t => {
  const f = fixture(t);
  f.state.refresh = async () => { f.state.complete = false; };
  await assert.rejects(f.send(ownerWrite), unavailable);
  f.state.complete = true;
  await assert.rejects(f.send(memberWrite), unavailable);
  assert.deepEqual(f.events, []);
  assert.equal(fs.existsSync(f.file), false);
});

test('failed policy reads do not turn a malformed file into an unrestricted account', async t => {
  const f = fixture(t);
  await fs.promises.writeFile(f.file, '{', { flag: 'wx' });
  assert.equal(f.execution.ownerTokenLimitAllows(engine), false);
  await assert.rejects(f.send(ownerWrite), unavailable);
  await assert.rejects(f.send(memberWrite), unavailable);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
});

test('a limit change between route selection and dispatch is visible without restarting', async t => {
  const f = fixture(t);
  f.party.record({ kind: 'local' }, sample(engine, 8000));
  const dispatch = f.execution.captureOwnerExecution(engine);
  await f.send(ownerWrite);
  assert.throws(dispatch, { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' });
  await f.send({ ...ownerWrite, tokenLimit: null });
  assert.doesNotThrow(f.execution.captureOwnerExecution(engine));
});

test('publication after a durable write cannot cross into the next owner', async t => {
  const f = fixture(t);
  f.state.revalidate = async () => { f.state.grant++; };
  await assert.rejects(f.send(ownerWrite), /scope expired/);
  assert.deepEqual(f.remoteModelAccess.read(engine).ownerTokenLimit, limit);
  assert.deepEqual(f.events, []);
});

test('independent model and token updates merge without replacing another setting', async t => {
  const f = fixture(t);
  await Promise.all([f.send(memberWrite), f.send(rangeWrite), f.send({ ...ownerWrite, providerId: 'openai' })]);
  const persisted = createRemoteModelAccessStore({ filePath: () => f.file, scopeKey: () => f.state.key });
  const row = persisted.read('openai', 'guest');
  assert.deepEqual(row.models, ['m1']);
  assert.deepEqual(row.memberTokenLimit, limit);
  assert.deepEqual(row.ownerTokenLimit, limit);
  assert.equal(f.events.filter(e => e === 'owned').length, 3);
});

test('a failed member snapshot refuses an update even when the configured budget was empty', async t => {
  const f = fixture(t);
  const store = {
    async preload() {},
    memberTokenSnapshot: () => ({
      available: false, windowStart: '2026-12-01', windowEnd: '2026-12-23', nextWindowAt: 1, models: [],
    }),
  };
  const invalid = createSharePolicyInputs({ ...f.inputs, partyUsage: () => f.party, memberUsage: () => store });
  const policy = f.makePolicy(invalid.policy);
  for (const command of [memberWrite, rangeWrite]) {
    await assert.rejects(policy(registration, command.action)!.prepare(command, scope), unavailable);
  }
  assert.equal(fs.existsSync(f.file), false);
});

test('request cancellation during the owner store lock keeps the file absent', async t => {
  const f = fixture(t);
  let cancelled = false;
  f.state.beforeSave = async () => { cancelled = true; };
  const write = await f.prepare(ownerWrite);
  assert.ok('commit' in write);
  await assert.rejects(write.commit(() => { if (cancelled) throw new Error('cancelled'); }), /cancelled/);
  assert.equal(fs.existsSync(f.file), false);
});

test('run-limit store invokes a live usage check inside the write guard', async t => {
  const f = fixture(t);
  const host = f.inputs.runHost()!;
  let available = true;
  host.limitUsage = () => {
    if (!available) throw new Error('run host stopped');
    return f.state.counts;
  };
  const write = await f.prepare(runWrite);
  assert.ok('commit' in write);
  let calls = 0;
  await assert.rejects(write.commit(() => { if (++calls === 1) queueMicrotask(() => { available = false; }); }), /run host stopped/);
  available = true;
  const current = await f.send({ action: 'get-run-limits' }) as { value: typeof DEFAULT_REMOTE_AGENT_LIMITS };
  assert.deepEqual(current.value, DEFAULT_REMOTE_AGENT_LIMITS);
});

test('the dormant assembly reuses the command lifecycle and its lease for all ten actions', async t => {
  const f = fixture(t);
  const deviceId = 'private-device', owner = f.state.key;
  const joinedAt = '2026-12-01T00:00:00Z';
  const owned = { shareId: 's1', providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: deviceId,
    createdAt: joinedAt, members: [{ memberId: 'guest', displayName: 'Guest', status: 'active', avatarUrl: null,
      region: 'global', joinedAt }], requests: [] };
  const paths: string[] = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, admit?: () => void) => {
    admit?.();
    assert.equal(request.method ?? 'GET', 'GET');
    const path = new URL(url).pathname;
    paths.push(path);
    if (path.endsWith('/received')) return Response.json({ shares: [] });
    if (path.endsWith('/provider-shares')) return Response.json({ shares: [owned] });
    throw new Error('Unexpected request');
  });
  const serverApi = createHostServerApi({
    token: () => 'synthetic-policy-test', refresh: async () => false, invalidate: async () => {}, locale: () => 'en',
  });
  const lease = { profile: 'test', assertCurrent() { if (f.state.revoked) throw new Error('lease lost'); } };
  const relayListeners = new Set<() => void>();
  let command: ReturnType<typeof createHostProviderShareCommand>;
  const bundle = createHostSharePolicyInputs({
    ...f.inputs, serverApi,
    lifecycle: () => command.lifecycle,
    capture: () => command.authority.capture(),
    providers: { listProviders: async () => [provider, { ...provider, id: 'xd', auth: { method: 'apiKey' } } as ProviderView] },
    enterpriseQuota: { triggerRefresh: async () => {}, readQuotaClear: () => null,
      readSnapshot: () => ({ fetchedAt: Date.now(), maxBudget: 100, spend: 20, currency: 'USD', todaySpend: null }) },
  });
  command = createHostProviderShareCommand({
    policy: bundle.policy, quota: bundle.quota,
    authority: { lease: () => lease, leaseProfile: () => 'test' },
    relay: {
      online: () => true,
      onChanged(listener) { relayListeners.add(listener); return () => { relayListeners.delete(listener); }; },
    },
    lifecycle: {
      userDataDir: f.root, connected: () => true,
      effects: {
        activeControllers: () => [], async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {}, async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); }, async reconcileLinked(_roster, check) { check(); },
        async withWriter(work) { await work(() => {}); },
      },
      onBoundary: () => () => {}, onMembershipChange: () => () => {},
      lists: {
        serverApi, endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
        ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp, shareOwnerKey: () => 'cloud:' + owner,
        authRealm: () => 'global', isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => f.state.held,
        encryptedSharing: () => false, sharingPolicyGeneration: () => f.state.grant,
      },
      owned: { selfDeviceId: () => deviceId, remoteControlEnabled: () => true, providerRemote: () => true,
        profileHoldGeneration: () => 0 },
      directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
    },
  });
  async function prepare(raw: { action: string } & Record<string, unknown>) {
    const port = command.local(registration, raw.action);
    assert.ok(port);
    port.assertCurrent();
    return port.prepare(raw, scope);
  }
  async function send(raw: Parameters<typeof prepare>[0]) {
    const result = await prepare(raw);
    return 'commit' in result ? result.commit(() => {}) : result.result;
  }
  try {
    assert.equal(relayListeners.size, 1);
    assert.equal(bundle.execution.ownerTokenLimitAllows('openai'), false);
    await command.start();
    assert.equal(command.reconnect.open(), true);
    assert.deepEqual(command.lifecycle.complete()?.map(row => row.shareId), ['s1']);
    for (const write of [ownerWrite, memberWrite, rangeWrite, runWrite]) {
      const saved = await send(write);
      const read = await send({ ...write, action: write.action.replace('set-', 'get-') });
      assert.deepEqual(read, saved);
    }
    const quota = await send({ action: 'quota-account', providerId: 'xd' }) as { balance: { remaining: number } };
    assert.equal(quota.balance.remaining, 80);
    const reset = await send({ action: 'reset-run-limits' }) as { value: typeof DEFAULT_REMOTE_AGENT_LIMITS };
    assert.deepEqual(reset.value, DEFAULT_REMOTE_AGENT_LIMITS);
    assert.ok(paths.some(value => value.endsWith('/provider-shares')));
    const pending = await prepare({ ...ownerWrite, tokenLimit: null });
    assert.ok('commit' in pending);
    const check = bundle.execution.captureOwnerExecution(engine);
    f.state.revoked = true;
    await assert.rejects(pending.commit(() => {}), /lease lost/);
    assert.throws(check, /lease lost/);
    assert.deepEqual(f.remoteModelAccess.read(engine).ownerTokenLimit, limit);
  } finally {
    await command.stop();
  }
  assert.equal(relayListeners.size, 0);
  assert.equal(bundle.execution.ownerTokenLimitAllows(engine), false);
});

test('an older reader can still project the original fields with the new owner marker present', async t => {
  const f = fixture(t);
  const rule = { models: ['m1'], members: { guest: ['m2'] }, ownerTokenLimitUnreadable: true };
  await fs.promises.writeFile(f.file, JSON.stringify({ providers: { [engine]: rule } }), { flag: 'wx' });
  const { models, providerModels, memberBudget, memberTokenLimit, ownerTokenLimit } = f.remoteModelAccess.read(engine, 'guest');
  assert.deepEqual({ models, providerModels, memberBudget, memberTokenLimit, ownerTokenLimit }, {
    models: ['m2'], providerModels: ['m1'], memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null,
  });
});

for (const [reason, rule] of Object.entries({
  invalid: { members: {}, ownerTokenLimit: { ...limit, maxTokens: -1 } },
  broken: { members: null, ownerTokenLimit: limit },
  marked: { members: {}, unreadable: true },
})) {
  test('unreadable owner policy blocks routing and late dispatch until explicitly repaired: ' + reason, async t => {
    const f = fixture(t);
    const dispatch = f.execution.captureOwnerExecution(engine);
    await fs.promises.writeFile(f.file, JSON.stringify({ providers: { [engine]: rule } }), { flag: 'wx' });
    assert.equal(f.execution.ownerTokenLimitAllows(engine), false);
    assert.throws(dispatch, unavailable);
    assert.throws(() => f.execution.readOwnerTokenLimitStatus(engine), unavailable);
    await assert.rejects(f.send({ action: 'get-owner-token-limit', providerId: engine }), unavailable);
    const policy = f.makePolicy({ ...f.policy, owner: { ...f.policy.owner,
      readStatus: () => memberTokenLimitStatus(f.party.tokenSnapshot(engine, 30), null) } });
    await assert.rejects(policy(registration, 'get-owner-token-limit')!.prepare(
      { action: 'get-owner-token-limit', providerId: engine }, scope), unavailable);
    const repair = reason === 'invalid' ? limit : null;
    await f.send({ ...ownerWrite, tokenLimit: repair });
    assert.equal(f.execution.ownerTokenLimitAllows(engine), true);
    assert.deepEqual(f.remoteModelAccess.read(engine).ownerTokenLimit, repair);
    assert.equal(f.execution.readOwnerTokenLimitStatus(engine).limitTokens, repair?.maxTokens ?? null);
  });
}

test('unrelated range, budget and member limit commits preserve the unreadable owner marker on disk', async t => {
  const f = fixture(t);
  const bad = { members: {}, ownerTokenLimit: 'bad' };
  await fs.promises.writeFile(f.file, JSON.stringify({ providers: { [engine]: bad } }), { flag: 'wx' });
  const budget = { rules: [{ id: 'a', models: ['astra'], maxPercent: 30 }], recommendedModel: 'terra',
    basis: 'member-input-output-7d' as const, enabled: false };
  const ok = () => {};
  for (const write of [
    () => f.remoteModelAccess.set(engine, ['m1'], undefined, ok),
    () => f.remoteModelAccess.set(engine, null, 'guest', ok, budget),
    () => f.remoteModelAccess.setTokenLimit(engine, 'guest', limit, ok),
    () => f.remoteModelAccess.set(engine, null, 'guest', ok, null),
    () => f.remoteModelAccess.setTokenLimit(engine, 'guest', null, ok),
    () => f.remoteModelAccess.set(engine, null, undefined, ok),
  ]) {
    await write();
    assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).providers[engine].ownerTokenLimitUnreadable, true);
    assert.equal(f.execution.ownerTokenLimitAllows(engine), false);
  }
  f.state.beforeSave = async () => { f.state.ownerReady = false; };
  await assert.rejects(f.send(ownerWrite), unavailable);
  f.state.ownerReady = true;
  assert.equal(f.execution.ownerTokenLimitAllows(engine), false);
  f.state.beforeSave = async () => {};
  await f.send({ ...ownerWrite, tokenLimit: null });
  assert.equal(f.execution.ownerTokenLimitAllows(engine), true);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).providers[engine], undefined);
});
