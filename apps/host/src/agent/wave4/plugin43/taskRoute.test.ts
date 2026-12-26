import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { createGhostKvStore } from '../../../../../desktop/src/main/cindy-brain/ghostKvStore.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { handleGhostModelsRequest } from '../../../../../desktop/src/main/cindy-brain/runtime/ghostModelsEndpoint.js';
import { GhostSubscriptionGateway } from '../../../../../desktop/src/main/cindy-brain/subscriptionGateway.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken, type GhostPipeEventPush } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import type { HostPluginInvocationRuntimeCarrier, HostPluginRecordedUsage } from '../../../plugins/pluginInvocationLedgerCore.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createPluginTaskRouteRuntime, type TaskRouteCatalog, type TaskRouteUsage } from './taskRoute.js';

const ownerId = 'plugin-route-owner';
const manifestId = 'task-route-test';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const base = { agentKind: 'codex', providerId: 'provider', model: 'model' } as const;
const input = { modelId: 'auto', text: 'fixture', attachmentCount: 0, route: base };
const views = [{
  id: 'provider', source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
  models: { codex: [{ id: 'model', name: 'Fixture model', mode: 'chat', efforts: ['high'] }] },
}] as unknown as ProviderView[];
type Verdict = Record<string, unknown> | null;

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'p12-')));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));
  const original = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  cleanup.after(() => {
    if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = original;
  });
  const profileDir = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'retired');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(importSource);
  const layout = hostRuntimeLayout();
  const state = { held: false, holdGeneration: 0, authorized: true, cutover: true, realm: 'https://example.invalid' };
  const occupancy = await admitHostProfile(profileDir, layout.drizzleDir, {
    target: profileDir, importSource,
    assertCurrent() { if (!state.cutover) throw new Error('cutover changed'); },
    verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.after(occupancy.release);
  const lease = occupancy.admission!;
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  configureAppDataDir(path.join(root, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profileDir, ownerId, trustedSeedRoots: [path.join(root, 'seeds')] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const db = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath });
  const raw = db.db;
  const client = createDbClientForHandle({ db: raw, drizzle: db.drizzle });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); raw.close(); });
  const reports: HostPluginRecordedUsage[] = [];
  const pluginInvocations: HostPluginInvocationRuntimeCarrier = {
    prepareInvocation: () => assert.fail('prepareInvocation'), acceptInvocation: () => assert.fail('acceptInvocation'),
    prepareTool: () => null, runtimeState() {}, dispose() {}, async close() {},
    reportRecorded: usage => { reports.push(usage); },
  };
  const runtime = await createHostPluginRuntime({
    profileDir, ownerId, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write: () => assert.fail('credential write'), remove: () => assert.fail('credential removal') },
    getLoginEmail: () => null, getUser: () => null, getSession: () => undefined, invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  assert.equal(runtime.bindInvocations(pluginInvocations), true);
  const archive = (version: string) => writeTestCindyPackage(path.join(root, version + '.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.122-beta', id: manifestId, name: 'Router', kind: 'chip', version, entry: 'main.js',
    subscribe: { hooks: ['will-start-task'] }, models: { types: ['route'] },
  }, { 'main.js': '' });
  const store = createGhostKvStore({ getRootDir: () => runtime.root('ghost-published-models'), log });
  async function install(namespace: string | null, approvedControlPoints = ['will-start-task'] as const) {
    const result = await manager.install(await archive('1.0.0'), { namespace, approvedControlPoints: [...approvedControlPoints] });
    assert.ok('ghost' in result, JSON.stringify(result));
    const id = installedGhostStoragePart(result.ghost);
    const published = await handleGhostModelsRequest({ ghostId: id, method: 'PUT', isCurrent: () => true, store, onChanged() {},
      readBodyText: async () => JSON.stringify({ models: [{ id: 'auto', name: 'Auto', target: { type: 'route' } }] }),
      needs: () => result.ghost.manifest.models });
    assert.equal(published.status, 200);
    return id;
  }
  const id = await install(null);
  async function upgrade() {
    const expectedInstalledApproval = ghostInstallApprovalToken(runtime.getGhostReadOnly(id)!.approval);
    const result = await manager.update(await archive('1.0.1'), { namespace: null, approvedControlPoints: ['will-start-task'], expectedInstalledApproval });
    assert.ok('ghost' in result, JSON.stringify(result));
  }

  const sends: string[] = [];
  const hooks: string[] = [];
  const control = { verdict: { action: 'route', route: { ...base, effort: 'high' }, reason: 'fixture' } as Verdict, onSend: () => {} };
  const gateway = new GhostSubscriptionGateway({
    listGhosts: () => runtime.availableGhosts(), isRunning: () => true, now: () => Date.now(), async wake() {},
    sendToGhost(ghostId: string, envelope: GhostPipeEventPush) {
      assert.equal(envelope.name, 'will-start-task');
      sends.push(ghostId);
      hooks.push(envelope.hookId!);
      control.onSend();
      const verdict = control.verdict;
      if (verdict) setImmediate(() => gateway.handleVerdict(ghostId, { type: 'event-verdict', hookId: envelope.hookId, ...verdict }));
    },
  });
  const catalogCalls: string[] = [];
  const harness = new Map<string, boolean>();
  const remote = new Map<string, ProviderView[]>([['desk', views]]);
  const catalog: TaskRouteCatalog = {
    localViews: async () => { catalogCalls.push('local'); return views; },
    localAgents: () => ['codex', 'claude-code'],
    remoteViews: async deviceId => { catalogCalls.push('remote:' + deviceId); return remote.get(deviceId) ?? []; },
    harnessInstalled: async (agent, deviceId) => {
      catalogCalls.push('harness:' + agent + '@' + (deviceId ?? 'local'));
      return harness.get(deviceId ?? 'local') ?? true;
    },
  };

  const documents = createHostDocumentRegistry();
  const registry = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  function window() {
    const stream = new AbortController();
    const scope = { instance: 'test-host', document: randomUUID(), owner, stream: { id: randomUUID(), signal: stream.signal } };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    const connection = Symbol();
    cleanup.after(() => stream.abort());
    function request() {
      const controller = new AbortController();
      const checks: Array<() => boolean> = [];
      const finish: Array<() => void> = [];
      const caller: HostIpcHandlerContext = {
        owner, caller: 'local', callerDocument: scope.document, signal: controller.signal,
        assertCallerAuthorized() { getHostDocumentLifetime(caller); },
        registerReplyCheck: check => checks.push(check), onReplyFinished: done => finish.push(done),
      };
      documents.bind(caller, scope, ticket, () => state.authorized, false, []);
      registry.bindAuthenticatedRequest(caller, { connection, document: scope.document, owner, signal: getHostDocumentLifetime(caller) });
      return { caller, abort: () => controller.abort(), deliver: () => checks.length > 0 && checks.every(check => check()) };
    }
    return { request, disconnect: () => stream.abort(), retire: () => documents.control(scope, 'retire', 0, ticket, 0) };
  }
  const first = window(), second = window();
  const usages: TaskRouteUsage[] = [];
  const deps: Parameters<typeof createPluginTaskRouteRuntime>[0] = {
    profileDir, lease: () => lease, plugins: () => runtime, gateway: () => gateway, catalog: () => catalog,
    pluginBaseUrl: () => state.realm,
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.holdGeneration, assertWritable: () => lease.assertCurrent(),
    },
    captureDocument: (caller, guard) => registry.capture(caller, getActiveDataOwnerPushStamp, guard),
    onUsageRecorded(usage) {
      assert.equal(raw.inTransaction, false);
      usages.push(usage);
    },
    warn() {},
  };
  const { route } = createPluginTaskRouteRuntime(deps);
  const answer = (verdict: Record<string, unknown>) =>
    gateway.handleVerdict(id, { type: 'event-verdict', hookId: hooks.at(-1), ...verdict });
  const events = () => raw.prepare(
    'SELECT e.entry_kind, e.tool_name, s.ghost_id FROM plugin_usage_events e JOIN plugin_usage_subjects s ON s.id = e.subject_id')
    .all() as Array<{ entry_kind: string; tool_name: string; ghost_id: string }>;
  function hold() { state.held = true; state.holdGeneration++; }
  return {
    raw, client, deps, runtime, manager, install, upgrade, state, lease, first, second, route, id, sends, control, cleanup,
    harness, remote, catalogCalls, usages, events, hold, answer, reports,
    call: (caller: HostIpcHandlerContext, data: unknown = input, plugin: string = id) => route(caller, plugin, data),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Request = ReturnType<Fixture['first']['request']>;

test('a published local route is screened once, routed with effort, delivered and recorded once', async t => {
  const f = await fixture(t);
  const request = f.first.request();
  assert.deepEqual(await f.call(request.caller), {
    outcome: 'routed', pluginName: 'Router', modelName: 'Fixture model', route: { ...base, effort: 'high' }, reason: 'fixture',
  });
  assert.deepEqual(f.sends, [f.id]);
  assert.deepEqual(f.catalogCalls, ['local', 'harness:codex@local']);
  assert.deepEqual(f.events(), [{ entry_kind: 'control-point', tool_name: 'control-point', ghost_id: f.id }]);
  assert.equal(f.usages.length, 1);
  assert.equal(f.usages[0]!.instanceId, f.id);
  assert.deepEqual(f.reports.map(({ pluginId, identity, subjectId, kind, source }) => ({ pluginId, ghostId: identity.ghostId, subjectId, kind, source })),
    [{ pluginId: f.id, ghostId: f.id, subjectId: f.usages[0]!.subjectId, kind: 'control-point', source: 'user' }]);
  assert.equal(request.deliver(), true);
});

test('a remote device route reads the remote catalog and checks the remote Harness', async t => {
  const f = await fixture(t);
  const route = { ...base, agentDeviceId: 'desk' };
  f.control.verdict = { action: 'route', route, reason: 'remote' };
  const result = await f.call(f.first.request().caller);
  assert.deepEqual(result, { outcome: 'routed', pluginName: 'Router', modelName: 'Fixture model', route, reason: 'remote' });
  assert.deepEqual(f.catalogCalls, ['local', 'remote:desk', 'harness:codex@desk']);
  assert.equal(f.events().length, 1);
});

for (const [name, prepare, why] of [
  ['the plugin has no opinion', (f: Fixture) => { f.control.verdict = { action: 'allow' }; }, 'no-opinion'],
  ['the local Harness is missing', (f: Fixture) => { f.harness.set('local', false); }, 'unavailable-route'],
  ['the remote Harness is missing', (f: Fixture) => {
    f.control.verdict = { action: 'route', route: { ...base, agentDeviceId: 'desk' } };
    f.harness.set('desk', false);
  }, 'unavailable-route'],
  ['the remote device is unknown', (f: Fixture) => {
    f.control.verdict = { action: 'route', route: { ...base, agentDeviceId: 'gone' } };
  }, 'unavailable-route'],
  ['the routed model is not offered', (f: Fixture) => {
    f.control.verdict = { action: 'route', route: { ...base, model: 'missing' } };
  }, 'unavailable-route'],
] as const) {
  test(`${name} keeps the original model without usage`, async t => {
    const f = await fixture(t);
    prepare(f);
    const result = await f.call(f.first.request().caller);
    assert.equal(result.outcome, 'kept');
    assert.equal(result.outcome === 'kept' && result.why, why);
    assert.equal(result.modelName, 'Fixture model');
    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.events(), []);
    assert.deepEqual(f.usages, []);
  });
}

