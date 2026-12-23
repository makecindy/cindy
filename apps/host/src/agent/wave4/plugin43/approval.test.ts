import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { withGhostInstallLock } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { WindowConfirmationBridge } from '../../../../../desktop/src/main/windowConfirmationBridge.js';
import { pluginUiPromptDeclined } from '../../../../../desktop/src/main/cindy-brain/pluginUiPreferences.js';
import { configureGhostSnapshotProcess } from '../../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { GhostInstallConsentRequest } from '../../../../../desktop/src/shared/ghostInstallConsent.js';
import { createRequestDocumentRegistry } from '../../../assembly/request-document.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createSnapshotProcess } from '../../../snapshot-process.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { createPluginApprovalRuntime } from './approval.js';

const ownerId = 'plugin-approval-owner';
const manifestId = 'view-approval-test';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };

async function fixture(t: TestContext, timeoutMs?: number) {
  const cleanup = lifoCleanup(t);
  const base = nodeFs.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'p06-')));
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
  const state = { held: false, holdGeneration: 0, authorized: true, cutover: true };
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
  const manager: ReturnType<typeof createHostGhostManager> = createHostGhostManager({
    userDataDir: profileDir, ownerId, trustedSeedRoots: [path.join(base, 'seeds')],
    onUninstallSourceState: (source, context) => runtime.cleanupUninstalledSource(source, context),
  });
  cleanup.after(() => manager.disposeNotificationIndex());
  const db = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = db.db;
  const client = createDbClientForHandle({ db: raw, drizzle: db.drizzle });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); raw.close(); });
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
  async function archive(version: string) {
    return writeTestCindyPackage(path.join(base, version + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.61', id: manifestId, name: 'Approval', kind: 'chip', version,
      entry: 'main.js', agent: { tasks: true, observe: true, companions: true, checks: true },
      tools: [{ name: 'open', description: 'Open' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://planner', file: 'ui/planner.html' }],
        tools: { open: { resourceUri: 'ui://planner' } } } },
    }, { 'main.js': '', 'ui/planner.html': '<p>test</p>' });
  }
  const file = await archive('1.0.0');
  async function install(namespace: string | null) {
    const result = await manager.install(file, { namespace, uiCapabilityApproved: false });
    assert.ok('ghost' in result, JSON.stringify(result));
    const { ghost } = result;
    assert.equal(ghost.approval.state, 'approved');
    return { instanceId: installedGhostStoragePart(ghost), revision: ghost.approval.revision };
  }
  const root = await install(null);
  async function upgrade() {
    const expectedInstalledApproval = ghostInstallApprovalToken(runtime.getGhostReadOnly(root.instanceId)!.approval);
    const result = await manager.update(await archive('1.0.1'), { namespace: null, uiCapabilityApproved: false, expectedInstalledApproval });
    assert.ok('ghost' in result, JSON.stringify(result));
    const { ghost } = result;
    assert.equal(ghost.approval.state, 'approved');
    return { instanceId: installedGhostStoragePart(ghost), revision: ghost.approval.revision };
  }

  const documents = createHostDocumentRegistry();
  const registry = createRequestDocumentRegistry();
  const owner = getActiveDataOwnerPushStamp();
  function window(id: number) {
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
    return { request, id, connection, disconnect: () => stream.abort(), retire: () => documents.control(scope, 'retire', 0, ticket, 0) };
  }
  const first = window(1), second = window(2);
  const bridge = new WindowConfirmationBridge<Omit<GhostInstallConsentRequest, 'requestId'>>({ timeoutMs });
  cleanup.after(() => bridge.cancelAll());
  const prompts: GhostInstallConsentRequest[] = [];
  const broadcasts: Array<{ id: string; projectionOnly: boolean }> = [];
  const deps: Parameters<typeof createPluginApprovalRuntime>[0] = {
    lease: () => lease, plugins: () => runtime,
    admission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.holdGeneration, assertWritable: () => lease.assertCurrent(),
    },
    captureDocument: (caller, guard) => registry.capture(caller, getActiveDataOwnerPushStamp, guard),
    installDocument(scope, prompt, onDecision) {
      scope.assertCurrent();
      const target = [first, second].find(view => view.connection === scope.registration.connection);
      assert.ok(target);
      return bridge.request({ id: target.id, send(value) { prompts.push(value); return true; }, dismiss() {} },
        prompt, { signal: scope.signal, onDecision: value => onDecision(scope.registration, value) });
    },
    broadcast(stamp, id, projectionOnly) {
      assert.deepEqual(stamp, owner);
      broadcasts.push({ id, projectionOnly });
    },
  };
  const { requestTaskApproval: task, requestUiApproval: ui } = createPluginApprovalRuntime(deps);
  const id = root.instanceId;
  const receipt = () => manager.readApprovedInstallReceipt(id)!;
  function answer(value: unknown, view = first, index = prompts.length - 1) {
    assert.ok(prompts[index], 'missing consent prompt');
    return bridge.resolve(view.id, prompts[index].requestId, value);
  }
  function hold() { state.held = true; state.holdGeneration++; }
  return { id, root, deps, task, ui, receipt, manager, client, state, lease, first, second, install, upgrade,
    hold, prompts, broadcasts, answer, bridge, declined: () => pluginUiPromptDeclined(id, '1.0.0') };
}

