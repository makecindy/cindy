import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import type { ProviderView } from '@cindy/model-providers';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { createHostModelAccess } from '../model-access.js';
import { createProviderCatalog } from '../providers.mjs';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { setProviderDisabled } from '../../../../desktop/src/main/maker-host/model-disable-store.js';
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { PROVIDER_IMPORT_EXAMPLE_JSON } from '../../../../desktop/src/shared/providerImportExample.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostProviderConfig } from '../provider-config.js';
import { createHostModelProvidersBridge } from './modelProvidersBridge.js';
import type { OwnerRefreshPorts } from './modelProvidersRefresh.js';
import type { ModelGroupSwitchOffer } from '../../../../desktop/src/shared/modelGroups.js';

type SwitchProjection = {
  readOffer: OwnerRefreshPorts['modelGroups']['handlers']['switchOffer'];
  projectBinding: OwnerRefreshPorts['modelGroups']['projectBinding'];
  broadcast: OwnerRefreshPorts['projection']['broadcastSessionPatched'];
};

async function fixture(context: TestContext, switchProjection?: SwitchProjection) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-bridge-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  let held = false, generation = 0;
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: source,
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const unused = (): never => assert.fail('Unexpected credential or network operation');
  const disk = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const control = { onRotate: async () => {}, onCatalog: async () => {}, onLogin: async (_signal: AbortSignal) => {},
    onRefreshProvider: async (_id: 'anthropic' | 'openai' | 'xai'): Promise<void> => { unused(); },
    providers: [] as ProviderView[],
    afterStatus() {}, afterProjection() {}, afterUsage() {}, onSwitch() {}, writes: 0, prices: 0, rates: 0, projections: 0, fetches: 0, requested: [] as string[] };
  const config = createHostProviderConfig({ profileDir: profile, ownerId: 'fixture', openExternal: unused,
    credentials: { ...disk, write(key, value, guard) { disk.write(key, value, guard); control.writes++; } } });
  t.after(() => config.close());
  const model = createHostModelAccess({ ownerId: 'fixture', region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: value => config.builtinStore.set('xd', value), publish() { control.afterStatus(); }, onKeyChanged() {},
    isProfileHeld: () => held, profileHoldGeneration: () => generation, async request(_path, method) {
      if (method === 'POST') await control.onRotate();
      return { endpoint: 'https://fixture.invalid', apiKey: method === 'POST' ? 'rotated' : 'initial' };
    } });
  await model.start();
  t.after(model.close);
  const catalog = createProviderCatalog({ readProviders: async () => control.providers,
    fetchModels: async () => { control.fetches++; await control.onCatalog(); return { exchangeRate: 7, models: [] }; },
    readModels: () => [], applyModels() { control.projections++; control.afterProjection(); }, applyPricedModels() { control.prices++; },
    applyExchangeRate() { control.rates++; }, readHoldGeneration: () => generation, isProfileHeld: () => held });
  const file = path.join(profile, 'provider.json');
  fs.writeFileSync(file, PROVIDER_IMPORT_EXAMPLE_JSON);
  const stat = fs.statSync(file, { bigint: true });
  const documents = new Map([['a', {}], ['b', {}]]);
  const partitions = [{}, {}];
  const window = (id: number) => ({ profile, owner: 'fixture', ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
    senderId: id, document: documents.get(id === 1 ? 'a' : 'b')!, bindingGeneration: 1, partition: partitions[id - 1],
    lease: gate.admission!, held, holdGeneration: generation });
  const replies: (() => boolean)[] = [];
  let notifications = 0;
  const bridge = createHostModelProvidersBridge({ config, admission: () => gate.admission,
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => generation,
      assertWritable: () => gate.admission!.assertCurrent(), isOwnerBoundaryPending: () => false },
    captureDocument(caller) { const name = caller.callerDocument!, identity = documents.get(name);
      return identity ? { identity, assertCurrent: () => assert.equal(documents.get(name), identity) } : null; },
    async pick() { return { document: 'a', file, ino: String(stat.ino), dev: String(stat.dev), size: String(stat.size), ctime: String(stat.ctimeNs) }; },
    publish(document) { assert.equal(document, documents.get('a')); notifications++; held = true; generation++; }, window: caller => window(caller.callerDocument === 'a' ? 1 : 2),
    refresh: { modelAccess: model, listProviders: catalog, maker: { refreshAgentLocalModels: unused }, subscription: id => { control.requested.push(id); return null; }, prepareCodexRediscovery: unused,
      fallback: switchProjection
        ? async (id, _episode, _token, _requireChange, _isCurrent, _recovery, _reason, _retryClientId, admission) => {
            assert.ok(admission?.publishProjection);
            await admission.publishProjection(id);
            return { outcome: 'switched', session: null };
          }
        : unused,
      projection: {
        broadcastSessionPatched: switchProjection?.broadcast ?? unused,
        observeControl: switchProjection ? () => {} : unused,
      },
      modelGroups: {
        projectBinding: switchProjection?.projectBinding ?? unused,
        handlers: { switchOffer: async (input, assertCurrent) => {
          control.onSwitch();
          return switchProjection ? switchProjection.readOffer(input, assertCurrent) : null;
        } },
      },
      readRecovery: () => null, refreshProvider: id => control.onRefreshProvider(id), onCodexModels: unused, onClaudeModels: unused },
    oauthStorage: { read: unused, readStrict: unused, write: unused, remove: unused },
    accounts: { current: window, quota: { source: () => 'credential', read: async op => {
      op.assertCurrent(); control.afterUsage(); return { status: 'unavailable', error: 'auth' }; }, bailian: unused, qianfan: unused }, vault: { execute: unused }, async login(op) {
        await control.onLogin(op.signal); op.assertCurrent(); return { ok: true }; } },
    shares: { authRealm: () => 'global' },
  });
  t.after(bridge.close);
  const request = (callerDocument: string) => bridge.forDocument({ caller: 'local', owner: getActiveDataOwnerPushStamp(),
    callerDocument, signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck: check => replies.push(check) });
  return { request, documents, replies, control, bridge, config, profile, catalog, model, sql: opened.db, notifications: () => notifications,
    hold(value: boolean) { held = value; generation++; } };
}