test('an unapproved control point or an unpublished model never dispatches', async t => {
  const f = await fixture(t);
  const silent = await f.install('acme', [] as never);
  const disabled = await f.call(f.first.request().caller, input, silent);
  assert.deepEqual(disabled.outcome === 'kept' && disabled.why, 'failed');
  const unpublished = await f.call(f.first.request().caller, { ...input, modelId: 'other' });
  assert.deepEqual(unpublished.outcome === 'kept' && unpublished.why, 'failed');
  const missing = await f.call(f.first.request().caller, input, 'missing@plugin');
  assert.equal(missing.outcome, 'kept');
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.events(), []);
});

for (const change of ['disable', 'upgrade', 'uninstall'] as const) {
  test(`${change} while the plugin is deciding drops the route without usage`, async t => {
    const f = await fixture(t);
    const paused = Promise.withResolvers<void>();
    const verdict = f.control.verdict!;
    f.control.verdict = null;
    f.control.onSend = () => paused.resolve();
    const result = f.call(f.first.request().caller);
    await paused.promise;
    const relId = installedGhostPhysicalRelId(f.runtime.getGhostReadOnly(f.id)!);
    if (change === 'disable') assert.deepEqual(await f.manager.setEnabled(relId, false), { ok: true });
    if (change === 'upgrade') await f.upgrade();
    if (change === 'uninstall') {
      await f.runtime.uninstall(f.id, ghostInstallApprovalToken(f.runtime.getGhostReadOnly(f.id)!.approval), () => {});
      assert.equal(f.runtime.getGhostReadOnly(f.id), null);
    }
    f.answer(verdict);
    const outcome = await result;
    assert.equal(outcome.outcome, 'kept');
    assert.deepEqual(f.events(), []);
    assert.deepEqual(f.usages, []);
    assert.deepEqual(f.reports, []);
  });
}

