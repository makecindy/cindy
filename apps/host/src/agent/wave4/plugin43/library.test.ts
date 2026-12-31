import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../../events.mjs';
import { createHostConfirmations } from '../../../host-confirmations.js';
import { createHostIpcRoute } from '../../../ipc-route.mjs';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { createHostServer } from '../../../server.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import { DatabaseSync } from 'node:sqlite';
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { GhostManager } from '../../../../../desktop/src/main/cindy-brain/GhostManager.js';
import { LibraryBindingStore } from '../../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { GhostLibrarySlot } from '../../../../../desktop/src/main/cindy-brain/librarySlot.js';
import { LibraryVault } from '../../../../../desktop/src/main/cindy-brain/libraryVault.js';
import { LibrarySqlService } from '../../../../../desktop/src/main/cindy-brain/librarySqlService.js';
import { PluginRetirement } from '../../../../../desktop/src/main/cindy-brain/pluginRetirement.js';
import { isGhostInstallLockHeld } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { libraryPaths } from '../../../plugins/presweep/libraryRecovery.js';
import { createHostGhostManager } from '../../../plugins-installed.js';
import { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { createPreparedLinuxCredentialStore } from '../../../credentials/store.mjs';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { libraryExtraDirSlot } from '../../../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { createLibraryGrantRuntime, type LibraryGrantPorts } from './libraryGrant.js';
import { createMainI18n } from '../../../../../desktop/src/main/i18n.js';
import { assemblePluginLibrary, type PluginLibraryWriter } from '../../../assembly/plugin-library.js';
import { createPluginLibrary, type PluginLibraryPorts } from './library.js';

const channel = 'ghosts:library-test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const id = '_ns__acme__hello';
const { join } = path;
type Registration = Parameters<PluginLibraryPorts['confirm']>[0]['registration'];
function plant(root: string, key = id) {
  fs.mkdirSync(join(root, '.cindy-library'), { recursive: true });
  fs.writeFileSync(join(root, '.cindy-library/meta.json'), JSON.stringify({ version: 1, ghostId: key, createdAt: 1 }));
  fs.writeFileSync(join(root, '.cindy-library/usage.json'), JSON.stringify({ bytes: 22, files: 2 }));
  fs.writeFileSync(join(root, 'original.txt'), key);
  const db = new DatabaseSync(join(root, 'data.sqlite'));
  try { db.exec('CREATE TABLE t (value INTEGER); INSERT INTO t VALUES (42)'); } finally { db.close(); }
}

function verify(root: string, key = id) {
  assert.equal(fs.readFileSync(join(root, 'original.txt'), 'utf8'), key);
  const db = new DatabaseSync(join(root, 'data.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT value FROM t').get()?.value, 42); } finally { db.close(); }
}

type Hook = () => void;

