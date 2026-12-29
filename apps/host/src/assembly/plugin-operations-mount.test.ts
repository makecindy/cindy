import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { PluginUsageSummary } from '../../../desktop/src/shared/pluginUsage.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { wirePluginOperations } from './wiring/plugin-operations.js';
import { validateGhostManifest } from '../../../desktop/src/shared/ghost.js';
import { GhostInstallReceiptStore, createGhostInstallReceipt } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import { readCompanionPayloadGrants } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.js';

const owner = 'plugin-operations-mount-user';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const manifest = (id: string) => ({ schemaVersion: 3, minCindyVersion: '0.1.61', id, name: 'Mount test',
  kind: 'chip', version: '1.0.0', entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });

async function fixture(t: TestContext, options: { withHandoverLease?: boolean } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-operations-mount-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const occupancy = options.withHandoverLease === false
    ? null
    : await acquireHostAdmission(profile, { async verifyRetirement(root) { assert.equal(root, profile); }, async fenceDatabases() {} }, true);
  if (occupancy) cleanup.after(occupancy.release);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const layout = { ...hostRuntimeLayout(), builtinGhostsDir: path.join(profile, 'seeds') };
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner, trustedSeedRoots: [path.join(layout.builtinGhostsDir, 'official')] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() {}, remove: () => true }, getLoginEmail: () => null, getUser: () => null,
    getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  const state = { hold: 0, boundary: false, runtime: runtime as typeof runtime | null };
  const admission = { readOwnerStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => state.hold,
    isOwnerBoundaryPending: () => state.boundary, assertWritable() {} };
  const ctx = testAssemblyContext({ profileDir: profile, admission: occupancy?.admission ?? null, localDbAdmission: admission,
    ...wirePluginOperations({ get plugins() { return state.runtime; } }),
    pluginAuthor: { pluginBaseUrl: () => 'https://fixture.invalid' },
  });
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'plugin-operations-mount')!;
  const bindings = assembleHostFamilies([family], ctx)['plugin-operations-mount']!;
  const entries = HOST_IPC_FAMILIES['plugin-operations-mount'];
  const mismatches: unknown[] = [];
  const route = createHostIpcRoute({ instanceId: 'm6', entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: admission.assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event); },
  });
  cleanup.after(() => assert.deepEqual(mismatches, []));
  const call = (channel: string, args: unknown[], overrides = {}) => route.handle({
    caller: 'local-api:m6', trustedNativeClient: true, channel, body: { args, owner: getActiveDataOwnerPushStamp() },
    headers: { 'x-cindy-host-instance': 'm6', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) }, ...overrides,
  });
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle });
  setCurrentDbClient(client, owner);
  cleanup.after(() => { clearCurrentDbClient(client); db.db.close(); });
  db.db.prepare("INSERT INTO bot_profiles(id,display_name,created_at,updated_at) VALUES ('bot','Bot',1,1)").run();
  const file = await writeTestCindyPackage(path.join(profile, 'fixture.cindy'), {
    ...manifest('mount-chip'), subscribe: { hooks: ['will-model-request'], defaultOn: true },
  }, { 'main.js': '' });
  const installed = await manager.install(file, { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  const [item] = await runtime.handoff.import(id, [{ name: 'note.txt', bytes: Buffer.from('original') }], runtime.assertCurrent);
  return { call, route, manager, runtime, state, occupancy, cleanup, id, ref: item!.ref, db: db.db };
}

const handoff = 'ghosts:handoff-delete';
const payload = 'maker:companion-payload-plugins';
const usage = 'ghosts:usage-summary';
const ack = 'ghosts:acknowledge-retirement';

test('only native traffic reaches the four operations and the original handoff entry is removed once', async t => {
  const f = await fixture(t);
  assert.equal(f.route.manifest().entries.length, 4);
  for (const channel of [handoff, payload, usage, ack])
    assert.equal((await f.call(channel, [], { trustedNativeClient: false })).status, 403);
  for (const existed of [true, false])
    assert.deepEqual((await f.call(handoff, [f.id, f.ref])).body, { ok: true, result: { existed } });
  assert.equal(await f.runtime.handoff.read(f.id, f.ref), null);
});

test('the installed control point and live bot row gate scoped grants on disk', async t => {
  const f = await fixture(t);
  assert.equal((await f.call(payload, ['missing', f.id, true])).body.ok, false);
  assert.deepEqual((await f.call(payload, ['bot', f.id, true, 'delegations'])).body, { ok: true, result: [f.id] });
  assert.deepEqual((await f.call(payload, ['bot', null, null, 'delegations'])).body, { ok: true, result: [f.id] });
  assert.deepEqual((await f.call(payload, ['bot'])).body, { ok: true, result: [] });
  assert.ok(JSON.parse(await fs.readFile(f.runtime.root('runtime-plugin-prefs.json'), 'utf8')).companionDelegationPayloadPlugins.bot[f.id]);
  assert.deepEqual((await f.call(payload, ['bot', f.id, false, 'delegations'])).body, { ok: true, result: [] });
});

test('usage is bound to the current installation and returns the persisted call count', async t => {
  const f = await fixture(t);
  const first = await f.call(usage, [f.id]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const row = f.db.prepare('SELECT id FROM plugin_usage_subjects WHERE ghost_id=?').get(f.id) as { id: string };
  assert.ok(row.id);
  f.db.prepare("INSERT INTO plugin_usage_events(call_id,subject_id,history_generation,occurred_at,tool_name,entry_kind,version) VALUES (?, ?,0,1,'echo','tool','1')").run('call', row.id);
  const second = await f.call(usage, [f.id]);
  assert.ok(second.body.ok);
  assert.equal((second.body.result as PluginUsageSummary).subjectId, row.id);
  assert.equal((second.body.result as PluginUsageSummary).totalCalls, 1);
});

test('acknowledging a retired plugin persists the reminder without re-enabling it', async t => {
  const f = await fixture(t);
  const raw = { schemaVersion: 3, id: 'ios-simulator', name: 'Simulator', version: '1.0.0', minCindyVersion: '0.1.0', entry: 'main.js' };
  const validated = validateGhostManifest(raw);
  assert.ok(validated.ok);
  const dir = f.runtime.root('cindy-brain', raw.id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'ghost.json'), JSON.stringify(raw));
  await new GhostInstallReceiptStore(() => f.runtime.root('ghost-install-state')).write(createGhostInstallReceipt({
    manifest: validated.manifest, localeResources: {}, enabled: true, skillContentSha256: {},
    trust: { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false },
  }));
  const retired = f.manager.list().find(g => g.manifest.id === raw.id)!;
  assert.equal(retired.retirement?.unread, true);
  const id = installedGhostStoragePart(retired);
  assert.deepEqual((await f.call(ack, [id])).body, { ok: true, result: { ok: true } });
  assert.equal(f.runtime.getGhostReadOnly(id)?.retirement?.unread, false);
  assert.equal(f.runtime.getGhostReadOnly(id)?.enabled, false);
});

for (const loss of ['hold', 'lease', 'caller', 'boundary', 'owner', 'runtime'] as const) {
  test('queued mutations preserve files and SQLite after loss of ' + loss, async t => {
    const f = await fixture(t);
    const gate = Promise.withResolvers<void>();
    const blocked = withGhostInstallLock('mount-chip', () => gate.promise);
    let valid = true;
    const overrides = { assertCallerAuthorized() { assert.ok(valid); } };
    const requests = [
      f.call(handoff, [f.id, f.ref], overrides),
      f.call(payload, ['bot', f.id, true], overrides),
      f.call(usage, [f.id], overrides),
    ];
    try {
      if (loss === 'hold') f.state.hold++;
      if (loss === 'boundary') f.state.boundary = true;
      if (loss === 'lease') f.occupancy!.release();
      if (loss === 'caller') valid = false;
      if (loss === 'owner') { commitVolatileAppSession('cloud', 'second', true); commitVolatileAppSession('cloud', owner, true); }
      if (loss === 'runtime') f.state.runtime = null;
    } finally { gate.resolve(); await blocked; }
    const replies = await Promise.all(requests);
    assert.deepEqual(replies.map((r: { body: { ok: boolean } }) => r.body.ok), [false, false, false]);
    if (loss === 'lease') {
      assert.deepEqual(replies.map((r: { status: number }) => r.status), [409, 409, 409]);
      const postRelease = await f.call(handoff, [f.id, f.ref]);
      assert.equal(postRelease.status, 409);
      assert.equal(postRelease.body.ok, false);
      assert.equal(postRelease.body.error.code, 'PRECONDITION_FAILED');
      assert.match(postRelease.body.error.message, /HANDOVER_UNVERIFIED/);
    }
    assert.equal((await f.runtime.handoff.list(f.id))[0]?.ref, f.ref);
    assert.deepEqual(f.db.prepare('SELECT id FROM plugin_usage_subjects').all(), []);
    assert.deepEqual(Object.keys(readCompanionPayloadGrants('bot')), []);
    await assert.rejects(fs.stat(f.runtime.root('runtime-plugin-prefs.json')), { code: 'ENOENT' });
  });
}

test('handoff replacement during the installation lock cannot delete the new directory entry', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  const blocked = withGhostInstallLock('mount-chip', () => gate.promise);
  const dir = path.join(f.runtime.handoff.currentRoot(), f.id);
  const pending = f.call(handoff, [f.id, f.ref]);
  try {
    await fs.rename(dir, dir + '.previous');
    await fs.cp(dir + '.previous', dir, { recursive: true });
  } finally { gate.resolve(); await blocked; }
  assert.equal((await pending).body.ok, false);
  assert.equal((await f.runtime.handoff.list(f.id))[0]?.ref, f.ref);
});

