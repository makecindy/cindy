import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { beginProviderRouteMutation } from '../../../../../desktop/src/main/maker-host/provider-route.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { readProviderGroupAutoRebalance, readProviderGroupRebalanceDisabled } from '../../../../../desktop/src/main/provider-group/sessionPrefs.js';
import { apiKeyPoolMembers } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { accountProviderId, createSubscriptionProvider } from '../../../../../desktop/src/main/subscription-accounts/placement.js';
import { defaultPool, updatePool } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { OpenAiGroupProbeResult } from '../../../../../desktop/src/shared/openAiAccountGroup.js';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { createHostServer } from '../../../server.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createProviderGroupAccountActions, type AccountActionControl, type AccountQuotaPoolView, type ProviderGroupAccountActionsPorts } from './accountActions.js';

const entry: HostIpcEntry = {
  channel: 'fixture:provider-group-account', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write', params: [{ type: 'json' }], result: { type: 'json' },
};
const apiView = (id: string): ProviderView => ({
  id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex', 'pi'], connected: true,
  models: { codex: [{ id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
  routing: { codex: { upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } },
}) as unknown as ProviderView;
const subView = (id: string): ProviderView => ({
  id, name: id, source: 'builtin', auth: { method: 'oauth' }, subscriptionPool: 'openai', connected: true, models: {}, routing: {},
}) as unknown as ProviderView;
const deferred = <T = void>() => { let resolve!: (value: T | PromiseLike<T>) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const readOpt = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

async function fixture(t: TestContext, options: { legacyLease?: boolean; mergeLocalAccounts?: ProviderGroupAccountActionsPorts['mergeLocalAccounts']; group?: Record<string, ProviderGroupConfig> } = {}) {
  const cleanup = lifoCleanup(t), tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-account-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => { if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData; });

  let held = false, holdGen = 0, currentOwner = 'owner-a';
  const hold = () => { held = true; holdGen++; }, unhold = () => { held = false; holdGen++; };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile); assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  const rawLease = occupancy.admission!, activeLease = options.legacyLease ? { profile: rawLease.profile, assertCurrent: rawLease.assertCurrent } : rawLease;
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: currentOwner });

  const openDb = (ownerId: string, name: string) => {
    const handle = new Database(path.join(profile, name)), client = createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }) });
    setCurrentDbClient(client, ownerId);
    cleanup.after(() => { clearCurrentDbClient(client); handle.close(); });
    return client;
  };
  let currentDb = openDb(currentOwner, 'owner-a.sqlite');
  const subAccId = 'cindy-0123456789ab-' + randomUUID();
  await updatePool('openai', () => ({ ...defaultPool(), accounts: [...defaultPool().accounts, { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: subAccId }] }));
  const subProviderId = await createSubscriptionProvider('openai', subAccId, 'OpenAI Sub', () => '11223344');

  const views: ProviderView[] = [subView('openai'), subView(subProviderId), apiView('work-key'), apiView('lab-key')];
  const groups: Record<string, ProviderGroupConfig> = options.group ? structuredClone(options.group) : {};
  const state = {
    changed: [] as string[], probeCalls: [] as Array<{ id: string; agent?: string }>, quotaCalls: 0, quotaWrites: 0, prefChecks: 0,
    probeImpl: async (_id: string, _agent?: string, _control?: AccountActionControl): Promise<OpenAiGroupProbeResult> => ({ ok: true }),
    quotaImpl: async (_id: string, _force: boolean, _control?: AccountActionControl): Promise<AccountQuotaPoolView> => ({
      accounts: [{ id: 'default', identity: 'a@test.invalid', usage: { pct: 12 }, token: 'secret-never-leaked' } as never],
    }),
    onListAccounts: undefined as (() => void) | undefined,
    beforePref: undefined as (() => Promise<void> | void) | undefined, afterPref: undefined as (() => Promise<void> | void) | undefined,
    beforeDec: undefined as (() => Promise<void> | void) | undefined, afterDec: undefined as (() => Promise<void> | void) | undefined,
    onAssertWritable: undefined as (() => void) | undefined, afterHandler: undefined as (() => void) | undefined, forceDeviceLink: false,
  };
  const owner = getActiveDataOwnerPushStamp, controllers = createHostConfirmations({ current: () => owner().dataOwnerId === currentOwner });
  cleanup.after(() => controllers.close());

  const makeActions = () => {
    const actions = createProviderGroupAccountActions({
      profileDir: profile, lease: () => activeLease, isHeld: () => held, holdGeneration: () => holdGen,
      assertWritable: () => state.onAssertWritable?.(),
      scope: ctx => { const c = controllers.captureDocument(ctx, owner, { assertCurrent: rawLease.assertDeliveryCurrent }); return c ? { ...c, assertBeforeCommit: () => rawLease.assertCurrent() } : null; },
      listLocalAccounts: async () => { state.onListAccounts?.(); return views; }, listGroups: () => groups, readGroup: id => groups[id] ?? null,
      writeGroup: async (id, config, _exp, assertW) => { assertW?.(); groups[id] = config as ProviderGroupConfig; return groups[id]; },
      probeAccount: async (id, agent, control) => { state.probeCalls.push({ id, agent }); return state.probeImpl(id, agent, control); },
      refreshAccountQuota: async (id, force, control) => { state.quotaCalls++; return state.quotaImpl(id, force, control); },
      ...(options.mergeLocalAccounts !== undefined ? { mergeLocalAccounts: options.mergeLocalAccounts } : {}),
      async rebalanceDecision(_s, _m, remember, _c, control) {
        await state.beforeDec?.(); control.assertWritable();
        if (remember) await control.writeAutoRebalance(); else control.markCommitted();
        await state.afterDec?.(); return true;
      },
      async rebalancePreference(_s, _e, control) {
        state.prefChecks++; await state.beforePref?.(); await control.writeEnabled(); await state.afterPref?.(); return true;
      },
      changed: id => { state.changed.push(id); },
    });
    cleanup.after(() => actions.close());
    return actions;
  };

  let activeActions = makeActions();
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner,
    assertWritable: () => { if (held) throwIpcError('PRECONDITION_FAILED', 'Profile held'); activeLease.assertCurrent(); },
    bindings: {
      [entry.channel]: async ([raw], ctx: HostIpcHandlerContext) => {
        const run = () => activeActions.execute(ctx, raw);
        const result = state.forceDeviceLink ? await runDeviceLinkInvokeContext({ channel: entry.channel, controllerDeviceId: 'peer-1' }, run) : await run();
        state.afterHandler?.();
        return result;
      },
    },
  });
  const secret = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token: secret, ipcRoute: route, events: createEventHub(), readSessionOwnerStamp: owner, isOwnerReady: () => !!owner().dataOwnerId,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), { registerDocument: (doc: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) => disconnect.registerDocument(doc, owner(), deliver) });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const host = 'http://127.0.0.1:' + address.port;
  cleanup.after(() => { server.closeAllConnections(); return new Promise<void>(r => server.close(() => r())); });

  async function open() {
    const stream = new AbortController(), stamp = owner(), doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': stamp.dataOwnerId!, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const events = await fetch(host + '/events?protocol=2&confirmations=1', { headers, signal: stream.signal });
    assert.equal(events.status, 200);
    const reading = events.text().catch(err => { if (!stream.signal.aborted) throw err; });
    cleanup.after(async () => { stream.abort(); await reading; });
    async function post(channel: string, input: object) {
      const res = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await res.json() as { result?: unknown; error?: { code?: string; message?: string } };
      if (!res.ok) throw Object.assign(new Error(`${res.status} ${body.error?.code}: ${body.error?.message}`), { status: res.status, code: body.error?.code });
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    return { invoke: (command: object) => post(entry.channel, { args: [command], documentTicket: ticket }), navigate: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }) };
  }
  const files = () => ({
    pool: readOpt(ownerScopedUserDataPath('subscription-accounts.json')), members: readOpt(ownerScopedUserDataPath('subscription-api-key-members.json')),
    placement: readOpt(ownerScopedUserDataPath('subscription-account-placement.json')), prefs: readOpt(ownerScopedUserDataPath('provider-group-session-prefs.json')),
  });
  async function switchAccount(nextOwner: string, closeOld = false) {
    if (closeOld) activeActions.close();
    currentOwner = nextOwner;
    configureHostOwner({ userDataDir: profile, ownerId: nextOwner });
    currentDb = openDb(nextOwner, `${nextOwner}-${randomUUID().slice(0, 8)}.sqlite`);
    await updatePool('openai', () => defaultPool());
    activeActions = makeActions();
    return activeActions;
  }
  return {
    open, state, groups, files, hold, unhold, subProviderId, subAccId, switchAccount, actions: () => activeActions,
    reinstallDb: () => setCurrentDbClient(currentDb, currentOwner),
    swapDb: () => { currentDb = openDb(currentOwner, `swap-${randomUUID().slice(0, 8)}.sqlite`); },
    bumpOwner: () => commitVolatileAppSession('cloud', currentOwner, true),
    releaseLease: () => occupancy.release(),
  };
}