async function fixture(t: TestContext, legacy = false) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plugin-library-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source'), picked = join(root, 'picked');
  for (const dir of [profile, importSource, picked]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const state = {
    writer: null as PluginLibraryWriter | null, selected: undefined as Registration | undefined,
    held: false, generation: 0, active: true, approved: true, valid: true, suspended: false, mutations: 0, accept: true,
    wrong: undefined as Registration | undefined, seen: undefined as Registration | undefined,
    confirm: undefined as Hook | undefined, locked: undefined as Hook | undefined,
    committed: undefined as Hook | undefined, onReply: undefined as Hook | undefined, grantFails: false,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const admission = legacy ? { profile, assertCurrent: lease.assertCurrent } : lease;
  const paths = libraryPaths(profile, 'A');
  const store = new LibraryBindingStore({
    getFile: () => paths.bindingFile, getManagedRoots: () => [profile], getDefaultRoot: paths.defaultRoot,
  });
  const plugin = join(paths.base, 'cindy-brain', id);
  fs.mkdirSync(plugin, { recursive: true });
  const ghost = { instanceKey: id, namespace: 'acme', dir: plugin, manifest: { id: 'hello', name: 'Hello', library: true },
    enabled: true, approval: { state: 'approved', revision: 'r1' } } as InstalledGhost;
  const manager = new GhostManager({ getRootDir: () => path.dirname(plugin) });
  t.mock.method(manager, 'isReadOnlyRosterTargetCurrent', (g: InstalledGhost) => state.approved && g === ghost);
  const slot = new GhostLibrarySlot({
    captureOwnerScope: () => 'A', getGhost: () => ghost, bindingStore: store,
    getDefaultRoot: paths.defaultRoot, getStagingRoot: paths.stagingRoot,
    createVault: deps => new LibraryVault(deps), createSqlService: deps => new LibrarySqlService(deps),
    workerScriptPath: () => assert.fail(), betterSqliteModulePath: () => assert.fail(),
  });
  cleanup.push(() => slot.disposeAll());
  const events: string[] = [], grants: Array<string | null> = [], errors: unknown[] = [];
  const gate = new PluginRetirement({
    log: { warn() {} },
    identity: () => ({ owner: 'A', revision: 'r1' }), invalidate: key => events.push('invalidate:' + key),
    async revoke(key) { events.push('stop:' + key); await slot.disposeGhost(key); },
  });
  assert.equal(gate.admit(id), null);
  const runtime: NonNullable<ReturnType<PluginLibraryPorts['plugins']>> = {
    ownerId: 'A', profileDir: profile, library: slot, manager, archiveServices: { bindingStore: store },
    assertCurrent: () => assert.ok(state.active), captureMutationOwner: getActiveAppSession,
    acquireMutationLease(expected) {
      assert.deepEqual(getActiveAppSession(), expected);
      assert.ok(isGhostInstallLockHeld(id));
      state.mutations++;
      state.locked?.();
      return () => { state.mutations--; };
    },
    getGhostReadOnly: key => key === id && !state.suspended ? ghost : null,
    builtinChanges: {
      hold: key => gate.holdAdmission(key),
      async stop(key) {
        assert.ok(isGhostInstallLockHeld('hello') && isGhostInstallLockHeld(key));
        assert.ok(gate.admit(key));
        state.suspended = true;
        await gate.retire(key);
      },
      resume(g) { assert.equal(g, ghost); events.push('resume'); state.suspended = false; return true; },
    },
    async reconcileRoster(admitted) {
      assert.ok(admitted());
      assert.equal(gate.admit(id), null);
      events.push('restart');
      return [ghost];
    },
  };
  const ports: PluginLibraryPorts = {
    plugins: () => runtime, admission: () => admission, holdGeneration: () => state.generation,
    async pick({ registration }) {
      state.seen = registration;
      return { registration: state.wrong ?? registration, candidate: picked, assertCurrent: () => assert.ok(state.valid) };
    },
    async confirm({ registration }) {
      state.seen = registration;
      state.confirm?.();
      return { accepted: state.accept, registration: state.wrong ?? registration };
    },
    grant: () => async (destination, check) => {
      check();
      grants.push(destination);
      state.committed?.();
      if (state.grantFails) throw Error('grant unavailable');
      return 'granted';
    },
    reconcile(p, key, error) { assert.equal(p, runtime); assert.equal(key, id); errors.push(error); },
  };
  const library = createPluginLibrary(ports);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const commands = assemblePluginLibrary({
    instanceId, profileDir: profile, admission: ports.admission, profileHoldGeneration: ports.holdGeneration,
    readOwnerStamp: getActiveDataOwnerPushStamp, isHeldForDesktop: () => state.held, isOwnerBoundaryPending: () => false,
    writer: () => state.writer, plugins: () => ports.plugins(), pick: ports.pick,
    translate: createMainI18n(() => ['en']).t, targetedConfirmations: () => controllers,
    scope(request) {
      const scope = controllers.captureDocument(request, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      if (!scope) return null;
      state.selected ??= scope.registration;
      return { ...scope, assertBeforeCommit: lease.assertCurrent };
    },
  });
  const answers = new Map<string, (key: string) => boolean>();
  const prompts: Array<{ document: string; danger: boolean; title: string; body: string }> = [];
  const actionEntries: HostIpcEntry[] = Object.keys(commands.bindings).map(channel => ({
    ...entry, channel, params: channel.endsWith('-relocate') ? [{ type: 'string' }, { type: 'string' }] : [{ type: 'string' }],
    result: { type: 'object', properties: {
      ok: { type: 'boolean' }, cancelled: { type: 'boolean', optional: true }, message: { type: 'string', optional: true },
    } },
  }));
  const route = createHostIpcRoute({
    instanceId, entries: [entry, ...actionEntries], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { ...commands.bindings, async [channel](args, ctx) {
      if (args[0] === 'choose') return commands.pick(ctx, id);
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      const [action, ...params] = args[0] as ['pick' | Parameters<typeof library.run>[2], ...unknown[]];
      const result = action === 'pick' ? await library.pick(ctx, scope, id)
        : await library.run(ctx, scope, action, params);
      await state.onReply?.();
      return result;
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(id: string, deliver: typeof send) {
          const handle = disconnect.registerDocument(id, owner, deliver);
          if (handle) answers.set(id, request => handle.resolve('confirm', request, state.accept));
          return handle;
        },
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window(instance = id) {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent(event) {
        if (event.channel === 'ghosts:confirm-dismissed') return;
        assert.equal(event.channel, 'ghosts:confirm-request');
        const { requestId, danger, title, body } = event.payload;
        prompts.push({ document, danger, title, body });
        state.confirm?.();
        assert.ok(answers.get(document)?.(requestId));
      },
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, 'x-cindy-ipc-contract': hostIpcFingerprint(
          actionEntries.find(e => e.channel === key) ?? entry) }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      document,
      choose: () => post(channel, { documentTicket: opened.result, args: ['choose'] }),
      invoke: (action: string, ...params: string[]) => post('ghosts:library-' + action, {
        documentTicket: opened.result, args: [instance, ...params],
      }),
      call: (action: string, ...params: unknown[]) => post(channel, {
        documentTicket: opened.result, args: [[action === 'pick' ? action : 'ghosts:library-' + action, instance, ...params]],
      }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  return { prompts, runtime, ports, db, profile, cleanup, state, window, paths, store, slot, picked, plugin, events, errors, grants, client, occupancy,
    root: paths.defaultRoot(id), legacy: paths.defaultRoot('hello'), custom: join(picked, id),
    async bind() { assert.ok((await store.setBinding(id, picked)).ok); plant(join(picked, id)); },
    hold() { state.generation++; state.held = true; },
  };
}

test('relocate and revert move SQLite and refresh grants', async t => {
  const f = await fixture(t), a = await f.window();
  plant(f.root);
  const picked = await a.call('pick');
  assert.equal(picked.status, 200, JSON.stringify(picked));
  const moved = await a.call('relocate', f.picked);
  assert.deepEqual(moved.result, { ok: true }, JSON.stringify(moved));
  verify(f.custom);
  assert.deepEqual((await a.call('revert-default')).result, { ok: true });
  verify(f.root);
  assert.deepEqual(f.grants, [f.custom, f.root]);
});

test('unbind preserves bytes and reconciles a failed grant without retry', async t => {
  const f = await fixture(t), a = await f.window();
  await f.bind();
  f.state.grantFails = true;
  assert.deepEqual((await a.call('unbind')).result, { ok: true });
  verify(f.custom);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  assert.deepEqual(f.grants, [f.root]);
  assert.equal(f.errors.length, 1);
});

test('delete requires the original confirmation and commits once before hold', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  await f.bind();
  assert.equal((await b.call('pick')).status, 200);
  f.state.wrong = f.state.seen;
  assert.equal((await a.call('delete')).ok, false);
  verify(f.custom);
  f.state.wrong = undefined;
  f.state.accept = false;
  assert.deepEqual((await a.call('delete')).result, { ok: false, cancelled: true });
  f.state.accept = true;
  const unbind = f.store.removeBinding.bind(f.store);
  t.mock.method(f.store, 'removeBinding', async (...args: Parameters<typeof unbind>) => { await unbind(...args); f.hold(); });
  assert.deepEqual((await a.call('delete')).result, { ok: true });
  assert.deepEqual(f.grants, []);
  assert.equal(f.errors.length, 1);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  const entries = fs.readdirSync(f.paths.trashRoot);
  assert.equal(entries.length, 1);
  verify(join(f.paths.trashRoot, entries[0]!));
});

for (const fault of ['source', 'revision', 'hold', 'generation', 'database']) test('confirmation drift ' + fault, async t => {
  const f = await fixture(t), a = await f.window();
  await f.bind();
  f.state.confirm = () => {
    if (fault === 'source') { fs.renameSync(f.custom, f.custom + '-saved'); plant(f.custom); }
    if (fault === 'revision') f.state.approved = false;
    if (fault === 'hold') f.hold();
    if (fault === 'generation') f.state.generation++;
    if (fault === 'database') setCurrentDbClient(f.client, 'A');
  };
  assert.equal((await a.call('delete')).ok, false);
  verify(f.custom);
  if (fault === 'source') verify(f.custom + '-saved');
  assert.equal((await f.store.readSnapshot()).bindings[id]?.root, f.picked);
  assert.deepEqual(f.grants, []);
});

for (const fault of ['bare', 'other window', 'inode', 'locked', 'copy']) test('relocate rejects ' + fault, async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  plant(f.root);
  if (fault !== 'bare') assert.equal((await a.call('pick')).status, 200);
  if (fault === 'inode') { fs.renameSync(f.picked, f.picked + '-old'); fs.mkdirSync(f.picked); }
  if (fault === 'locked') f.state.locked = () => { f.state.valid = false; };
  if (fault === 'copy') t.mock.method(f.store, 'setBinding', async () => { throw Error('write failed'); });
  const result = await (fault === 'other window' ? b : a).call('relocate', f.picked);
  assert.ok(!result.ok || (result.result as { ok: boolean }).ok === false);
  verify(f.root);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  assert.deepEqual(f.grants, []);
  assert.equal(f.state.mutations, 0);
});

for (const fault of ['none', 'occupied', 'changed', 'drain', 'journal']) test('legacy takeover ' + fault, async t => {
  const f = await fixture(t), a = await f.window();
  plant(f.root);
  plant(f.legacy, 'hello');
  if (fault === 'occupied') fs.mkdirSync(join(path.dirname(f.plugin), 'hello'));
  if (fault === 'changed') f.state.confirm = () => { fs.renameSync(f.legacy, f.legacy + '-old'); plant(f.legacy, 'hello'); };
  if (fault === 'drain') t.mock.method(f.slot, 'closeForMaintenance', async () => { throw Error('drain failed'); });
  if (fault === 'journal') {
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
      if (args[0] === f.root) throw Error('busy');
      return rename(...args);
    });
  }
  if (fault === 'none') f.state.committed = f.hold;
  const result = await a.call('reattach-legacy');
  assert.equal(result.ok, fault === 'none', JSON.stringify(result));
  assert.equal(f.state.mutations, 0);
  if (fault === 'none') {
    verify(f.root, 'hello');
    assert.deepEqual(f.grants, [f.root]);
    assert.equal(fs.existsSync(f.paths.reattachFile), false);
  } else { verify(f.root); verify(f.legacy, 'hello'); }
  if (fault === 'occupied' || fault === 'changed') assert.deepEqual(f.events, []);
  else {
    assert.ok(f.events.includes('stop:' + id));
    assert.equal(f.state.suspended, fault === 'journal');
    if (fault === 'drain') assert.deepEqual(f.events.slice(-2), ['resume', 'restart']);
    if (fault === 'journal') { assert.ok(fs.existsSync(f.paths.reattachFile)); assert.equal(f.errors.length, 1); }
  }
});

for (const fault of ['hold', 'old lease', 'lease', 'owner', 'db', 'retire']) test('unbind delivery ' + fault, async t => {
  const f = await fixture(t, fault === 'old lease'), a = await f.window();
  await f.bind();
  f.state.committed = () => {
    if (fault === 'hold' || fault === 'old lease') f.hold();
    if (fault === 'lease') f.occupancy.release();
    if (fault === 'owner') commitVolatileAppSession('cloud', 'B', true);
    if (fault === 'db') setCurrentDbClient(f.client, 'A');
  };
  if (fault === 'retire') f.state.onReply = async () => { await a.retire(); };
  const result = await a.call('unbind');
  assert.equal(result.ok, fault === 'hold');
  assert.deepEqual(f.grants, [f.root]);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  verify(f.custom);
});

for (const fault of ['none', 'empty', 'revoked', 'drain', 'resume', 'grant', 'retire', 'owner', 'hold', 'replacement',
  'default', 'no focus', 'lost focus', 'cross window', 'other plugin', 'conflict', 'remote', 'new session', 'default resume']) {
  test('legacy library keeps only the original session grant on ' + fault, async t => {
    const f = await fixture(t);
    const { profile, db, paths, cleanup, ports } = f;
    const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'A', trustedSeedRoots: [] });
    cleanup.push(() => manager.disposeNotificationIndex());
    const pkg = await writeTestCindyPackage(join(profile, 'sample.cindy'), { schemaVersion: 3,
      minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip', version: '1.0.0', library: true,
      entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });
    const installed = await manager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
    assert.ok(!('rejection' in installed), JSON.stringify(installed));
    const instance = installedGhostStoragePart(installed.ghost);
    const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16)) });
    const runtime = await createHostPluginRuntime({ profileDir: profile, ownerId: 'A', manager, credentials,
      isProfileHeld: () => f.state.held, assertWritable: f.occupancy.admission!.assertCurrent,
      getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => assert.fail(),
      invalidateFileConfirmations() {}, publish() {}, modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
      appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    });
    cleanup.push(() => runtime.close());
    if (fault === 'cross window') assert.ok((await (await f.window()).call('pick')).ok);
    const otherWindow = f.state.seen;
    ports.plugins = () => runtime;
    const ghost = runtime.getGhostReadOnly(instance);
    assert.ok(ghost?.enabled && ghost.approval.state === 'approved');
    const revision = ghost.approval.revision;
    const old = paths.defaultRoot(instance), user = join(profile, 'personal');
    fs.mkdirSync(user);
    plant(old, instance);
    const custom = ['none', 'resume', 'grant', 'hold', 'replacement', 'owner'].includes(fault);
    if (custom) assert.ok((await runtime.archiveServices.bindingStore.setBinding('sample', f.picked)).ok);
    const legacy = custom ? join(f.picked, 'sample') : paths.defaultRoot('sample');
    const target = custom ? join(f.picked, instance) : old;
    plant(legacy, 'sample');
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at INTEGER DEFAULT 1, source TEXT DEFAULT 'desktop',
      status TEXT DEFAULT 'active', working_dir TEXT, remote_host_id TEXT, agent_device_id TEXT,
      extra_dirs TEXT DEFAULT '[]', writable_dirs TEXT DEFAULT '[]')`);
    const initial = fault === 'empty' ? [user] : [user, libraryExtraDirSlot(old)];
    const offline = [user, libraryExtraDirSlot(old)], unrelated = [user, libraryExtraDirSlot(f.root)];
    const insert = db.prepare('INSERT INTO sessions (id,extra_dirs) VALUES (?,?)');
    insert.run('live', JSON.stringify(initial));
    insert.run('offline', JSON.stringify(offline));
    insert.run('unrelated', JSON.stringify(unrelated));
    const slots = (key: string) => JSON.parse(db.prepare('SELECT extra_dirs FROM sessions WHERE id=?').pluck().get(key) as string);
    const calls: string[] = [], reports: string[] = [];
    let focus: ReturnType<LibraryGrantPorts['focus']> = null;
    let active = true;
    let session: NonNullable<ReturnType<LibraryGrantPorts['session']>> = {
      id: 'live', capabilities: { extraDirs: { supported: true } },
      async setExtraDirs(dirs, root, _remote, options) {
        options.assertCurrent();
        if (root === null) {
          calls.push('revoke');
          assert.deepEqual(dirs, [user]);
          return;
        }
        calls.push('refresh');
        assert.ok(runtime.getGhostReadOnly(instance)?.enabled);
        assert.equal(root, target);
        assert.deepEqual(dirs, [user, target]);
        if (fault === 'grant') throw Error('session refused');
        verify(target, 'sample');
      },
    };
    const grants = createLibraryGrantRuntime({
      ...ports, focus: () => focus, active: () => active ? [session] : [],
      session: key => active && key === session.id ? session : undefined,
      async terminateIfCurrent(value) { assert.equal(value, session); active = false; },
      changed: key => assert.ok(key === 'live' || key === 'offline'), report: event => reports.push(event.stage),
    });
    ports.grant = origin => {
      if (fault === 'cross window') assert.ok(otherWindow && otherWindow !== origin.registration);
      focus = fault === 'no focus' ? null : { registration: otherWindow ?? origin.registration,
        sessionId: session.id, pluginId: fault === 'other plugin' ? id : instance, revision };
      return grants.grant(origin);
    };
    ports.reconcile = grants.reconcile;
    const page = await f.window(instance);
    const { stop, resume } = runtime.builtinChanges;
    runtime.builtinChanges.stop = async key => {
      await stop(key);
      calls.push('stopped');
      assert.equal(runtime.getGhostReadOnly(key)?.enabled, false);
      if (fault === 'revoked') db.prepare("UPDATE sessions SET extra_dirs=? WHERE id='live'").run(JSON.stringify([user]));
      if (fault === 'lost focus') focus = null;
      if (fault === 'conflict') db.prepare("UPDATE sessions SET writable_dirs=? WHERE id='live'").run(JSON.stringify([old]));
      if (fault === 'remote') db.exec("UPDATE sessions SET remote_host_id='remote' WHERE id='live'");
      if (fault === 'new session') session = { ...session };
      if (fault === 'retire') await page.retire();
      if (fault === 'drain') throw Error('stop failed');
    };
    runtime.builtinChanges.resume = original => {
      calls.push('resume');
      if (fault === 'resume' || fault === 'default resume') return false;
      const restored = resume(original);
      if (fault === 'hold') f.hold();
      if (fault === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (fault === 'replacement') fs.renameSync(original.dir, original.dir + '-old');
      return restored;
    };
    const result = await page.call('reattach-legacy');
    const published = !['drain', 'retire'].includes(fault);
    assert.equal(result.ok, published && !['owner', 'replacement'].includes(fault), JSON.stringify(result));
    if (published) { verify(target, 'sample'); assert.ok(!fs.existsSync(legacy)); }
    else { verify(old, instance); verify(legacy, 'sample'); }
    const writable = published && !['owner', 'hold', 'replacement'].includes(fault);
    const renewed = fault === 'none' || fault === 'default';
    const revoke = writable && !renewed && !['grant', 'empty', 'revoked'].includes(fault);
    assert.deepEqual(slots('unrelated'), unrelated);
    assert.deepEqual(slots('live'), renewed ? [user, libraryExtraDirSlot(target)] : writable ? [user] : initial);
    assert.deepEqual(slots('offline'), writable ? [user] : offline);
    assert.deepEqual(calls, ['stopped', 'resume', ...(renewed || fault === 'grant' ? ['refresh'] : revoke ? ['revoke'] : [])]);
    assert.equal(active, fault !== 'grant');
    if (renewed) assert.deepEqual(reports, []);
    if (['grant', 'resume', 'default resume'].includes(fault)) assert.equal(reports.length, 1);
    if (writable) {
      assert.notEqual((await page.call('reattach-legacy')).status, 200);
      assert.equal(calls.filter(value => value === 'stopped').length, 1);
    }
  });
}

async function commandsFixture(t: TestContext, initial: 'managed' | 'custom' | 'none' | 'unfocused') {
  const f = await fixture(t);
  const { state, db, runtime } = f;
  const original = initial === 'custom' ? f.custom : f.root;
  if (initial === 'custom') await f.bind();
  else plant(original);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at INTEGER DEFAULT 1, source TEXT DEFAULT 'desktop',
    status TEXT DEFAULT 'active', working_dir TEXT, remote_host_id TEXT, agent_device_id TEXT,
    extra_dirs TEXT DEFAULT '[]', writable_dirs TEXT DEFAULT '[]')`);
  db.prepare("INSERT INTO sessions (id,extra_dirs) VALUES ('task',?)")
    .run(JSON.stringify(initial === 'none' ? [] : [libraryExtraDirSlot(original)]));
  const slots = (key = 'task') => JSON.parse(db.prepare('SELECT extra_dirs FROM sessions WHERE id=?').pluck().get(key) as string);
  const changes: Array<string | null> = [], reports: string[] = [];
  const session = { id: 'task', capabilities: { extraDirs: { supported: true } },
    async setExtraDirs(dirs: string[], root: string | null, _: undefined, options: { assertCurrent(): void }) {
      options.assertCurrent();
      assert.deepEqual(dirs, root ? [root] : []);
      changes.push(root);
    } };
  let focus: ReturnType<LibraryGrantPorts['focus']> = null;
  const writer: PluginLibraryWriter = {
    runtime, active: () => [session], session: key => key === session.id ? session : undefined,
    focus: () => initial === 'unfocused' ? null : focus ??= state.selected
      ? { registration: state.selected, sessionId: session.id, pluginId: id, revision: 'r1' } : null,
    async terminateIfCurrent() { assert.fail('unexpected session retirement'); },
    report: event => reports.push(event.stage), changed: key => assert.equal(key, session.id),
  };
  const a = await f.window(), b = await f.window();
  state.writer = writer;
  return { ...f, a, b, changes, reports, slots, writer };
}