test('original window grants one task capability and a replay does not write or notify', async t => {
  const f = await fixture(t);
  const req = f.first.request();
  const pending = f.task(req.caller, f.id);
  assert.equal(f.answer(true, f.second), false);
  assert.equal(f.receipt().taskCapabilityApproved, undefined);
  assert.ok(f.answer(true));
  assert.deepEqual(await pending, { granted: true });
  assert.equal(req.deliver(), true);
  assert.equal(f.receipt().taskCapabilityApproved, true);
  assert.deepEqual(await f.task(f.second.request().caller, f.id), { granted: true });
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.broadcasts, [{ id: f.id, projectionOnly: false }]);
});

test('UI review stores an explicit decline per instance and version, then permits explicit consent', async t => {
  const f = await fixture(t);
  const pending = f.ui(f.first.request().caller, f.id);
  assert.ok(f.answer(false));
  assert.deepEqual(await pending, { granted: false, state: 'declined' });
  assert.equal(f.declined(), true);
  assert.equal(pluginUiPromptDeclined(f.id, '1.0.1'), false);
  assert.equal(f.receipt().uiCapabilityApproved, undefined);
  const next = f.ui(f.second.request().caller, f.id);
  assert.ok(f.answer(true, f.second));
  assert.deepEqual(await next, { granted: true, state: 'enabled' });
  assert.equal(f.receipt().uiCapabilityApproved, true);
  assert.deepEqual(await f.ui(f.first.request().caller, f.id), { granted: true, state: 'enabled' });
  assert.deepEqual(f.broadcasts.map(event => event.projectionOnly), [true, false]);
  assert.equal(f.prompts.length, 2);
  for (const { purpose, facts } of f.prompts) {
    assert.equal(purpose, 'ui-capability');
    assert.ok(facts.kind === 'update');
    assert.deepEqual(facts.added.map(item => item.key), ['ui:pages']);
  }
});

test('capability gate is shared across windows and scoped to the declared permission', async t => {
  const f = await fixture(t);
  const capabilities = ['tasks', 'observe', 'companions', 'checks'];
  const pending = capabilities.map(key => f.task(f.first.request().caller, f.id, key));
  const other = createPluginApprovalRuntime(f.deps);
  const duplicate = capabilities.map(key => other.requestTaskApproval(f.second.request().caller, f.id, key));
  assert.equal(f.prompts.length, 4);
  for (const [index, prompt] of f.prompts.entries()) {
    assert.equal(prompt.purpose, 'task-capability');
    assert.ok(prompt.facts.kind === 'update');
    assert.deepEqual(prompt.facts.added.map(p => p.key), ['agent:' + capabilities[index]]);
    assert.ok(f.answer(true, f.first, index));
  }
  assert.deepEqual(await Promise.all(duplicate), capabilities.map(() => ({ granted: false })));
  assert.deepEqual(await Promise.all(pending), capabilities.map(() => ({ granted: true })));
  const r = f.receipt();
  assert.ok(r.taskCapabilityApproved && r.observeCapabilityApproved && r.companionsCapabilityApproved && r.checksCapabilityApproved);
  assert.equal(f.broadcasts.length, 4);
  assert.throws(() => f.task(f.first.request().caller, f.id, 'delegation'));
});