test('account-merge handles canonical pools, billing-held probes, non-billing failures, invalid pairs and legacy fallback', async t => {
  const f = await fixture(t), w = await f.open();
  assert.deepEqual(await w.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), { ok: true });
  assert.equal(apiKeyPoolMembers('openai').some(m => m.connectionId === 'work-key'), true);
  assert.deepEqual(await w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'work-key', agent: 'pi' }), { ok: true });
  assert.deepEqual(f.state.changed, ['openai']);
  const decline: OpenAiGroupProbeResult = { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' };
  f.state.probeImpl = async () => decline;
  assert.deepEqual(await w.invoke({ action: 'account-merge', providerId: f.subProviderId, targetProviderId: 'lab-key' }), { ok: true, probe: decline });
  assert.equal(accountProviderId('openai', f.subAccId), 'lab-key');
  const f2 = await fixture(t), w2 = await f2.open(), before = f2.files();
  f2.state.probeImpl = async () => ({ ok: false, code: 'AUTH_INVALID' });
  assert.deepEqual(await w2.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), { ok: false, code: 'AUTH_INVALID' });
  assert.deepEqual(f2.files(), before);
  assert.deepEqual(f2.state.changed, []);
  await assert.rejects(w2.invoke({ action: 'account-merge', providerId: 'openai', targetProviderId: 'lab-key' }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(w2.invoke({ action: 'account-merge', providerId: 'acp-plugin:x:e', targetProviderId: 'openai' }), { code: 'UNSUPPORTED_CAPABILITY' });
  const f3 = await fixture(t, { mergeLocalAccounts: null }), w3 = await f3.open();
  assert.deepEqual(await w3.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), { ok: true });
  assert.deepEqual(f3.groups.openai?.localAccountIds, ['work-key']);
});