test('import previews and committed model memory stay with the admitting profile and original document', async t => {
  const { bridge, request, documents, replies, profile, hold, notifications } = await fixture(t);
  assert.throws(() => bridge.forDocument({ caller: 'local', callerDocument: 'a', owner: getActiveDataOwnerPushStamp(),
    signal: new AbortController().signal, assertCallerAuthorized() {} }), /local provider document/);
  assert.throws(() => runDeviceLinkInvokeContext({ controllerDeviceId: 'fixture', channel: 'fixture' }, () => request('a')), /local provider document/);
  const a = request('a'), b = request('b');
  const id = await a.file();
  assert.ok(typeof id === 'string');
  assert.ok(await a.preview(id));
  await assert.rejects(b.preview(id));
  await a.syncMemory({ 'pi:*': { effortByModel: { 'fixture-model': 'high' }, fastByModel: {} } });
  assert.equal(notifications(), 1);
  assert.ok(replies.at(-1)!());
  assert.throws(() => a.syncMemory({}));
  hold(false);
  documents.set('a', {});
  assert.equal(replies.at(-1)!(), false);
  assert.throws(() => a.preview(id));
  configureHostOwner({ userDataDir: profile, ownerId: 'other' });
  assert.throws(() => request('b'));
});

function pause() {
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  return { pending, resume };
}

test('navigation during rotation preserves the original encrypted key; a committed rotation survives a hold', async t => {
  const f = await fixture(t);
  const entered = pause(), release = pause();
  f.control.onRotate = async () => { entered.resume(); await release.pending; };
  const before = f.control.writes;
  const first = f.request('a').rotate();
  await entered.pending;
  f.documents.set('a', {});
  release.resume();
  await assert.rejects(first);
  assert.equal(f.config.builtinStore.get('xd'), 'initial');
  assert.equal(f.control.writes, before);
  f.control.afterStatus = () => f.hold(true);
  await f.request('b').rotate();
  assert.equal(f.config.builtinStore.get('xd'), 'rotated');
  assert.equal(f.control.writes, before + 1);
  await assert.rejects(async () => f.request('b').rotate());
  assert.equal(f.control.writes, before + 1);
});

