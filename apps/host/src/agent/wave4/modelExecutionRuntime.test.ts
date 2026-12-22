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
import { getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostProviderConfig } from '../provider-config.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { createModelExecutionRuntime } from './modelExecutionRuntime.js';
import { persistSessionFieldsWith } from '../../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { createHandleSetModel, type SessionRuntimeSelectionPorts } from '../../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.js';
import { createSessionRuntimeFallback } from '../../../../desktop/src/main/maker-ipc/sessionRuntimeFallback.js';
import type { ModelGroupSwitchOffer } from '../../../../desktop/src/shared/modelGroups.js';

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  await fs.promises.mkdir(source);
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

  const documents = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  const admission = gate.admission;
  const state = { realm: 'global', hold() { held = true; generation++; }, resume() { held = false; },
    generation: () => generation, held: () => held, owner, client, profile, db: opened.db };
  const ports = { documents, realm: () => state.realm, admission: () => admission,
    authority: { readOwnerStamp: () => state.owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: state.generation, assertWritable: () => admission.assertCurrent() } };
  function request(document = 'a', bound = document) {
    const checks: Array<() => boolean> = [];
    const life = new AbortController();
    const caller: HostIpcHandlerContext = {
      caller: 'local', callerDocument: document, owner: { ...owner }, signal: new AbortController().signal,
      assertCallerAuthorized() { life.signal.throwIfAborted(); }, registerReplyCheck: check => checks.push(check),
      onReplyFinished: release => context.after(release),
    };
    documents.bindAuthenticatedRequest(caller, { document: bound, signal: life.signal, owner: { ...owner }, connection: Symbol() });
    return { caller, close: () => life.abort(), valid: () => checks.length > 0 && checks.every(check => check()) };
  }
  const disk = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });

  const calls: string[] = [];
  const control = { before() {}, after() {}, providers: [] as ProviderView[], writes: 0 };
  const config = createHostProviderConfig({ profileDir: profile, ownerId: 'fixture', openExternal: unused,
    credentials: { ...disk, write(key, value, guard) { disk.write(key, value, guard); control.writes++; } } });
  t.after(() => config.close());
  const model = createHostModelAccess({ ownerId: 'fixture', region: 'global', readKey: () => config.builtinStore.get('xd'),
    writeKey: value => config.builtinStore.set('xd', value), publish() {  }, onKeyChanged() {},
    isProfileHeld: () => held, profileHoldGeneration: () => generation, async request(_path, method) {
      assert.equal(method, 'GET');
      return { endpoint: 'https://fixture.invalid', apiKey: 'initial' };
    } });
  await model.start();
  t.after(model.close);
  const catalog = createProviderCatalog({ readProviders: async () => control.providers,
    fetchModels: async () => { calls.push('xd'); control.before(); return { exchangeRate: 7, models: [] }; },
    readModels: () => [], applyModels() { calls.push('project'); control.after(); }, applyPricedModels() { calls.push('prices'); },
    applyExchangeRate() { calls.push('rates'); }, readHoldGeneration: () => generation, isProfileHeld: () => held });
  const provider = 'acp-plugin:test:harness';
  const published: string[] = [];

  const originalExec = client.exec;
  client.exec = async (sql, params, preSend) => {
    const result = await originalExec(sql, params, preSend);
    control.after();
    return result;
  };
  const persistSessionFields: SessionRuntimeSelectionPorts['persistSessionFields'] = (id, patch, options) => persistSessionFieldsWith({
    captureOwnerScope: () => null, isOwnerScopeCurrent: () => true, broadcastSessionPatched: () => { published.push('patch'); },
    applyContextWindowBudget: () => undefined,
  }, id, patch, options);
  const apply = createHandleSetModel(() => ({
    agentSwitchPending: {}, maker: { getSession: () => undefined }, canApplyAutomaticRuntimeSelection: () => true,
    captureSharedTaskSettingGuard: () => Object.assign(() => {}, { admit() {} }), assertReviewSettingsUnlocked: async () => {},
    agentSwitchDeps: { admitPluginEngineTarget: () => ({ model: 'new', effort: '' }) },
    persistSessionFields,
  } as unknown as SessionRuntimeSelectionPorts));
  const effective = { agentKind: 'acp' as const, model: 'old', providerId: provider, effort: null, fastMode: false };
  const offer = { agentKind: 'acp', model: 'new', providerId: provider, groupName: 'g',
    crossEngine: false, modelName: 'new', sourceName: 'Plugin', selection: { type: 'route', id: 'g' } } satisfies ModelGroupSwitchOffer;
  const fallback = createSessionRuntimeFallback({
    readSessionRuntimeProfiles: async () => ({ effective, control: { pending: null, generation: 0, visitedRoutes: [], fallbackHop: 0 } }),
    canApplyAutomaticRuntimeSelection: () => true, readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
    readModelGroupFallbackCandidate: async () => ({ candidate: { ...effective, model: 'new' } }),
    maker: { getSession: () => undefined },
    applySessionRuntimeSelection: (
      sid: string,
      model: string,
      pid: string | null | undefined,
      sel: Parameters<typeof apply>[4],
      opts: Parameters<typeof apply>[5],
    ) => apply(sid, model, pid, undefined, sel, opts),
    runtimeSelectionRequiresModelWindowConfirmation: () => false, log: { info() {}, warn() {} },
  } as unknown as Parameters<typeof createSessionRuntimeFallback>[0]);
  const sessionId = 'session';
  opened.db.prepare('INSERT INTO sessions(id,created_at,updated_at,status,model,provider_id,agent_kind) VALUES (?,1,1,?,?,?,?)')
    .run(sessionId, 'active', 'old', provider, 'acp');
  const file = path.join(root, 'model.json');
  const save = (id: string) => {
    fs.writeFileSync(file, JSON.stringify({ id }));
    calls.push(id);
    control.after();
    return true;
  };
  const discover = (id: string) => async () => {
    calls.push('request:' + id);
    control.before();
    return () => save(id);
  };
  const runtime = createModelExecutionRuntime({
    ...ports, modelAccess: model, config, listProviders: catalog,
    modelGroups: { handlers: { switchOffer: async () => { control.before(); return offer; } }, projectBinding: () => null },
    readRecovery: () => null, runtimeSelection: { fallback },
    projection: { broadcastSessionPatched: id => { published.push(id); }, observeControl: id => { calls.push(id); } },
    discovery: { anthropic: discover('anthropic'), openaiMedia: discover('images'), xai: discover('xai'), xaiMedia: discover('video') },
    catalog: async () => () => ({ changed: save('catalog') }),
    agentGraph: { maker: { async refreshAgentLocalModels(kind, options) {
      calls.push('rpc:' + kind);
      options!.assertCurrent!();
      if (kind === 'claude-code') options!.onSupportedModels!([]);
      else if (options!.onModelsListed) await options!.onModelsListed([]);
      options!.assertDeliveryCurrent!();
      return true;
    } } },
    subscription: id => id === 'claude-sub' ? 'anthropic' : id === 'codex-sub' ? 'openai' : null,
    prepareCodexModels: async id => { control.before(); return () => { save(id); }; },
    onClaudeModels: id => { save(id); },
  });
  t.after(runtime.dispose);
  return { control, calls, state, file, runtime, request, published, payload: { sessionId, offer },
    use: () => runtime.forDocument(request().caller), release: gate.release };
}