test('a hold before dispatch refuses without sending to the plugin', async t => {
  const f = await fixture(t);
  f.hold();
  await assert.rejects(f.call(f.first.request().caller));
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.catalogCalls, []);
  assert.deepEqual(f.events(), []);
});

test('a hold after dispatch still delivers the read-only route but records no usage', async t => {
  const f = await fixture(t);
  f.control.onSend = () => f.hold();
  const request = f.first.request();
  const result = await f.call(request.caller);
  assert.equal(result.outcome, 'routed');
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.usages, []);
  assert.deepEqual(f.reports, []);
  assert.equal(request.deliver(), true);
});

const changes: Record<string, (f: Fixture, r: Request) => void> = {
  hold: f => f.hold(),
  account: () => { commitVolatileAppSession('cloud', 'other', true); },
  switching: f => f.cleanup.after(beginAppSessionBoundary()),
  database: f => setCurrentDbClient(f.client, ownerId),
  lease: f => f.lease.release(),
  retirement: f => f.first.retire(),
  disconnect: f => f.first.disconnect(),
  abort: (_, request) => request.abort(),
  runtime: f => { f.deps.plugins = () => null; },
  close: f => { void f.runtime.close(); },
};

const refusal = (key: string) => key === 'account' || key === 'switching' ? /OWNER_CHANGED/ : /./;