test('account-merge aborts with unchanged pool files on credential revision change, active mutation, hold and ABA hold; delivers after commit hold', async t => {
  const f = await fixture(t), w = await f.open(), before = f.files();
  const merge = () => w.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' });
  f.state.probeImpl = async id => { const fin = beginProviderRouteMutation(id); fin.commit(); fin(); return { ok: true }; };
  await assert.rejects(merge(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), before); assert.deepEqual(f.state.changed, []);
  let releaseMutation: (() => void) | undefined;
  f.state.probeImpl = async id => { releaseMutation = beginProviderRouteMutation(id); return { ok: true }; };
  try { await assert.rejects(merge(), { code: 'PRECONDITION_FAILED' }); } finally { releaseMutation?.(); }
  assert.deepEqual(f.files(), before);
  f.state.probeImpl = async () => { f.hold(); return { ok: true }; };
  await assert.rejects(merge(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), before); f.unhold();
  f.state.probeImpl = async () => { f.hold(); f.unhold(); return { ok: true }; };
  await assert.rejects(merge(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), before);
  let reads = 0;
  f.state.probeImpl = async () => ({ ok: true });
  f.state.onListAccounts = () => { if (++reads === 2) { const fin = beginProviderRouteMutation('work-key'); fin.commit(); fin(); } };
  await assert.rejects(merge(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), before); f.state.onListAccounts = undefined;
  f.state.afterHandler = () => f.hold();
  assert.deepEqual(await merge(), { ok: true });
  assert.equal(apiKeyPoolMembers('openai').some(m => m.connectionId === 'work-key'), true);
});