const manual = 'maker:provider:models-refresh';
const auto = 'maker:provider:models-auto-refresh';
const discover = 'maker:provider:models-rediscover';
const apply = 'model-groups:apply-switch-offer';

test('one owner coordinator shares cooldown across documents and executes the four builtin paths', async t => {
  const f = await fixture(t);
  f.control.providers = [{ id: 'anthropic', connected: true, source: 'builtin' } as ProviderView];
  await f.use().refresh(auto, 'providers-open');
  await f.runtime.forDocument(f.request('b').caller).refresh(auto, 'providers-open');
  assert.equal(f.calls.filter(id => id === 'anthropic').length, 1);
  f.calls.length = 0;
  await f.use().refresh(manual, 'xd');
  for (const stage of ['xd', 'prices', 'rates', 'project']) assert.equal(f.calls.filter(id => id === stage).length, 1);
  f.calls.length = 0;
  await f.use().refresh(manual, 'openai');
  await f.use().refresh(manual, 'xai');
  assert.deepEqual(f.calls, ['catalog', 'rpc:codex', 'request:images', 'images', 'catalog', 'request:xai', 'xai', 'request:video', 'video']);
  await f.use().refresh(discover, 'claude-sub');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')), { id: 'claude-sub' });
});

test('delivery after Codex commit tolerates hold but not a retired document, lease or database', async t => {
  const f = await fixture(t);
  assert.throws(() => f.runtime.forDocument(f.request('b', 'a').caller));
  const doc = f.request();
  f.control.after = f.state.hold;
  assert.deepEqual(await f.runtime.forDocument(doc.caller).refresh(discover, 'codex-sub'), { ok: true });
  assert.ok(doc.valid());
  assert.throws(f.use);
  f.state.resume();
  doc.close();
  assert.equal(doc.valid(), false);
  const db = f.request();
  f.runtime.forDocument(db.caller);
  setCurrentDbClient(f.state.client, 'fixture');
  assert.equal(db.valid(), false);
  assert.throws(f.use);
});