test('library bindings require one writer and consume the original selection once', async t => {
  const f = await commandsFixture(t, 'managed');
  f.state.writer = null;
  assert.equal((await f.a.invoke('delete')).ok, false);
  assert.deepEqual(f.prompts, []);
  f.state.writer = f.writer;
  assert.equal((await f.a.choose()).status, 200);
  assert.equal((await f.b.invoke('relocate', f.picked)).ok, false);
  assert.equal((await f.a.invoke('relocate', f.picked)).status, 200);
  verify(f.custom);
  assert.deepEqual(f.slots(), [libraryExtraDirSlot(f.custom)]);
  assert.equal((await f.a.invoke('relocate', f.picked)).ok, false);
  assert.equal((await f.a.invoke('revert-default')).status, 200);
  verify(f.root);
  assert.deepEqual(f.slots(), [libraryExtraDirSlot(f.root)]);
  assert.deepEqual(f.changes, [f.custom, f.root]);
  assert.deepEqual(f.reports, []);
});

test('relocation never grants a session lacking the prior slot', async t => {
  const f = await commandsFixture(t, 'none');
  assert.equal((await f.a.choose()).status, 200);
  assert.equal((await f.a.invoke('relocate', f.picked)).status, 200);
  verify(f.custom);
  assert.deepEqual(f.changes, []);
  assert.deepEqual(f.slots(), []);
});