test('accountMergesInFlight partitions by account and releases immediately on account switch', async t => {
  const f = await fixture(t), w1 = await f.open(), w2 = await f.open();
  const gate = deferred<OpenAiGroupProbeResult>(), entered = deferred<void>();
  let calls = 0;
  f.state.probeImpl = async () => (++calls === 1 ? (entered.resolve(), gate.promise) : { ok: true });
  const pendingA = w1.invoke({ action: 'account-merge', providerId: 'lab-key', targetProviderId: f.subProviderId });
  await entered.promise;
  assert.equal(f.actions().inFlightMerges(), 1);
  await assert.rejects(w2.invoke({ action: 'account-merge', providerId: f.subProviderId, targetProviderId: 'lab-key' }), { code: 'PRECONDITION_FAILED', message: /already in progress/ });
  f.bumpOwner();
  assert.equal(f.actions().inFlightMerges(), 0);
  const actionsB = await f.switchAccount('owner-b', false);
  assert.equal(actionsB.inFlightMerges(), 0);
  const wB = await f.open();
  f.state.probeImpl = async () => ({ ok: true });
  assert.deepEqual(await wB.invoke({ action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' }), { ok: true });
  assert.equal(apiKeyPoolMembers('openai').some(m => m.connectionId === 'work-key'), true);
  const actionsA2 = await f.switchAccount('owner-a', false);
  assert.equal(actionsA2.inFlightMerges(), 0);
  const wA2 = await f.open();
  assert.deepEqual(await wA2.invoke({ action: 'account-merge', providerId: 'lab-key', targetProviderId: f.subProviderId }), { ok: true });
  gate.resolve({ ok: true });
  await assert.rejects(pendingA, { status: 409 });
  assert.equal(actionsA2.inFlightMerges(), 0);
});

test('account-test checks eligibility, credential revision and separates post-probe delivery from hold', async t => {
  const f = await fixture(t, { group: { openai: { strategy: 'order', autoSwitch: true, members: [], localAccountIds: ['work-key'] } } }), w = await f.open();
  assert.deepEqual(await w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'work-key', agent: 'codex' }), { ok: true });
  assert.deepEqual(f.state.probeCalls.at(-1), { id: 'work-key', agent: 'codex' });
  await assert.rejects(w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'lab-key' }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'openai' }), { code: 'PRECONDITION_FAILED' });
  f.state.probeImpl = async id => { const fin = beginProviderRouteMutation(id); fin.commit(); fin(); return { ok: true }; };
  await assert.rejects(w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'work-key' }), { code: 'PRECONDITION_FAILED' });
  f.state.probeImpl = async () => { f.hold(); return { ok: true }; };
  assert.deepEqual(await w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'work-key' }), { ok: true });
  await assert.rejects(w.invoke({ action: 'account-test', providerId: 'openai', accountId: 'work-key' }), { code: 'PRECONDITION_FAILED' });
});

test('account-quota strips extra fields, blocks writes under hold and delivers only read result after hold', async t => {
  const f = await fixture(t, { group: { openai: { strategy: 'order', autoSwitch: true, members: [], localAccountIds: ['work-key'] } } }), w = await f.open();
  assert.deepEqual(await w.invoke({ action: 'account-quota', providerId: 'openai', accountId: 'openai' }), [{ id: 'default', identity: 'a@test.invalid', usage: { pct: 12 } }]);
  await assert.rejects(w.invoke({ action: 'account-quota', providerId: 'openai', accountId: 'work-key' }), { code: 'PRECONDITION_FAILED' });
  const before = f.files();
  f.state.quotaImpl = async (_id, _force, control) => {
    f.hold(); assert.equal(control?.canWrite(), false); assert.throws(() => control?.assertWritable());
    if (control?.canWrite()) f.state.quotaWrites++;
    return { accounts: [{ id: 'default', identity: 'held@test.invalid', usage: { pct: 55 }, secret: 'drop-me' } as never] };
  };
  assert.deepEqual(await w.invoke({ action: 'account-quota', providerId: 'openai', accountId: 'openai' }), [{ id: 'default', identity: 'held@test.invalid', usage: { pct: 55 } }]);
  assert.equal(f.state.quotaWrites, 0);
  assert.deepEqual(f.files(), before);
  const callsBefore = f.state.quotaCalls;
  await assert.rejects(w.invoke({ action: 'account-quota', providerId: 'openai', accountId: 'openai' }), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.state.quotaCalls, callsBefore);
});

