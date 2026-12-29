import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { withGhostInstallLock } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { readUsageHistory, readUsageHistorySummary } from '../../../../../desktop/src/main/plugin-usage/historyReadCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { PluginViewUsageActivation } from '../../../../../desktop/src/shared/pluginUsage.js';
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
import { createPluginUsageRuntime } from './usage.js';

const ownerId = 'plugin-view-owner';
const manifestId = 'view-usage-test';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const base = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'p04-')));
  cleanup.after(() => fs.rm(base, { recursive: true, force: true }));
  const original = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  cleanup.after(() => {
    if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = original;
  });
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  const importSource = path.join(base, 'retired');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(importSource);
  const layout = hostRuntimeLayout();
  const state = { held: false, holdGeneration: 0, authorized: true, cutover: true, realm: 'https://example.invalid' };
  const occupancy = await admitHostProfile(profileDir, layout.drizzleDir, {
    target: profileDir, importSource,
    assertCurrent() { if (!state.cutover) throw new Error('cutover changed'); },
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  configureAppDataDir(path.join(base, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profileDir, ownerId, trustedSeedRoots: [path.join(base, 'seeds')] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const db = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = db.db;
  const client = createDbClientForHandle({ db: raw, drizzle: db.drizzle });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); raw.close(); });
  const reports: HostPluginRecordedUsage[] = [];
  const reporting = { invalidations: 0 };
  const pluginInvocations: HostPluginInvocationRuntimeCarrier = {
    prepareInvocation: () => assert.fail('prepareInvocation'), acceptInvocation: () => assert.fail('acceptInvocation'),
    prepareTool: () => null, runtimeState() {}, dispose() {}, async close() {},
    reportRecorded: usage => { reports.push(usage); },
    invalidateReporting: () => { reporting.invalidations++; },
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
  async function archive(version: string) {
    return writeTestCindyPackage(path.join(base, version + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: manifestId, name: 'Usage', kind: 'chip', version,
      entry: 'main.js', panel: { html: 'panel.html' },
    }, { 'main.js': '', 'panel.html': '<p>test</p>' });
  }
  const file = await archive('1.0.0');
  async function install(namespace: string | null) {
    const result = await manager.install(file, { namespace, uiCapabilityApproved: true });
    assert.ok('ghost' in result, JSON.stringify(result));
    const { ghost } = result;
    assert.equal(ghost.approval.state, 'approved');
    return { instanceId: installedGhostStoragePart(ghost), revision: ghost.approval.revision };
  }
  const root = await install(null);
  async function upgrade() {
    const expectedInstalledApproval = ghostInstallApprovalToken(runtime.getGhostReadOnly(root.instanceId)!.approval);
    const result = await manager.update(await archive('1.0.1'), { namespace: null, uiCapabilityApproved: true, expectedInstalledApproval });
    assert.ok('ghost' in result, JSON.stringify(result));
    const { ghost } = result;
    assert.equal(ghost.approval.state, 'approved');
    return { instanceId: installedGhostStoragePart(ghost), revision: ghost.approval.revision };
  }

  const documents = createHostDocumentRegistry();
  const registry = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  function window() {
    const stream = new AbortController();
    const scope = { instance: 'test-host', document: randomUUID(), owner, stream: { id: randomUUID(), signal: stream.signal } };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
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
      return { caller, abort: () => controller.abort(), finish: () => finish.forEach(done => done()),
        deliver: () => checks.length > 0 && checks.every(check => check()) };
    }
    const connection = Symbol();
    return { request, disconnect: () => stream.abort(), retire: () => documents.control(scope, 'retire', 0, ticket, 0) };
  }
  const first = window(), second = window();
  const refreshes: Array<PluginViewUsageActivation & { subjectId: string }> = [];
  const count = () => raw.prepare('SELECT COUNT(*) FROM plugin_usage_events').pluck().get();
  const subjects = () => raw.prepare('SELECT COUNT(*) FROM plugin_usage_subjects').pluck().get();
  const deps: Parameters<typeof createPluginUsageRuntime>[0] = {
    profileDir, lease: () => lease, plugins: () => runtime, pluginBaseUrl: () => state.realm,
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.holdGeneration, assertWritable: () => lease.assertCurrent(),
    },
    captureDocument: (caller, guard) => registry.capture(caller, getActiveDataOwnerPushStamp, guard),
    onUsageRecorded(event) {
      assert.equal(raw.inTransaction, false);
      assert.equal(raw.prepare('SELECT subject_id FROM plugin_usage_events WHERE call_id=?').pluck().get(event.eventId), event.subjectId);
      refreshes.push(event);
    },
  };
  const { recordViewActivation: record } = createPluginUsageRuntime(deps);
  const event = (): PluginViewUsageActivation => ({ ...root, owner, kind: 'panel', source: 'user', eventId: randomUUID() });
  function hold() { state.held = true; state.holdGeneration++; }
  return {
    raw, client, deps, runtime, install, upgrade, state, lease, first, second, record, count, subjects, refreshes, event, hold,
    reports, reporting,
  };
}

