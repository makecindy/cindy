import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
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
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { LibraryBindingStore } from '../../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { libraryPaths } from '../../../plugins/presweep/libraryRecovery.js';
import { libraryExtraDirSlot } from '../../../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { createLibraryGrantRuntime, type LibraryGrantPorts } from './libraryGrant.js';

const channel = 'ghosts:library-grant-test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const id = '_ns__acme__hello';
type Hook = () => void;

async function fixture(t: TestContext) {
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
    active: true, held: false, generation: 0, revision: 'v1', fail: false,
    captured: undefined as Hook | undefined, applying: undefined as Hook | undefined,
    published: undefined as Hook | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const paths = libraryPaths(profile, 'A');
  const store = new LibraryBindingStore({
    getFile: () => paths.bindingFile, getManagedRoots: () => [profile], getDefaultRoot: paths.defaultRoot,
  });
  const user = join(root, 'user'); fs.mkdirSync(user);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at INTEGER DEFAULT 1, source TEXT DEFAULT 'desktop',
    status TEXT DEFAULT 'active', working_dir TEXT, remote_host_id TEXT, agent_device_id TEXT,
    extra_dirs TEXT DEFAULT '[]', writable_dirs TEXT DEFAULT '[]');
    CREATE TABLE writes (session_id TEXT);
    CREATE TRIGGER audit AFTER UPDATE OF extra_dirs ON sessions BEGIN INSERT INTO writes VALUES (new.id); END;`);
  for (const key of ['first', 'second']) db.prepare('INSERT INTO sessions (id, extra_dirs) VALUES (?, ?)').run(key, JSON.stringify([user]));
  const custom = join(picked, id), managed = paths.defaultRoot(id);
  assert.ok((await store.setBinding(id, picked)).ok);
  fs.mkdirSync(join(custom, '.cindy-library'), { recursive: true });
  fs.writeFileSync(join(custom, '.cindy-library/meta.json'), JSON.stringify({ version: 1, ghostId: id, createdAt: 1 }));
  fs.writeFileSync(join(custom, 'item'), 'kept');
  const runtime = {
    profileDir: profile, ownerId: 'A', assertCurrent: () => assert.ok(state.active), archiveServices: { bindingStore: store },
    getGhostReadOnly: () => ({ enabled: true, instanceKey: id, manifest: { id: 'hello', library: true },
      approval: { state: 'approved', revision: state.revision } } as InstalledGhost),
  };
  type Live = NonNullable<ReturnType<LibraryGrantPorts['session']>>;
  const sessions = new Map<string, Live>(), roots = new Map<string, string | null>();
  const events: string[] = [], reports: Parameters<LibraryGrantPorts['report']>[0][] = [];
  for (const key of ['first', 'second']) sessions.set(key, {
    id: key, capabilities: { extraDirs: { supported: true } },
    async setExtraDirs(dirs, library, remote, options) {
      state.applying?.();
      options.assertCurrent();
      assert.deepEqual(dirs, library ? [user, library] : [user]);
      if (state.fail) throw new Error('runtime update failed');
      events.push(key); roots.set(key, library);
    },
  });
  let focus: ReturnType<LibraryGrantPorts['focus']> = null;
  const api = createLibraryGrantRuntime({
    plugins: () => runtime, admission: () => lease, holdGeneration: () => state.generation,
    focus: () => focus, active: () => [...sessions.values()], session: key => sessions.get(key),
    async terminateIfCurrent(session) {
      if (sessions.get(session.id) === session) { sessions.delete(session.id); roots.delete(session.id); }
    },
    changed(key) { assert.ok(key); state.published?.(); },
    report: event => reports.push(event),
  });
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const [action, key] = args[0] as [string, string];
      const { registration, signal } = document;
      if (action === 'focus') {
        focus = key ? { registration, sessionId: key, pluginId: id, revision: 'v1' } : null;
        return true;
      }
      const check = () => { document.assertCurrent(); lease.assertCurrent(); };
      const writer = api.grant({ registration, id, signal, check });
      await state.captured?.();
      if (action === 'unbind' || action === 'revert') await store.removeBinding(id);
      if (action === 'revert') {
        fs.mkdirSync(path.dirname(managed), { recursive: true });
        fs.renameSync(custom, managed);
      }
      const destination = action === 'unbind' || action === 'revert' ? managed : custom;
      try {
        const result = await writer(destination, check);
        if (result !== 'granted') api.reconcile(runtime, id, result);
        if (action === 'repeat') await writer(destination, check);
        return result;
      } catch (error) {
        api.reconcile(runtime, id, error);
        throw error;
      }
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
    controllers.close(); server.closeAllConnections();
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
        documentTicket: opened.result, args: [[action, ...params]],
      }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  const a = await window();
  assert.equal((await a.call('focus', 'first')).status, 200);
  return { a, window, bindingFile: paths.bindingFile, custom, managed, user, db, events, sessions, reports, state, store, occupancy, client,
    hold() { state.generation++; state.held = true; },
    slots(key = 'first') { return JSON.parse(db.prepare('SELECT extra_dirs FROM sessions WHERE id=?').pluck().get(key) as string); },
    read(key: string, dir: string) {
      if (roots.get(key) !== dir) throw new Error('access denied');
      return fs.readFileSync(join(dir, 'item'), 'utf8');
    },
    writes() { return db.prepare('SELECT session_id FROM writes').pluck().all(); },
  };
}

test('switching registered windows clears the previous task before granting the new one', async t => {
  const f = await fixture(t), b = await f.window();
  assert.equal((await f.a.call('grant')).result, 'granted');
  assert.equal(f.read('first', f.custom), 'kept');
  assert.equal((await b.call('focus', 'second')).status, 200);
  assert.equal((await b.call('grant')).result, 'granted');
  assert.deepEqual(f.events, ['first', 'first', 'second']);
  assert.deepEqual(f.writes(), f.events);
  assert.deepEqual(f.slots(), [f.user]);
  assert.deepEqual(f.slots('second'), [f.user, libraryExtraDirSlot(f.custom)]);
  assert.throws(() => f.read('first', f.custom), /access denied/);
  assert.equal(f.read('second', f.custom), 'kept');
  assert.deepEqual(f.reports, []);
});

test('unbind revokes custom access even though the files survive', async t => {
  const f = await fixture(t);
  assert.equal((await f.a.call('grant')).result, 'granted');
  assert.equal((await f.a.call('unbind')).result, 'not-granted');
  assert.deepEqual(f.slots(), [f.user]);
  assert.throws(() => f.read('first', f.custom), /access denied/);
  assert.equal(fs.readFileSync(join(f.custom, 'item'), 'utf8'), 'kept');
  assert.equal(f.reports[0]?.stage, 'not-granted');
});

test('revert replaces the custom slot with only the default library', async t => {
  const f = await fixture(t);
  assert.equal((await f.a.call('grant')).result, 'granted');
  assert.equal((await f.a.call('revert')).result, 'granted');
  assert.deepEqual(f.slots(), [f.user, libraryExtraDirSlot(f.managed)]);
  assert.throws(() => f.read('first', f.custom), /access denied/);
  assert.equal(f.read('first', f.managed), 'kept');
});

test('retired focus never lends the previous selection to another document', async t => {
  const f = await fixture(t), b = await f.window();
  assert.equal((await f.a.call('grant')).result, 'granted');
  f.state.captured = async () => { await b.call('focus', 'second'); };
  assert.equal((await f.a.call('grant')).result, 'superseded');
  f.state.captured = undefined;
  assert.equal((await f.a.call('grant')).result, 'not-granted');
  assert.deepEqual(f.slots(), [f.user]);
  assert.deepEqual(f.slots('second'), [f.user]);
  assert.deepEqual(f.events, ['first', 'first']);
});

test('failed runtime revoke closes the affected session and records one reconciliation', async t => {
  const f = await fixture(t);
  assert.equal((await f.a.call('grant')).result, 'granted');
  f.state.fail = true;
  assert.equal((await f.a.call('unbind')).ok, false);
  assert.deepEqual(f.reports, [{ ownerId: 'A', id, sessionId: 'first', stage: 'runtime' }]);
  assert.deepEqual(f.slots(), [f.user]);
  assert.equal(f.sessions.has('first'), false);
  assert.throws(() => f.read('first', f.custom), /access denied/);
  assert.equal((await f.store.readSnapshot()).bindings[id], undefined);
  assert.equal(fs.readFileSync(join(f.custom, 'item'), 'utf8'), 'kept');
});

test('a captured writer cannot be replayed', async t => {
  const f = await fixture(t);
  assert.equal((await f.a.call('repeat')).ok, false);
  assert.deepEqual(f.events, ['first']);
  assert.deepEqual(f.writes(), ['first']);
});

for (const route of ['remote_host_id', 'agent_device_id', 'writable_dirs']) test('excludes ' + route, async t => {
  const f = await fixture(t);
  f.db.prepare('UPDATE sessions SET ' + route + '=?').run(route === 'writable_dirs' ? JSON.stringify([f.custom]) : 'remote');
  assert.equal((await f.a.call('grant')).result, 'not-granted');
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.writes(), []);
});

for (const fault of ['approval', 'inode', 'binding', 'workdir', 'generation']) test('locked recheck ' + fault, async t => {
  const f = await fixture(t);
  f.state.applying = () => {
    if (fault === 'approval') f.state.revision = 'v2';
    if (fault === 'inode') { fs.renameSync(f.custom, f.custom + '-old'); fs.mkdirSync(f.custom); }
    if (fault === 'binding') fs.appendFileSync(f.bindingFile, ' ');
    if (fault === 'workdir') f.db.prepare('UPDATE sessions SET working_dir=?').run(f.custom);
    if (fault === 'generation') f.state.generation++;
  };
  assert.equal((await f.a.call('grant')).ok, false);
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.events, []);
});

for (const phase of ['before', 'after']) for (const fault of ['hold', 'owner', 'db', 'lease', 'retire']) {
  test(phase + ' commit ' + fault, async t => {
    const f = await fixture(t);
    const change = () => {
      if (fault === 'hold') f.hold();
      if (fault === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (fault === 'db') setCurrentDbClient(f.client, 'A');
      if (fault === 'lease') f.occupancy.release();
      if (fault === 'retire') f.state.active = false;
    };
    if (phase === 'before') f.state.captured = fault === 'retire' ? async () => { await f.a.retire(); } : change;
    else f.state.published = change;
    const result = await f.a.call('grant');
    assert.equal(result.ok, fault === 'hold' && phase === 'after', JSON.stringify(result));
    assert.deepEqual(f.writes(), phase === 'after' ? ['first'] : []);
    assert.deepEqual(f.events, f.writes());
  });
}

test('no focus removes offline library slots and preserves user directories', async t => {
  const f = await fixture(t);
  f.sessions.clear();
  assert.equal((await f.a.call('grant')).result, 'granted');
  assert.equal((await f.a.call('focus', '')).status, 200);
  assert.equal((await f.a.call('grant')).result, 'not-granted');
  assert.deepEqual(f.slots(), [f.user]);
  assert.deepEqual(f.writes(), ['first', 'first']);
});
