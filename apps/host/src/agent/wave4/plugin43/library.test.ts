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
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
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
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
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
  async function window() {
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
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      call: (action: string, ...params: unknown[]) => post(channel, {
        documentTicket: opened.result, args: [[action === 'pick' ? action : 'ghosts:library-' + action, id, ...params]],
      }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  return { state, window, paths, store, slot, picked, plugin, events, errors, grants, client, occupancy,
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