for (const key of ['account', 'switching', 'database', 'lease', 'retirement', 'abort', 'runtime'] as const) {
  test(`after dispatch ${key} keeps the original model and refuses delivery`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    f.control.onSend = () => changes[key](f, request);
    await assert.rejects(f.call(request.caller), refusal(key));
    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.events(), []);
    assert.deepEqual(f.usages, []);
    assert.deepEqual(f.reports, []);
    assert.equal(request.deliver(), false);
  });
}

for (const key of ['hold', 'account', 'database', 'lease', 'retirement', 'abort', 'runtime'] as const) {
  test(`before the usage commit ${key} rolls back usage and refuses`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    let observed = 0;
    f.raw.function('lose_access', () => { observed++; changes[key](f, request); return 1; });
    f.raw.exec('CREATE TEMP TRIGGER lose_writer AFTER INSERT ON plugin_usage_events BEGIN SELECT lose_access(); END');
    await assert.rejects(f.call(request.caller));
    assert.equal(observed, 1);
    assert.deepEqual(f.events(), []);
    assert.deepEqual(f.usages, []);
    assert.deepEqual(f.reports, []);
  });
}

function afterCommit(f: Fixture, change: () => void) {
  const run = f.client.withMemberDatabase!;
  f.client.withMemberDatabase = operation => {
    const result = run(operation);
    assert.equal(f.raw.inTransaction, false);
    change();
    return result;
  };
}