test('two approved instances of one manifest have distinct usage subjects and one refresh per activation', async t => {
  const f = await fixture(t);
  const a = f.event();
  const b = { ...f.event(), ...await f.install('acme'), source: 'automatic' as const };
  assert.notEqual(a.instanceId, b.instanceId);
  await f.record(f.first.request().caller, a);
  await f.record(f.second.request().caller, b);
  assert.equal(f.count(), 2);
  const history = await readUsageHistory(f.client);
  assert.deepEqual(history.map(row => row.ghostId).sort(), [a.instanceId, b.instanceId].sort());
  assert.equal(new Set(history.map(row => row.subjectId)).size, 2);
  for (const [index, event] of [a, b].entries()) {
    const row = history.find(item => item.ghostId === event.instanceId)!;
    assert.deepEqual(f.refreshes[index], { ...event, subjectId: row.subjectId });
    assert.equal((await readUsageHistorySummary(f.client, row.subjectId, 'fixture', Date.now()))?.totalCalls, 0);
    assert.deepEqual(f.raw.prepare('SELECT entry_kind,tool_name,version,session_id FROM plugin_usage_events WHERE call_id=?')
      .get(event.eventId), { entry_kind: 'panel', tool_name: 'panel', version: '1.0.0', session_id: null });
  }
  assert.deepEqual(f.reports.map(({ pluginId, identity, subjectId, kind, source }) => ({ pluginId, ghostId: identity.ghostId, subjectId, kind, source })),
    [a, b].map((event, index) => ({
      pluginId: event.instanceId, ghostId: event.instanceId, subjectId: f.refreshes[index]!.subjectId, kind: 'panel', source: event.source,
    })));
});

test('concurrent eventId replay and a fresh runtime do not even rebind the subject', async t => {
  const f = await fixture(t);
  const event = f.event();
  await Promise.all([f.first, f.second].map(view => f.record(view.request().caller, event)));
  const before = f.raw.prepare('SELECT total_changes()').pluck().get();
  await createPluginUsageRuntime(f.deps).recordViewActivation(f.second.request().caller, event);
  assert.equal(f.raw.prepare('SELECT total_changes()').pluck().get(), before);
  assert.equal(f.count(), 1);
  assert.equal(f.refreshes.length, 1);
  assert.equal(f.reports.length, 1);
});

test('an old approval cannot activate an upgraded instance', async t => {
  const f = await fixture(t);
  const old = f.event();
  const replacement = await f.upgrade();
  assert.equal(replacement.instanceId, old.instanceId);
  assert.notEqual(replacement.revision, old.revision);
  await assert.rejects(f.record(f.first.request().caller, old));
  assert.equal(f.subjects(), 0);
  await f.record(f.second.request().caller, { ...old, ...replacement });
  assert.equal(f.count(), 1);
});

test('untrusted caller, wrong owner, invalid source and undeclared views fail before binding', async t => {
  const f = await fixture(t);
  const good = f.event();
  for (const patch of [
    { owner: { ...good.owner, dataOwnerId: 'other' } },
    { owner: { ...good.owner, ownerGeneration: good.owner.ownerGeneration + 1 } },
    { source: 'tool' }, { eventId: 'invalid' }, { kind: 'main-view' }, { kind: 'task-view' }, { kind: 'tool' },
  ]) await assert.rejects(f.record(f.first.request().caller, { ...good, ...patch }));
  const request = f.first.request();
  await assert.rejects(f.record({ ...request.caller }, good));
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'ghosts:record-view-activation' },
    () => f.record(request.caller, good)));
  request.abort();
  await assert.rejects(f.record(request.caller, good));
  assert.equal(f.subjects(), 0);
  assert.deepEqual(f.refreshes, []);
  assert.deepEqual(f.reports, []);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Request = ReturnType<Fixture['first']['request']>;
const changes: Record<string, (f: Fixture, r: Request) => void> = {
  hold: f => f.hold(),
  generation: f => { f.state.holdGeneration++; },
  database: f => setCurrentDbClient(f.client, ownerId),
  account: () => { commitVolatileAppSession('cloud', 'other', true); },
  ownerEpoch: () => { commitVolatileAppSession('cloud', ownerId, true); },
  lease: f => f.lease.release(),
  retirement: f => f.first.retire(),
  disconnect: f => f.first.disconnect(),
  finish: (_, request) => request.finish(),
  abort: (_, request) => request.abort(),
  realm: f => { f.state.realm = 'https://other.invalid'; },
  cutover: f => { f.state.cutover = false; },
  runtime: f => { f.deps.plugins = () => null; },
};