test('different installed instances of one manifest never share decisions', async t => {
  const f = await fixture(t);
  const org = await f.install('acme');
  const first = f.ui(f.first.request().caller, f.id);
  const second = f.ui(f.second.request().caller, org.instanceId);
  assert.equal(f.prompts.length, 2);
  assert.ok(f.answer(false, f.first, 0));
  assert.ok(f.answer(true, f.second, 1));
  await Promise.all([first, second]);
  assert.equal(f.declined(), true);
  assert.equal(pluginUiPromptDeclined(org.instanceId, '1.0.0'), false);
  assert.equal(f.receipt().uiCapabilityApproved, undefined);
  assert.equal(f.manager.readApprovedInstallReceipt(org.instanceId)?.uiCapabilityApproved, true);
});

for (const reason of ['timeout', 'cancel', 'invalid', 'navigation', 'disconnect', 'abort']) {
  test(`UI ${reason} is never an explicit decline`, async t => {
    const f = await fixture(t, reason === 'timeout' ? 1 : undefined);
    const request = f.first.request();
    const pending = f.ui(request.caller, f.id);
    if (reason === 'navigation') f.first.retire();
    if (reason === 'disconnect') f.first.disconnect();
    if (reason === 'abort') request.abort();
    if (reason === 'cancel') f.bridge.cancelRequester(f.first.id);
    if (reason === 'invalid') f.answer(null);
    if (['navigation', 'disconnect', 'abort'].includes(reason)) await assert.rejects(pending);
    else assert.deepEqual(await pending, { granted: false, state: 'pending' });
    assert.equal(f.answer(true), false);
    assert.equal(f.declined(), false);
    assert.equal(f.receipt().uiCapabilityApproved, undefined);
    assert.deepEqual(f.broadcasts, []);
  });
}

test('unregistered document and Device Link never prompt', async t => {
  const f = await fixture(t);
  const { caller } = f.first.request();
  await assert.rejects(f.ui({ ...caller }, f.id));
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'ghosts:request-ui-approval' },
    () => f.ui(caller, f.id)));
  assert.equal(f.prompts.length, 0);
});