test('a hold crossing a catalog response publishes no exchange rate, model, cached price or projection', async t => {
  const f = await fixture(t);
  const started = pause(), release = pause();
  f.control.onCatalog = async () => { started.resume(); await release.pending; };
  const task = f.request('a').refresh('maker:provider:models-refresh', 'xd');
  await started.pending;
  f.hold(true);
  f.hold(false);
  release.resume();
  await assert.rejects(task);
  assert.deepEqual([f.control.rates, f.control.prices, f.control.projections], [0, 0, 0]);
  await f.request('b').refresh('maker:provider:models-auto-refresh', 'providers-open');
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices, f.control.projections], [2, 1, 1, 1]);
  f.control.afterProjection = () => f.hold(true);
  assert.deepEqual(await f.request('a').refresh('maker:provider:models-refresh', 'xd'), { ok: true, providerId: 'xd' });
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices, f.control.projections], [3, 2, 2, 2]);
});

test('a later document supersedes login with refresh and logout; quota and switch offer use the requesting document', async t => {
  const f = await fixture(t);
  for (const command of ['refresh', 'login', 'logout']) {
    const entered = pause();
    let stopped = 0;
    f.control.onLogin = async signal => {
      entered.resume();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => { stopped++; resolve(); }, { once: true }));
    };
    const old = f.request('a').login('xd', { loginKey: 'first' });
    const oldRejected = assert.rejects(old.done);
    await entered.pending;
    f.control.onLogin = async () => {};
    const next = f.request('b');
    if (command === 'refresh') await next.refresh('maker:provider:models-refresh', 'xd');
    else if (command === 'login') await next.login('xd', { loginKey: 'second' }).done;
    else await next.logout('xd');
    await oldRejected;
    assert.equal(stopped, 1);
  }
  const offer = { sessionId: 'fixture', offer: { selection: { type: 'group', id: 'g' }, providerId: 'xd', model: 'm', agentKind: 'pi' } };
  assert.equal(await f.request('a').refresh('model-groups:apply-switch-offer', offer), 'stale');
  f.control.onSwitch = () => f.documents.set('a', {});
  await assert.rejects(f.request('a').refresh('model-groups:apply-switch-offer', offer));
  f.control.afterUsage = () => f.documents.set('b', {});
  await assert.rejects(f.request('b').usage({ providerId: 'xd' }));
});

test('applying a switch offer publishes and clears the session list binding', async t => {
  const sessionId = 'fixture-routed-task';
  const providerId = 'acp-plugin:fixture:fixture';
  const selection = { type: 'route', id: 'fixture-route' } as const;
  const offer = {
    selection, groupName: 'Fixture route', agentKind: 'acp', providerId, model: 'next',
    modelName: 'Next', sourceName: 'Fixture source', crossEngine: false,
  } satisfies ModelGroupSwitchOffer;
  const activeBinding = { selection, routeName: 'Fixture route', autoSwitch: true, pendingSwitch: true } as const;
  let binding: ReturnType<SwitchProjection['projectBinding']> = activeBinding;
  let sdkSessionId: string | null = 'fixture-native-session';
  const patches: unknown[] = [];
  const f = await fixture(t, {
    readOffer: async () => offer,
    projectBinding(id, target) {
      assert.equal(id, sessionId);
      assert.deepEqual(target, { agentKind: 'acp', providerId, model: 'current', agentDeviceId: null, pendingModelChoice: null, sdkSessionId });
      return binding;
    },
    broadcast(id, patch) {
      assert.equal(id, sessionId);
      patches.push(patch);
    },
  });
  f.sql.prepare('INSERT INTO sessions(id, agent_kind, provider_id, model, sdk_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)')
    .run(sessionId, 'acp', providerId, 'current', sdkSessionId);
  const request = f.request('a');
  assert.equal(await request.refresh('model-groups:apply-switch-offer', { sessionId, offer }), 'switched');
  binding = null;
  sdkSessionId = null;
  f.sql.prepare('UPDATE sessions SET sdk_session_id = ? WHERE id = ?').run(sdkSessionId, sessionId);
  assert.equal(await request.refresh('model-groups:apply-switch-offer', { sessionId, offer }), 'switched');
  assert.deepEqual(patches, [
    { modelGroupBinding: activeBinding, modelGroupCurrentBinding: null },
    { modelGroupBinding: null, modelGroupCurrentBinding: null },
  ]);
});