test('unbind preserves files and revokes the old grant when the default is absent', async t => {
  const f = await commandsFixture(t, 'custom');
  assert.equal((await f.a.invoke('unbind')).status, 200);
  verify(f.custom);
  assert.deepEqual(f.slots(), []);
  assert.deepEqual(f.changes, [null]);
});

test('only the originating document receives deletion and legacy prompts', async t => {
  const f = await commandsFixture(t, 'managed');
  fs.mkdirSync(f.legacy, { recursive: true });
  fs.writeFileSync(join(f.legacy, 'legacy.txt'), 'legacy');
  f.state.accept = false;
  assert.deepEqual((await f.a.invoke('reattach-legacy')).result, { ok: false, cancelled: true });
  verify(f.root);
  f.state.accept = true;
  assert.deepEqual((await f.a.invoke('reattach-legacy')).result, { ok: true });
  assert.equal(fs.readFileSync(join(f.root, 'legacy.txt'), 'utf8'), 'legacy');
  assert.deepEqual((await f.a.invoke('delete')).result, { ok: true });
  assert.deepEqual(f.prompts.map(p => [p.document, p.danger]), [[f.a.document, false], [f.a.document, false], [f.a.document, true]]);
  assert.match(f.prompts[0]!.body, /no source record/);
  assert.deepEqual(f.changes, [f.root, null]);
  assert.deepEqual(f.slots(), []);
});