test('a hold after the handoff rename preserves the committed receipt', async t => {
  const f = await fixture(t);
  const remove = fs.rm;
  let fired = false;
  t.mock.method(fs, 'rm', async (...args: Parameters<typeof remove>) => {
    if (String(args[0]).includes('del-') && String(args[0]).includes(f.runtime.handoff.currentRoot())) {
      fired = true;
      f.state.hold++;
    }
    return remove(...args);
  });
  const reply = await f.call(handoff, [f.id, f.ref]);
  assert.ok(fired);
  assert.deepEqual(reply.body, { ok: true, result: { existed: true } });
  assert.equal(await f.runtime.handoff.read(f.id, f.ref), null);
});

test('a lost handoff receipt yields RESULT_UNKNOWN without replay', async t => {
  const f = await fixture(t);
  const entry = findHostIpcEntry(handoff)!;
  let posts = 0;
  const proxy = createHostIpcProxy({ baseUrl: 'http://localhost.invalid', instanceId: 'm6', token: 'fixture',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {},
    fetch: async (url, init) => {
      if (String(url).endsWith('/control/ipc-manifest')) return Response.json(f.route.manifest());
      posts++;
      const res = await f.call(entry.channel, [], { body: JSON.parse(String(init?.body)), headers: init?.headers });
      assert.deepEqual(res.body, { ok: true, result: { existed: true } });
      throw new Error('connection lost after persistence');
    },
  });
  await assert.rejects(proxy.invoke(entry, [f.id, f.ref]), /RESULT_UNKNOWN/);
  assert.equal(posts, 1);
  assert.equal(await f.runtime.handoff.read(f.id, f.ref), null);
});