test('revocation after the encrypted temporary write prevents publication and removes the temporary', async t => {
  const f = await fixture(t);
  const write = fs.writeFileSync;
  let temporaryWrites = 0;
  const instrument = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (String(args[0]).includes('.enc.tmp-')) {
      temporaryWrites++;
      f.documents.set('a', {});
    }
  });
  try { await assert.rejects(f.request('a').rotate()); } finally { instrument.mock.restore(); }
  assert.equal(temporaryWrites, 1);
  assert.equal(f.control.writes, 1);
  assert.equal(f.config.builtinStore.get('xd'), 'initial');
  assert.ok(fs.readdirSync(path.join(f.profile, 'safe-storage')).every(name => !name.includes('.tmp-')));
});

test('a login during the automatic gateway listing cancels the old price and exchange rate publication', async t => {
  const f = await fixture(t);
  const entered = pause(), release = pause();
  f.control.onCatalog = async () => { entered.resume(); await release.pending; };
  const old = f.request('a').refresh('maker:provider:models-auto-refresh', 'providers-open');
  const rejected = assert.rejects(old);
  await entered.pending;
  assert.deepEqual(await f.request('b').login('xd', { loginKey: 'latest' }).done, { ok: true });
  release.resume();
  await rejected;
  assert.deepEqual([f.control.prices, f.control.rates, f.control.projections], [0, 0, 0]);
});

test('connected XD auto-refresh reuses the listing catalog fetch while manual refresh still forces a fetch', async t => {
  const f = await fixture(t);
  f.control.providers = [{ id: 'xd', source: 'builtin', connected: true } as ProviderView];
  assert.deepEqual(await f.request('a').refresh('maker:provider:models-auto-refresh', 'providers-open'), { ok: true });
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices, f.control.projections], [1, 1, 1, 1]);
  assert.deepEqual(await f.request('a').refresh('maker:provider:models-refresh', 'xd'), { ok: true, providerId: 'xd' });
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices, f.control.projections], [2, 2, 2, 2]);
});

test('XD catalog fetch failures reject manual refresh and record failure cooldown for automatic retries', async t => {
  const f = await fixture(t);
  const refreshed: string[] = [];
  f.control.providers = [
    { id: 'xd', source: 'builtin', connected: true } as ProviderView,
    { id: 'anthropic', source: 'builtin', connected: true } as ProviderView,
  ];
  f.control.onRefreshProvider = async id => { refreshed.push(id); };
  f.control.onCatalog = async () => { throw new Error('gateway timeout'); };
  assert.deepEqual(await f.request('a').refresh('maker:provider:models-auto-refresh', 'providers-open'), { ok: true });
  assert.deepEqual(refreshed, ['anthropic']);
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices], [1, 0, 0]);
  f.control.onCatalog = async () => {};
  assert.deepEqual(await f.request('a').refresh('maker:provider:models-auto-refresh', 'network-restored'), { ok: true });
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices], [2, 1, 1]);
  assert.deepEqual(await f.request('a').refresh('maker:provider:models-auto-refresh', 'network-restored'), { ok: true });
  assert.equal(f.control.fetches, 2);
  f.control.onCatalog = async () => { throw new Error('gateway timeout'); };
  await assert.rejects(f.request('a').refresh('maker:provider:models-refresh', 'xd'), /model list refresh failed for 'xd'/);
  assert.deepEqual([f.control.fetches, f.control.rates, f.control.prices], [3, 1, 1]);
});

test('automatic refresh leaves a disabled standalone Codex account out of the request stage until it is enabled', async t => {
  const f = await fixture(t);
  const id = 'openai-12345678';
  f.control.providers = [{ id, name: 'Fixture', connected: true, source: 'user', agents: ['codex'], models: {},
    auth: { method: 'oauth', native: 'codex' } } as unknown as ProviderView];
  setProviderDisabled(id, true);
  await f.request('a').refresh('maker:provider:models-auto-refresh', 'providers-open');
  assert.deepEqual(f.control.requested, []);
  setProviderDisabled(id, false);
  await f.request('a').refresh('maker:provider:models-auto-refresh', 'providers-open');
  assert.deepEqual(f.control.requested, [id]);
});