test('writer replacement during confirmation blocks publication', async t => {
  const f = await commandsFixture(t, 'managed');
  f.state.confirm = () => { f.state.writer = { ...f.writer }; };
  assert.equal((await f.a.invoke('delete')).ok, false);
  assert.equal(f.prompts.length, 1);
  verify(f.root);
  assert.deepEqual(f.changes, []);
});

test('no focused session revokes the previous grant without adding the destination', async t => {
  const f = await commandsFixture(t, 'unfocused');
  assert.equal((await f.a.choose()).status, 200);
  assert.equal((await f.a.invoke('relocate', f.picked)).status, 200);
  assert.deepEqual(f.slots(), []);
  assert.deepEqual(f.changes, [null]);
});

test('moving a different plugin cannot replace the session library slot', async t => {
  const f = await commandsFixture(t, 'managed');
  const other = libraryExtraDirSlot(f.paths.defaultRoot('other'));
  f.db.prepare('UPDATE sessions SET extra_dirs=?').run(JSON.stringify([other]));
  assert.equal((await f.a.choose()).status, 200);
  assert.equal((await f.a.invoke('relocate', f.picked)).status, 200);
  assert.deepEqual(f.slots(), [other]);
  assert.deepEqual(f.changes, []);
});

for (const drift of ['disk-missing', 'binding-moved']) {
  test('unbind drift revokes only the original active and offline library slots: ' + drift, async t => {
    const f = await commandsFixture(t, 'custom');
    const other = libraryExtraDirSlot(f.paths.defaultRoot('other'));
    const personal = join(f.profile, 'personal');
    const insert = f.db.prepare('INSERT INTO sessions (id,extra_dirs) VALUES (?,?)');
    insert.run('offline', JSON.stringify([personal, libraryExtraDirSlot(f.custom)]));
    insert.run('unrelated', JSON.stringify([other]));
    const changed = t.mock.method(f.writer, 'changed', (_key: string) => {});
    fs.renameSync(f.picked, f.picked + '-original');
    if (drift === 'binding-moved') {
      fs.mkdirSync(f.custom, { recursive: true });
      fs.writeFileSync(join(f.custom, 'untrusted.txt'), 'replacement');
    }
    const binding = (await f.store.readSnapshot()).bindings[id]!;
    assert.deepEqual(await f.store.resolveSnapshotRoot(id, binding), { kind: 'custom', root: null, drift, record: binding });
    const result = await f.a.invoke('unbind');
    assert.equal(result.status, 200);
    assert.deepEqual(result.result, { ok: true });
    assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
    assert.deepEqual({ live: f.slots(), offline: f.slots('offline'), changes: f.changes },
      { live: [], offline: [personal], changes: [null] });
    assert.deepEqual(f.slots('unrelated'), [other]);
    assert.deepEqual(changed.mock.calls.map(call => call.arguments[0]).sort(), ['offline', 'task']);
    verify(join(f.picked + '-original', id));
    if (drift === 'binding-moved') assert.deepEqual(fs.readdirSync(f.custom), ['untrusted.txt']);
    else assert.equal(fs.existsSync(f.picked), false);
  });
}