test('after the usage commit a hold alone still delivers and records exactly once', async t => {
  const f = await fixture(t);
  const request = f.first.request();
  afterCommit(f, f.hold);
  assert.equal((await f.call(request.caller)).outcome, 'routed');
  assert.equal(f.events().length, 1);
  assert.equal(f.usages.length, 1);
  assert.equal(f.reports.length, 1);
  assert.equal(request.deliver(), true);
  f.first.retire();
  assert.equal(request.deliver(), false);
});

for (const key of ['account', 'switching', 'database', 'lease', 'retirement', 'disconnect', 'abort', 'runtime', 'close'] as const) {
  test(`after the usage commit ${key} refuses delivery without replaying usage`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    afterCommit(f, () => changes[key](f, request));
    await assert.rejects(f.call(request.caller), refusal(key));
    assert.equal(f.events().length, 1);
    assert.deepEqual(f.usages, []);
    assert.equal(f.reports.length, key === 'account' || key === 'switching' || key === 'close' ? 0 : 1, key);
    assert.equal(request.deliver(), false);
  });
}

test('retiring the window during a catalog read aborts the read and records nothing', async t => {
  const f = await fixture(t);
  const request = f.first.request();
  const inner = f.deps.catalog()!;
  let aborted: boolean | undefined;
  const reading: TaskRouteCatalog = {
    ...inner,
    localViews: async scope => { f.first.retire(); aborted = scope.signal.aborted; return inner.localViews(scope); },
  };
  f.deps.catalog = () => reading;
  await assert.rejects(f.call(request.caller));
  assert.equal(aborted, true);
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.usages, []);
  assert.deepEqual(f.reports, []);
  assert.equal(request.deliver(), false);
});

test('a retired window refuses while the other window keeps routing', async t => {
  const f = await fixture(t);
  const stale = f.first.request();
  f.first.retire();
  await assert.rejects(f.call(stale.caller));
  assert.throws(() => f.first.request(), /PERMISSION_DENIED/);
  const fresh = f.second.request();
  assert.equal((await f.call(fresh.caller)).outcome, 'routed');
  assert.equal(stale.deliver(), false);
  assert.equal(fresh.deliver(), true);
  assert.equal(f.sends.length, 1);
});

test('untrusted callers, other accounts, device links and invalid input never reach the plugin', async t => {
  const f = await fixture(t);
  const request = f.first.request();
  await assert.rejects(f.call({ ...request.caller }), /PERMISSION_DENIED|PRECONDITION_FAILED/);
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'ghosts:start-task:route' },
    () => f.call(f.first.request().caller)), /PERMISSION_DENIED/);
  const other = f.first.request();
  await assert.rejects(f.call({ ...other.caller, owner: { ...other.caller.owner, dataOwnerId: 'other' } } as HostIpcHandlerContext));
  for (const data of [null, { ...input, modelId: '' }, { ...input, route: { ...base, agentKind: 'acp' } }, { ...input, text: 3 }])
    await assert.rejects(f.call(f.first.request().caller, data), /INVALID_PARAMS/);
  await assert.rejects(f.call(f.first.request().caller, input, ''), /INVALID_PARAMS/);
  const revoked = f.second.request();
  f.state.authorized = false;
  await assert.rejects(f.call(revoked.caller));
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.events(), []);
  assert.deepEqual(f.reports, []);
});