test('rebalance-preference and rebalance-decision write session prefs, write zero bytes under hold and deliver after commit hold', async t => {
  const f = await fixture(t), w = await f.open(), initial = f.files();
  f.state.beforePref = () => f.hold();
  await assert.rejects(w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), initial); assert.equal(readProviderGroupRebalanceDisabled('s1'), false);
  f.unhold(); f.state.beforePref = undefined;
  let checks = 0;
  f.state.onAssertWritable = () => { if (++checks === 9) f.hold(); };
  await assert.rejects(w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { code: 'PRECONDITION_FAILED' });
  assert.ok(checks >= 9); assert.deepEqual(f.files(), initial);
  assert.deepEqual(fs.readdirSync(ownerScopedUserDataPath('.')).filter(n => n.includes('session-prefs')), []);
  f.state.onAssertWritable = undefined;
  f.unhold(); f.state.afterPref = () => f.hold();
  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { ok: true });
  assert.equal(readProviderGroupRebalanceDisabled('s1'), true);
  await assert.rejects(w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), { code: 'PRECONDITION_FAILED' });
  f.unhold(); f.state.afterPref = undefined;
  assert.deepEqual(await w.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), { ok: true });
  assert.equal(readProviderGroupRebalanceDisabled('s1'), false);
  const beforeDec = f.files();
  f.state.beforeDec = () => f.hold();
  await assert.rejects(w.invoke({ action: 'rebalance-decision', sessionId: 's2', memberKey: 'local', remember: true, clientId: 'c1' }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), beforeDec);
  f.unhold(); f.state.beforeDec = undefined; f.state.afterDec = () => f.hold();
  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's2', memberKey: 'local', remember: true, clientId: 'c1' }), { ok: true });
  assert.equal(readProviderGroupAutoRebalance('s2'), true);
  f.unhold(); f.state.afterDec = undefined;
  assert.deepEqual(await w.invoke({ action: 'rebalance-decision', sessionId: 's3', memberKey: 'device:mini:acp-plugin:_root__ex:eng', remember: false }), { ok: true });
});

test('account switch, DB swap/reinstall, lease loss, document retirement, close, device-link and legacy lease refuse delivery', async t => {
  const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>, w: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['open']>>) => Promise<void> | void]> = [
    ['owner-switch', async f => { await f.switchAccount('owner-b'); }], ['owner-gen', f => { f.bumpOwner(); }],
    ['db-reinstall', f => { f.reinstallDb(); }], ['db-swap', f => { f.swapDb(); }],
    ['lease-lost', f => { f.releaseLease(); }], ['doc-retire', async (_f, w) => { await w.navigate(); }],
    ['factory-close', f => { f.actions().close(); }],
  ];
  for (const [label, mutate] of cases) {
    const f = await fixture(t, { group: { openai: { strategy: 'order', autoSwitch: true, members: [], localAccountIds: ['work-key'] } } }), w = await f.open();
    f.state.quotaImpl = async () => { await mutate(f, w); return { accounts: [{ id: 'default', identity: label, usage: {} }] }; };
    await assert.rejects(w.invoke({ action: 'account-quota', providerId: 'openai', accountId: 'openai' }), { status: 409 }, label);
  }
  const fDev = await fixture(t), wDev = await fDev.open();
  fDev.state.forceDeviceLink = true;
  await assert.rejects(wDev.invoke({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { code: 'PERMISSION_DENIED' });
  assert.equal(fDev.state.prefChecks, 0);
  fDev.state.forceDeviceLink = false;
  await assert.rejects(wDev.invoke({ action: 'list' }), { code: 'UNSUPPORTED_CAPABILITY' });
  const fLeg = await fixture(t, { legacyLease: true }), wLeg = await fLeg.open();
  fLeg.state.afterPref = () => fLeg.hold();
  await assert.rejects(wLeg.invoke({ action: 'rebalance-preference', sessionId: 's9', enabled: false }), { status: 409 });
});

