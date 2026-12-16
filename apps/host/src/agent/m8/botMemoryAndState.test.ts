import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { buildBotMemoryScopeKey, MakerMemoryManager } from '@cindy/maker-core';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { botProfileMemoryDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { createHostMemoryManager } from '../memory.js';
import { createHostBotMemoryAndState, createHostCollaborationSettings, type BotRuntimeAuthority } from './botMemoryAndState.js';

const prefix = 'local-db:bots:memory:';
const state = 'maker:bot-read-state';
const settings = 'maker:collaboration-settings:';
const filename = 'user_note.md';

async function profile(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm8-memory-')));
  configureUserDataDir(root);
  const session = commitVolatileAppSession('cloud', 'A', true);
  const owner = { dataOwnerId: 'A', generation: session.generation };
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  const lease = occupancy.admission!;
  const live = { hold: 1, role: 'main' as ReturnType<BotRuntimeAuthority['documentRole']>, authorized: true };
  const replies: Array<() => boolean> = [];
  const ctx = { owner: getActiveDataOwnerPushStamp(), caller: 'local' as const, callerDocument: 'doc',
    signal: new AbortController().signal, assertCallerAuthorized() { if (!live.authorized) throw new Error('expired'); },
    registerReplyCheck: (check: () => boolean) => replies.push(check) };
  const ports = {
    profileDir: root, readOwnerStamp: getActiveDataOwnerPushStamp, admission: () => lease,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => live.hold,
    assertWritable: () => lease.assertCurrent(), documentRole: (doc: string) => doc === 'doc' ? live.role : null,
    log: { info() {}, warn() {} },
  };
  const close: Array<() => void> = [];
  t.after(() => { for (const cleanup of close) cleanup(); occupancy.release(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, owner, live, replies, ctx, ports, lease, close };
}

async function fixture(t: TestContext) {
  const p = await profile(t);
  const db = new Database(ownerScopedUserDataPath('bots.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  db.exec(`CREATE TABLE bot_profiles(id TEXT, status TEXT, canonical_session_id TEXT, current_version INTEGER);
    CREATE TABLE bot_profile_versions(bot_id TEXT,version INTEGER,capabilities_json TEXT);
    INSERT INTO bot_profiles VALUES ('bot','active','session-A',1)`);
  setCurrentDbClient(client, 'A');
  const manager = createHostMemoryManager({ userDataDir: p.root, ownerId: 'A' });
  const runtime = { manager: manager as typeof manager | null };
  p.close.push(() => { manager.dispose(); clearCurrentDbClient(client); db.close(); });
  const folder = botProfileMemoryDir(ownerScopedUserDataPath(), 'bot');
  const store = await MakerMemoryManager.withRequestAdmission(directory => {
    if (directory) assert.equal(directory, folder);
  }, () => manager.getStore(buildBotMemoryScopeKey('bot'), { skipDisabledCheck: true }));
  await store.write({ type: 'user', name: 'note', title: 'Before', description: 'Note', body: 'old' });
  const file = path.join(folder, filename);
  const bytes = fs.readFileSync(file);
  const refreshed = Promise.withResolvers<string>();
  const pushes: unknown[] = [];
  const bindings = createHostBotMemoryAndState({
    ...p.ports, makerMemory: () => runtime.manager, publish: event => pushes.push(event),
    inputQueue: { refreshCompanionResources: id => refreshed.resolve(id) },
  });
  const invoke = async (key: string, ...args: unknown[]) => bindings[key]!(args, p.ctx);
  const read = async () => await invoke(prefix + 'read', 'bot', filename) as { body: string; updatedAt: string };
  const before = await read();
  const input = { botId: 'bot', filename, expectedUpdatedAt: before.updatedAt, body: 'revised', title: 'After' };
  return { ...p, folder, file, bytes, invoke, read, input, pushes, refreshed, runtime, client, store };
}

test('Host manager resolves the account bot folder and the same record through list and read', async t => {
  const f = await fixture(t);
  const records = await f.invoke(prefix + 'list', 'bot') as Array<{ filename: string }>;
  assert.deepEqual(records.map(row => row.filename), [filename]);
  assert.equal((await f.read()).body, 'old');
  assert.equal(fs.realpathSync(f.file), path.join(ownerScopedUserDataPath(), 'bots', 'bot', 'memories', filename));
});

for (const action of ['update', 'delete']) {
  test('memory ' + action + ' delivers after publication but skips held index writes', { timeout: 30000 }, async t => {
    const f = await fixture(t);
    const index = path.join(f.folder, 'MEMORY.md');
    const prior = fs.readFileSync(index);
    const listed = await f.invoke(prefix + 'list', 'bot') as Array<{ filename: string }>;
    assert.ok(listed.some(row => row.filename === filename));
    const rename = fs.promises.rename;
    const unlink = fs.promises.unlink;
    let commits = 0;
    const published = () => { commits++; f.live.hold++; };
    t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
      await rename(...args);
      if (args[1] === f.file) published();
    });
    t.mock.method(fs.promises, 'unlink', async (...args: Parameters<typeof unlink>) => {
      await unlink(...args);
      if (args[0] === f.file) published();
    });
    const result = await f.invoke(prefix + action, f.input);
    assert.equal(commits, 1);
    assert.ok(f.replies.at(-1)!());
    assert.deepEqual(fs.readFileSync(index), prior);
    if (action === 'update') {
      assert.equal((result as { body: string }).body, 'revised');
      assert.match(fs.readFileSync(f.file, 'utf8'), /revised/);
      assert.equal(await f.refreshed.promise, 'session-A');
    } else assert.equal(fs.existsSync(f.file), false);
    const query = action === 'update' ? 'revised' : 'old';
    const searches = await Promise.all([1, 2].map(() => f.store.search(query)));
    for (const hits of searches) assert.deepEqual(hits.map(hit => hit.filename), action === 'update' ? [filename] : []);
    const found = await f.invoke(prefix + 'list', 'bot', query) as Array<{ filename: string }>;
    assert.deepEqual(found.map(row => row.filename), action === 'update' ? [filename] : []);
    const summary = await f.store.getIndex();
    if (action === 'update') assert.match(summary, /After/);
    else assert.doesNotMatch(summary, /Before/);
    await f.store.write({ type: 'user', name: 'later', title: 'Later', description: 'Later', body: 'later' });
    assert.match(fs.readFileSync(index, 'utf8'), action === 'update' ? /After/ : /Later/);
    assert.doesNotMatch(fs.readFileSync(index, 'utf8'), /Before/);
  });

  for (const cut of ['hold', 'release', 'directory', 'symlink']) {
    const swapsFolder = cut === 'directory' || cut === 'symlink';
    test('memory ' + action + ' keeps both files intact on ' + cut, {
      skip: swapsFolder && process.platform === 'win32' && 'Windows refuses to rename the memory folder while the write holds it open',
    }, async t => {
      const f = await fixture(t);
      const result = f.invoke(prefix + action, f.input);
      if (cut === 'hold') f.live.hold++;
      if (cut === 'release') f.lease.release();
      const moved = f.folder + '-old';
      if (swapsFolder) {
        fs.renameSync(f.folder, moved);
        if (cut === 'directory') fs.cpSync(moved, f.folder, { recursive: true });
        else fs.symlinkSync(moved, f.folder, 'dir');
      }
      await assert.rejects(result);
      assert.deepEqual(fs.readFileSync(f.file), f.bytes);
      if (fs.existsSync(moved)) assert.deepEqual(fs.readFileSync(path.join(moved, filename)), f.bytes);
    });
  }
}

test('memory mutations rebuild the index while admitted and delete the selected file', async t => {
  const f = await fixture(t);
  await f.invoke(prefix + 'update', f.input);
  assert.equal((await f.read()).body, 'revised');
  assert.match(fs.readFileSync(path.join(f.folder, 'MEMORY.md'), 'utf8'), /After|revised/);
  await f.invoke(prefix + 'delete', { ...f.input, expectedUpdatedAt: (await f.read()).updatedAt });
  assert.deepEqual(await f.invoke(prefix + 'list', 'bot'), []);
});

test('a successor cannot list or read an existing same-name bot across A to B to A', async t => {
  const f = await fixture(t);
  for (const id of ['B', 'A']) {
    commitVolatileAppSession('cloud', id, true);
    f.ctx.owner = getActiveDataOwnerPushStamp();
    setCurrentDbClient(f.client, id);
    await assert.rejects(f.invoke(prefix + 'list', 'bot'), /OWNER_CHANGED/);
    await assert.rejects(f.read(), /OWNER_CHANGED/);
  }
});

for (const cut of ['release', 'owner', 'manager']) {
  test('memory rejects committed delivery after ' + cut + ' change', async t => {
    const f = await fixture(t);
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
      await rename(...args);
      if (args[1] === f.file) {
        if (cut === 'release') f.lease.release();
        if (cut === 'owner') commitVolatileAppSession('cloud', 'B', true);
        if (cut === 'manager') f.runtime.manager = null;
      }
    });
    await assert.rejects(f.invoke(prefix + 'update', f.input));
    assert.match(fs.readFileSync(f.file, 'utf8'), /revised/);
    assert.equal(f.replies.at(-1)!(), false);
  });
}

test('read state is confined to the original main or secondary document', async t => {
  const f = await fixture(t);
  const merge = { action: 'merge', owner: f.owner, positions: [{ identity: { kind: 'bot', id: 'bot' }, ackAt: 17 }] };
  const snapshot = { action: 'snapshot', owner: f.owner };
  f.live.role = 'other';
  await assert.rejects(f.invoke(state, merge), /PERMISSION_DENIED/);
  await assert.rejects(f.invoke(state, snapshot), /PERMISSION_DENIED/);
  assert.deepEqual(f.pushes, []);
  f.live.role = 'main';
  await f.invoke(state, merge);
  assert.equal(f.pushes.length, 1);
  f.live.role = 'secondary';
  const read = await f.invoke(state, snapshot) as { positions: unknown[] };
  assert.deepEqual(read.positions, merge.positions);
  f.live.authorized = false;
  assert.equal(f.replies.at(-1)!(), false);
  await assert.rejects(f.invoke(state, merge), /expired/);
});

test('standalone settings keep committed hold receipts and block old writers before set and reset', async t => {
  const f = await profile(t);
  const routes = createHostCollaborationSettings(f.ports);
  const file = path.join(f.root, 'collaboration-settings.json');
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (args[1] === file) f.live.hold++;
  });
  t.mock.method(fs, 'unlinkSync', (...args: Parameters<typeof unlink>) => {
    unlink(...args);
    if (args[0] === file) f.live.hold++;
  });
  const set = () => routes[settings + 'set']!([{ key: 'workerIdleReleaseMinutes', value: 7 }], f.ctx);
  const reset = () => routes[settings + 'reset']!([], f.ctx);
  const pending = Promise.resolve(set());
  f.live.hold++;
  await assert.rejects(pending);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await set() as { workerIdleReleaseMinutes: number }).workerIdleReleaseMinutes, 7);
  const original = fs.readFileSync(file);
  const stale = Promise.resolve(reset());
  f.live.hold++;
  await assert.rejects(stale);
  assert.deepEqual(fs.readFileSync(file), original);
  await reset();
  assert.equal(f.live.hold, 5);
  assert.equal(fs.existsSync(file), false);
  const old = Promise.resolve(set());
  f.lease.release();
  await assert.rejects(old);
  assert.equal(fs.existsSync(file), false);
});