test('an expired owner never publishes discovery bytes after the last asynchronous read', async t => {
  const f = await fixture(t);
  f.control.before = f.state.hold;
  await assert.rejects(f.use().refresh(manual, 'anthropic'));
  assert.ok(!fs.existsSync(f.file));
  f.state.resume();
  const doc = f.request();
  f.control.before = doc.close;
  await assert.rejects(f.runtime.forDocument(doc.caller).refresh(discover, 'codex-sub'));
  assert.ok(!fs.existsSync(f.file));
  f.control.before = () => { f.state.owner = { ...f.state.owner, ownerGeneration: f.state.owner.ownerGeneration + 1 }; };
  await assert.rejects(f.use().refresh(manual, 'anthropic'));
  assert.ok(!fs.existsSync(f.file));
});

test('switch offer reaches SQLite and control projection once despite a hold at commit', async t => {
  const f = await fixture(t);
  const model = () => f.state.db.prepare('SELECT model FROM sessions WHERE id=?').pluck().get('session');
  f.control.before = f.state.hold;
  await assert.rejects(f.use().refresh(apply, f.payload));
  assert.equal(model(), 'old');
  assert.deepEqual(f.published, []);
  f.state.resume();
  f.control.before = () => {};
  f.control.after = f.state.hold;
  const doc = f.request();
  assert.equal(await f.runtime.forDocument(doc.caller).refresh(apply, f.payload), 'switched');
  assert.equal(model(), 'new');
  assert.ok(doc.valid());
  assert.deepEqual(f.calls, ['session']);
  assert.deepEqual(f.published, ['patch', 'session']);
  await f.release();
  assert.equal(doc.valid(), false);
});

test('automatic XD catalog publication settles a hold without starting another provider', async t => {
  const f = await fixture(t);
  f.control.providers = ['xd', 'anthropic'].map(id => ({ id, connected: true, source: 'builtin' } as ProviderView));
  const doc = f.request();
  f.control.after = () => { if (f.calls.at(-1) === 'project') f.state.hold(); };
  assert.deepEqual(await f.runtime.forDocument(doc.caller).refresh(auto, 'providers-open'), { ok: true });
  assert.equal(f.calls.filter(name => name === 'project').length, 1);
  assert.ok(!f.calls.includes('request:anthropic'));
  assert.ok(doc.valid());
  f.runtime.dispose();
  assert.equal(doc.valid(), false);
});