test('the grant receipt survives a hold beginning after publication', async t => {
  const f = await fixture(t);
  const file = f.runtime.root('runtime-plugin-prefs.json');
  let observed = false;
  const reply = await f.call(payload, ['bot', f.id, true], {
    assertCallerAuthorized() {
      if (!observed && Object.hasOwn(readCompanionPayloadGrants('bot'), f.id)) {
        observed = true;
        f.state.hold++;
      }
    },
  });
  assert.ok(observed);
  assert.deepEqual(reply.body, { ok: true, result: [f.id] });
  assert.ok(JSON.parse(await fs.readFile(file, 'utf8')).companionPayloadPlugins.bot[f.id]);
});

test('a queued grant cannot follow a withdrawn installation', async t => {
  const f = await fixture(t);
  const original = f.runtime.getGhostReadOnly(f.id)!;
  const gate = Promise.withResolvers<void>();
  const blocked = withGhostInstallLock(original.manifest.id, () => gate.promise);
  const pending = f.call(payload, ['bot', f.id, true]);
  try { await fs.rename(original.dir, original.dir + '.withdrawn'); }
  finally { gate.resolve(); await blocked; }
  assert.equal((await pending).body.ok, false);
  await assert.rejects(fs.stat(f.runtime.root('runtime-plugin-prefs.json')), { code: 'ENOENT' });
});

test('dev client mode without a handover lease serves plugin-operations routes while enforcing hold and owner guards', async t => {
  const f = await fixture(t, { withHandoverLease: false });
  const deleted = await f.call(handoff, [f.id, f.ref]);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body, { ok: true, result: { existed: true } });
  assert.equal(await f.runtime.handoff.read(f.id, f.ref), null);

  const listed = await f.call(payload, ['bot']);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body, { ok: true, result: [] });
  const saved = await f.call(payload, ['bot', f.id, true]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, { ok: true, result: [f.id] });

  const usageReply = await f.call(usage, [f.id]);
  assert.equal(usageReply.status, 200, JSON.stringify(usageReply.body));

  const gate = Promise.withResolvers<void>();
  const blocked = withGhostInstallLock('mount-chip', () => gate.promise);
  const heldPending = f.call(payload, ['bot', f.id, false]);
  f.state.hold++;
  gate.resolve();
  await blocked;
  const heldReply = await heldPending;
  assert.equal(heldReply.status, 409);
  assert.equal(heldReply.body.ok, false);
  assert.equal(heldReply.body.error.code, 'PRECONDITION_FAILED');
  assert.deepEqual(Object.keys(readCompanionPayloadGrants('bot')), [f.id]);
});