for (const change of ['other plugin', 'new grant', 'new account']) {
  test('unbind drift preserves replacement rights: ' + change, async t => {
    const f = await commandsFixture(t, 'custom');
    fs.renameSync(f.picked, f.picked + '-original');
    const replacement = libraryExtraDirSlot(change === 'other plugin' ? f.paths.defaultRoot('other') : f.root);
    const remove = f.store.removeBinding.bind(f.store);
    let successor: Database.Database | undefined;
    t.mock.method(f.store, 'removeBinding', async (...args: Parameters<typeof remove>) => {
      await remove(...args);
      if (change === 'new account') {
        commitVolatileAppSession('cloud', 'B', true);
        const db = new Database(join(f.profile, 'successor.sqlite'));
        successor = db;
        db.exec(f.db.prepare("SELECT sql FROM sqlite_master WHERE name='sessions'").pluck().get() as string);
        db.prepare("INSERT INTO sessions (id,extra_dirs) VALUES ('task',?)").run(JSON.stringify([libraryExtraDirSlot(f.custom)]));
        const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
        setCurrentDbClient(client, 'B');
        f.cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
      } else f.db.prepare("UPDATE sessions SET extra_dirs=? WHERE id='task'").run(JSON.stringify([replacement]));
    });
    const reply = await f.a.invoke('unbind');
    assert.equal(reply.ok, change !== 'new account');
    assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
    if (change === 'new account') {
      assert.ok(successor);
      assert.equal(successor.prepare('SELECT extra_dirs FROM sessions').pluck().get(), JSON.stringify([libraryExtraDirSlot(f.custom)]));
    }
    assert.deepEqual(f.slots(), [change === 'new account' ? libraryExtraDirSlot(f.custom) : replacement]);
    assert.deepEqual(f.changes, []);
  });
}