function linkedPeer(f: Awaited<ReturnType<typeof fixture>>, options: { owner?: ReturnType<typeof getActiveDataOwnerPushStamp> } = {}) {
  const ctx = { controllerDeviceId: 'peer-1', channel: 'maker:provider-group:remote' };
  const life = new AbortController(), state = { alive: true, writable: true };
  const source = {
    owner: options.owner ?? getActiveDataOwnerPushStamp(), signal: life.signal,
    assertCurrent() { if (!state.alive) throwIpcError('PRECONDITION_FAILED', 'Peer disconnected'); },
    assertBeforeCommit() { if (!state.alive || !state.writable) throwIpcError('PRECONDITION_FAILED', 'Write permission lost'); },
  };
  return {
    state, abort: () => life.abort(),
    run: async (command: object) => runDeviceLinkInvokeContext(ctx, () => f.actions().executeLinked(source, command)),
    outside: async (command: object) => f.actions().executeLinked(source, command),
  };
}

test('linked computer records rebalance choices through the same session prefs writer', async t => {
  const f = await fixture(t), peer = linkedPeer(f);
  assert.deepEqual(await peer.run({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { ok: true });
  assert.equal(readProviderGroupRebalanceDisabled('s1'), true);
  assert.deepEqual(await peer.run({ action: 'rebalance-preference', sessionId: 's1', enabled: true }), { ok: true });
  assert.equal(readProviderGroupRebalanceDisabled('s1'), false);
  assert.deepEqual(await peer.run({ action: 'rebalance-decision', sessionId: 's2', memberKey: 'local', remember: true, clientId: 'c1' }), { ok: true });
  assert.equal(readProviderGroupAutoRebalance('s2'), true);
  assert.deepEqual(await peer.run({ action: 'rebalance-decision', sessionId: 's3', memberKey: 'local', remember: false }), { ok: true });
  assert.equal(readProviderGroupAutoRebalance('s3'), false);
});

test('linked computer is refused for account actions, outside Device Link context and for another owner generation', async t => {
  const f = await fixture(t), peer = linkedPeer(f), initial = f.files();
  for (const command of [
    { action: 'account-test', providerId: 'work-key', accountId: 'work-key' },
    { action: 'account-quota', providerId: 'openai', accountId: 'default' },
    { action: 'account-merge', providerId: 'work-key', targetProviderId: 'openai' },
  ]) await assert.rejects(peer.run(command), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(peer.outside({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { code: 'PRECONDITION_FAILED' });
  const stale = linkedPeer(f, { owner: { ...getActiveDataOwnerPushStamp(), ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration + 1 } });
  await assert.rejects(stale.run({ action: 'rebalance-preference', sessionId: 's1', enabled: false }), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.state.probeCalls.length, 0); assert.equal(f.state.quotaCalls, 0);
  assert.deepEqual(f.files(), initial);
});

test('linked rebalance writes zero bytes after hold, lost peer, lost permission, retired signal and account bump', async t => {
  const f = await fixture(t), initial = f.files();
  const pref = { action: 'rebalance-preference', sessionId: 's1', enabled: false };
  f.hold();
  await assert.rejects(linkedPeer(f).run(pref), { code: 'PRECONDITION_FAILED' });
  f.unhold();
  const gone = linkedPeer(f); gone.state.alive = false;
  await assert.rejects(gone.run(pref), { code: 'PRECONDITION_FAILED' });
  const readOnly = linkedPeer(f); readOnly.state.writable = false;
  await assert.rejects(readOnly.run(pref), { code: 'PRECONDITION_FAILED' });
  const aborted = linkedPeer(f); aborted.abort();
  await assert.rejects(aborted.run(pref), { code: 'PRECONDITION_FAILED' });
  const dropping = linkedPeer(f);
  f.state.beforePref = () => { dropping.state.alive = false; };
  await assert.rejects(dropping.run(pref), { code: 'PRECONDITION_FAILED' });
  f.state.beforePref = undefined;
  const bumped = linkedPeer(f);
  f.bumpOwner();
  await assert.rejects(bumped.run(pref), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.files(), initial);
  assert.equal(readProviderGroupRebalanceDisabled('s1'), false);
});