test('upgrade while queued invalidates the original approval before binding', async t => {
  const f = await fixture(t);
  const event = f.event();
  const upgrade = withGhostInstallLock(manifestId, () => f.upgrade());
  const outcome = assert.rejects(f.record(f.first.request().caller, event));
  const replacement = await upgrade;
  assert.notEqual(replacement.revision, event.revision);
  await outcome;
  assert.equal(f.count(), 0);
  assert.equal(f.subjects(), 0);
  assert.deepEqual(f.refreshes, []);
});

test('queued activation rejects a hold generation change under the installation lock', async t => {
  const f = await fixture(t);
  const event = f.event();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const blocker = withGhostInstallLock(manifestId, () => wait);
  const outcome = assert.rejects(f.record(f.first.request().caller, event));
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.subjects(), 0);
    f.state.holdGeneration++;
  } finally {
    release();
    await blocker;
  }
  await outcome;
  assert.equal(f.count(), 0);
  assert.deepEqual(f.refreshes, []);
});

test('write admission before dispatch rejects hold without creating any subject', async t => {
  const f = await fixture(t);
  f.hold();
  await assert.rejects(f.record(f.first.request().caller, f.event()));
  assert.equal(f.subjects(), 0);
  assert.equal(f.count(), 0);
  assert.deepEqual(f.refreshes, []);
  assert.deepEqual(f.reports, []);
});

test('a desktop hold cuts the usage reporter at once and the paused runtime forwards no recorded usage', async t => {
  const f = await fixture(t);
  await f.record(f.first.request().caller, f.event());
  assert.equal(f.reports.length, 1);
  assert.equal(f.reporting.invalidations, 0);
  f.runtime.pauseForDesktop('HOST_PROFILE_IN_USE_BY_DESKTOP: fixture profile in use');
  assert.equal(f.reporting.invalidations, 1);
  f.runtime.reportRecordedUsage(f.reports[0]!);
  assert.equal(f.reports.length, 1);
});

for (const key of ['hold', 'generation', 'database', 'account', 'retirement', 'abort', 'runtime']) {
  test(`before commit rolls back binding and event on ${key}`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    let observed = 0;
    f.raw.function('lose_access', () => {
      observed++;
      changes[key](f, request);
      return 1;
    });
    f.raw.exec('CREATE TEMP TRIGGER lose_writer AFTER INSERT ON plugin_usage_events BEGIN SELECT lose_access(); END');
    await assert.rejects(f.record(request.caller, f.event()));
    assert.equal(observed, 1);
    assert.equal(f.count(), 0);
    assert.equal(f.subjects(), 0);
    assert.deepEqual(f.refreshes, []);
    assert.deepEqual(f.reports, []);
  });
}

function afterCommit(f: Fixture, change: () => void) {
  const run = f.client.withMemberDatabase!;
  f.client.withMemberDatabase = operation => {
    const result = run(operation);
    assert.equal(f.raw.inTransaction, false);
    assert.equal(f.count(), 1);
    change();
    return result;
  };
}

test('after commit only hold still delivers and retries never duplicate the notification', async t => {
  const f = await fixture(t);
  const request = f.first.request();
  const event = f.event();
  afterCommit(f, f.hold);
  await f.record(request.caller, event);
  assert.equal(request.deliver(), true);
  assert.equal(f.refreshes.length, 1);
  assert.equal(f.count(), 1);
  f.state.held = false;
  await f.record(f.second.request().caller, event);
  assert.equal(f.refreshes.length, 1);
  assert.equal(f.count(), 1);
  f.first.retire();
  assert.equal(request.deliver(), false);
});

for (const key of ['account', 'ownerEpoch', 'database', 'lease', 'retirement', 'disconnect', 'finish', 'abort', 'realm', 'cutover', 'runtime']) {
  test(`after commit refuses delivery on ${key}`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    afterCommit(f, () => changes[key](f, request));
    await assert.rejects(f.record(request.caller, f.event()));
    assert.equal(f.count(), 1);
    assert.equal(request.deliver(), false);
    assert.deepEqual(f.refreshes, []);
    assert.equal(f.reports.length, key === 'account' || key === 'ownerEpoch' ? 0 : 1, key);
  });
}

test('a lost refresh receipt cannot replay a committed activation', async t => {
  const f = await fixture(t);
  const original = f.deps.onUsageRecorded;
  f.deps.onUsageRecorded = event => { original(event); throw new Error('delivery lost'); };
  const event = f.event();
  await assert.rejects(f.record(f.first.request().caller, event), /delivery lost/);
  await f.record(f.second.request().caller, event);
  assert.equal(f.count(), 1);
  assert.equal(f.refreshes.length, 1);
  assert.equal(f.reports.length, 1);
});