for (const change of ['upgrade', 'uninstall', 'manifest', 'disable']) {
  test(`install lock rejects ${change} after confirmation but before publishing`, async t => {
    const f = await fixture(t);
    const pending = f.ui(f.first.request().caller, f.id);
    const rejected = assert.rejects(pending);
    await withGhostInstallLock(manifestId, async () => {
      assert.ok(f.answer(true));
      await new Promise<void>(resolve => setImmediate(resolve));
      if (change === 'upgrade') assert.notEqual((await f.upgrade()).revision, f.root.revision);
      if (change === 'uninstall') assert.deepEqual(await f.manager.uninstall(manifestId), { ok: true });
      if (change === 'disable') assert.deepEqual(await f.manager.setEnabled(manifestId, false), { ok: true });
      if (change === 'manifest') await fs.appendFile(path.join(f.manager.readInstalledInstanceTarget(f.id)!.dir, 'ghost.json'), ' ');
    });
    await rejected;
    assert.equal(f.receipt()?.uiCapabilityApproved, undefined);
    assert.deepEqual(f.broadcasts, []);
  });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const changes: Record<string, (f: Fixture) => void> = {
  hold: f => f.hold(),
  generation: f => { f.state.holdGeneration++; },
  database: f => setCurrentDbClient(f.client, ownerId),
  account: () => { commitVolatileAppSession('cloud', 'other', true); },
  epoch: () => { commitVolatileAppSession('cloud', ownerId, true); },
  lease: f => f.lease.release(),
  retire: f => f.first.retire(),
  revoked: f => { f.state.authorized = false; },
};

function atPublication(t: TestContext, fn: () => void) {
  const rename = nodeFs.renameSync;
  let writes = 0;
  nodeFs.renameSync = (source, target) => {
    rename(source, target);
    if (String(source).endsWith('.tmp') && [manifestId + '.json', 'plugin-ui-prompts.json'].includes(path.basename(String(target)))) {
      writes++;
      fn();
    }
  };
  t.after(() => { nodeFs.renameSync = rename; });
  return () => writes;
}

for (const [name, change] of Object.entries(changes)) {
  test(`before consent settlement refuses ${name} without writing`, async t => {
    const f = await fixture(t);
    const writes = atPublication(t, () => assert.fail('unauthorized publication'));
    const pending = f.ui(f.first.request().caller, f.id);
    change(f);
    f.answer(true);
    await assert.rejects(pending);
    assert.equal(writes(), 0);
    assert.deepEqual(f.broadcasts, []);
  });

  test(`after commit rechecks ${name} without repeating the write`, async t => {
    const f = await fixture(t);
    const request = f.first.request();
    const writes = atPublication(t, () => change(f));
    const pending = f.task(request.caller, f.id, 'observe');
    assert.ok(f.answer(true));
    const deliver = name === 'hold' || name === 'generation';
    if (deliver) {
      assert.deepEqual(await pending, { granted: true });
      assert.equal(f.receipt().observeCapabilityApproved, true);
      f.state.held = false;
      assert.deepEqual(await f.task(f.second.request().caller, f.id, 'observe'), { granted: true });
    } else await assert.rejects(pending);
    assert.equal(request.deliver(), deliver);
    assert.equal(writes(), 1);
    assert.equal(f.broadcasts.length, Number(deliver));
  });
}

test('hold after staging a receipt prevents final publication', async t => {
  const f = await fixture(t);
  const save = fs.writeFile;
  fs.writeFile = async (file, bytes, options) => {
    await save(file, bytes, options);
    if (String(file).endsWith('.tmp') && /"uiCapabilityApproved":\s*true/.test(String(bytes))) f.hold();
  };
  t.after(() => { fs.writeFile = save; });
  const pending = f.ui(f.first.request().caller, f.id);
  assert.ok(f.answer(true));
  await assert.rejects(pending);
  assert.equal(f.state.held, true);
  assert.equal(f.receipt().uiCapabilityApproved, undefined);
  assert.deepEqual(f.broadcasts, []);
});

test('an answer attributed to a different registration cannot grant UI access', async t => {
  const f = await fixture(t);
  const review = f.deps.installDocument;
  f.deps.installDocument = (scope, prompt, decide) =>
    review(scope, prompt, (source, answer) => decide({ ...source, connection: f.second.connection }, answer));
  const pending = f.ui(f.first.request().caller, f.id);
  assert.ok(f.answer(true));
  await assert.rejects(pending);
  assert.equal(f.receipt().uiCapabilityApproved, undefined);
  assert.deepEqual(f.broadcasts, []);
});

test('decline published just before hold is delivered once without rewriting the preference', async t => {
  const f = await fixture(t);
  const writes = atPublication(t, f.hold);
  for (const view of [f.first, f.second]) {
    const request = view.request();
    const pending = f.ui(request.caller, f.id);
    assert.ok(f.answer(false, view));
    assert.deepEqual(await pending, { granted: false, state: 'declined' });
    assert.equal(request.deliver(), true);
    f.state.held = false;
  }
  assert.equal(f.declined(), true);
  assert.equal(writes(), 1);
  assert.deepEqual(f.broadcasts, [{ id: f.id, projectionOnly: true }]);
});