test('unbind drift matches the granted real path, not the original picker alias', async t => {
  const f = await commandsFixture(t, 'custom');
  const snapshot = await f.store.readSnapshot();
  const alias = join(f.profile, 'missing-alias');
  snapshot.bindings[id]!.root = alias;
  fs.writeFileSync(f.paths.bindingFile, JSON.stringify(snapshot));
  const other = libraryExtraDirSlot(join(alias, id));
  f.db.prepare('INSERT INTO sessions (id,extra_dirs) VALUES (?,?)').run('other', JSON.stringify([other]));
  plant(f.root);
  assert.equal((await f.a.invoke('unbind')).status, 200);
  assert.deepEqual(f.changes, [f.root]);
  assert.deepEqual(f.slots(), [libraryExtraDirSlot(f.root)]);
  assert.deepEqual(f.slots('other'), [other]);
  verify(f.custom);
});

test('unbind drift cannot renew the same path after a directory replacement', async t => {
  const f = await commandsFixture(t, 'custom');
  const snapshot = await f.store.readSnapshot();
  const record = snapshot.bindings[id]!;
  record.root = record.realPathAtGrant = path.dirname(f.root);
  plant(f.root);
  fs.writeFileSync(f.paths.bindingFile, JSON.stringify(snapshot));
  f.db.prepare("UPDATE sessions SET extra_dirs=? WHERE id='task'").run(JSON.stringify([libraryExtraDirSlot(f.root)]));
  assert.equal((await f.a.invoke('unbind')).status, 200);
  assert.deepEqual(f.slots(), []);
  assert.deepEqual(f.changes, [null]);
  verify(f.root);
});

test('a second window confirming unbind after drift cannot revoke the restored default grant', async t => {
  const f = await commandsFixture(t, 'custom');
  fs.renameSync(f.picked, f.picked + '-original');
  plant(f.root);
  assert.deepEqual((await f.a.invoke('unbind')).result, { ok: true });
  assert.deepEqual(f.slots(), [libraryExtraDirSlot(f.root)]);
  assert.deepEqual((await f.b.invoke('unbind')).result, { ok: true });
  assert.deepEqual(f.slots(), [libraryExtraDirSlot(f.root)]);
  assert.deepEqual(f.changes, [f.root]);
});
