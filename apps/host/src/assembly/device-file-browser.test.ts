import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import WebSocket from 'ws';
import { DeviceLinkClient, DL_SUBSCRIBE_CHANNEL, DL_UNSUBSCRIBE_CHANNEL, FILE_BROWSER_EVENT_CHANNEL,
  FILE_BROWSER_REMOTE_OP_CHANNEL as channel, fsWatchTopic, PROTOCOL_VERSION, sharedTaskGuestPeer } from '@cindy/device-link';
import { activeOwnerScopeKey, commitVolatileAppSession, dataOwnerStorageKey, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.js';
import * as subscriptions from '../../../desktop/src/main/device-link/subscriptions.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { holdError } from '../agent/profile-hold.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { registerDeviceFileBrowser, wireDeviceFileSource } from './device-file-browser.js';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'device-files-')));
const logDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'device-files-logs-')));
const home = path.join(base, 'home');
process.env.HOME = process.env.USERPROFILE = home;
process.once('exit', () => {
  try { flushMainLogSync({ enterSyncMode: true }); } catch {}
  try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(logDir, { recursive: true, force: true }); } catch {}
});
initLogger({ logDir, level: 'debug', isPackaged: true, version: 'device-files' });

const PRIVATE = 'marker-d3-private';
const guestPeer = sharedTaskGuestPeer('shared', 'member', 'guest');

function findRealRg(): string | null {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const bundled = path.resolve(import.meta.dirname, '../../..', 'ripgrep-bin', `${process.platform}-${process.arch}`, exe);
  for (const candidate of [bundled, 'rg']) {
    if (spawnSync(candidate, ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0) return candidate;
  }
  return null;
}

const REAL_RG = findRealRg();

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 200_000; turn++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not reached');
}

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(base, 'case-'));
  const profileDir = path.join(root, 'CindyHost', resolveHostRegion());
  const dirs = { repo: path.join(root, 'repo'), companion: path.join(root, 'team', 'companion'), plain: path.join(root, 'plain'),
    chat: path.join(profileDir, 'chat-workspaces', 'chat'), ssh: path.join(home, '.ssh') };
  for (const dir of [...Object.values(dirs), path.join(dirs.repo, 'src')]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [...Object.values(dirs), profileDir, root]) fs.writeFileSync(path.join(dir, 'note.txt'), PRIVATE);
  fs.symlinkSync(root, path.join(dirs.repo, 'outside'), 'junction');
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const sql = new Database(path.join(ownerScopedUserDataPath(), 'session.sqlite'));
  sql.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec('CREATE TABLE sessions (' + Object.values(getTableColumns(sessions))
    .map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  sql.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, hidden_at INTEGER)');
  sql.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT)');
  sql.function('stored', dir => normalizeWorkingDirForStorage(dir as string));
  const insert = sql.prepare("INSERT INTO sessions(id,status,working_dir,remote_host_id,source) VALUES(?,'idle',stored(?),?,?)");
  insert.run('task', dirs.repo, null, 'desktop');
  insert.run('chat', dirs.chat, null, 'desktop');
  insert.run('companion', dirs.companion, null, 'bot');
  insert.run('remote', '/srv/ssh', 'ssh-fixture', 'desktop');
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  t.after(() => {
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    setSharedTaskDispatchHost(null);
  });
  return { ...dirs, root, profileDir, sql, db, note: path.join(dirs.repo, 'note.txt') };
}
type World = ReturnType<typeof setup>;

function fakeWatch(t: TestContext) {
  const watchers: { dir: string; closed: boolean; change(name: string): void }[] = [];
  const original = fs.watch;
  fs.watch = ((dir: string, _options: unknown, changed: (type: string, name: string) => void) => {
    const watcher = { dir, closed: false, change: (name: string) => changed('change', name) };
    watchers.push(watcher);
    return Object.assign(new EventEmitter(), { close() { watcher.closed = true; } });
  }) as never;
  syncBuiltinESMExports();
  t.after(() => { fs.watch = original; syncBuiltinESMExports(); });
  return watchers;
}

async function cloud(t: TestContext) {
  const state = { reject: false, redirect: '', servers: [] as string[], gate: Promise.resolve() as Promise<unknown>, puts: [] as { key: string; body: Buffer }[],
    issued: [] as string[], removed: [] as string[], aborted: [] as string[], owners: [] as string[], onBytes: (_key: string) => {} };
  const server = http.createServer(async (request, response) => {
    const key = request.url!.slice(1);
    const chunks: Buffer[] = [];
    let aborted = false;
    try {
      for await (const chunk of request) { chunks.push(chunk); state.onBytes(key); }
    } catch { aborted = true; }
    if (aborted || !request.complete) {
      state.aborted.push(key);
      return;
    }
    state.puts.push({ key, body: Buffer.concat(chunks) });
    await state.gate;
    if (state.redirect && request.method === 'PUT') return response.writeHead(303, { location: state.redirect }).end();
    response.writeHead(state.reject ? 403 : 200).end(state.reject ? `<Error><Code>AccessDenied</Code><Key>${key}</Key></Error>` : '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { port } = server.address() as { port: number };
  const serverApi = async (_path: string, { method, body, baseUrl }: { method: string; body: { key: string }; baseUrl: string }) => {
    assert.match(baseUrl, /^https:/);
    state.owners.push(activeOwnerScopeKey());
    state.servers.push(baseUrl);
    if (method === 'DELETE') { state.removed.push(body.key); return { deleted: true }; }
    const key = 'marker-d3-key-' + state.issued.length;
    state.issued.push(key);
    return { key, putUrl: `http://127.0.0.1:${port}/${key}`, expiresAt: '' };
  };
  return { account: { realm: resolveHostRegion() as string | null }, serverApi, state };
}

function pause(state: { gate: Promise<unknown> }) {
  let resume = () => {};
  state.gate = new Promise<void>(resolve => { resume = resolve; });
  return () => resume();
}

type Transfer = { ok: boolean; state?: string; key?: string; message?: string; size?: number; uploaded?: number };
async function settled(status: () => Promise<unknown>) {
  for (let turn = 0; turn < 200_000; turn++) {
    const reply = await status() as Transfer;
    if (!reply.ok || reply.state !== 'uploading') return reply;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('The upload did not settle');
}

function routed(t: TestContext, w: World, rg = 'rg', transfer: { account?: object; serverApi?: unknown } = {}) {
  const registry = createInvokeRegistry();
  const pushes: { payload: unknown; owner: unknown }[] = [];
  const state = { connection: {}, epoch: '1', held: null as string | null, generation: 0, enabled: true, trusted: true,
    live: true, share: true, canWrite: true, settings: { status: 'ready', value: {} } as { status: string; value?: object } };
  const guest = { author: { sharedTaskId: 'shared', memberId: 'member', sessionId: 'task', accountId: 'other', displayName: 'Member' },
    isCurrent: () => state.share,
    authorize: (permission: string) => state.share && (permission === 'file.read' || (permission === 'file.write' && state.canWrite)) };
  setSharedTaskDispatchHost({ capturePeer: (id: string) => id === guestPeer ? guest : null } as never);
  const hold = () => state.held;
  wireDeviceFileSource({ hostWriteRefusal: hold, agentGraph: { getRipgrepBinaryPath: () => rg },
    get account() { return transfer.account; }, serverApi: transfer.serverApi } as never);
  const files = registerDeviceFileBrowser({
    registry, profileDir: w.profileDir, hostWriteRefusal: hold, current: () => state.live,
    authority: {
      controllerAllowed: id => ['phone', 'tablet'].includes(id) && state.trusted,
      readDeviceLinkSettings: () => ({ remoteControlEnabled: state.enabled }),
      access: { deviceAccessGeneration: () => 0, isControllerAccessAllowed: () => true, remoteControlAccessGeneration: () => 0 },
      dispatch: {
        captureInboundController(id) {
          const link = state.connection;
          return () => link === state.connection && ['phone', 'tablet', guestPeer].includes(id);
        },
        remoteInvokeEpoch: () => state.epoch,
      },
    },
    assertWritable() { if (state.held) throw holdError(state.held); },
    holdGeneration: () => state.generation,
    inspectDeviceLinkSettings: () => state.settings as never,
    push: (_channel, payload, owner) => { pushes.push({ payload, owner }); },
  });
  t.after(files.dispose);
  const call = (op: string, input: object = {}, peer = 'phone', beforeHandler?: () => unknown) =>
    files.admit(peer, channel, async () => {
      await beforeHandler?.();
      return runDeviceLinkInvokeContext({ channel, controllerDeviceId: peer, sharedTask: peer === guestPeer ? guest as never : undefined },
        () => registry.dispatch(channel, [{ op, workdir: w.repo, relPath: 'note.txt', ...input }]));
    });
  return { files, registry, state, call, pushes };
}

async function refused(request: Promise<unknown>, reason = /PERMISSION_DENIED/) {
  const reply = await request.then(value => JSON.stringify(value), (error: Error) => String(error));
  assert.match(reply, reason);
  assert.doesNotMatch(reply, new RegExp(PRIVATE));
}
const ok = async (request: Promise<unknown>) => {
  const reply = await request as { ok: boolean };
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply;
};

test('a paired phone browses, reads and edits a workspace, and nothing is served without an admitted request', async t => {
  const w = setup(t);
  const { call, registry } = routed(t, w);
  assert.deepEqual(await call('caps'), { ok: true, gzip: true, showIgnoredDirs: true, completeDirectoryListing: true,
    fileRead: false, dirExport: false, folderAttachment: false });
  assert.match(JSON.stringify(await call('listDir', { relPath: '' })), /note\.txt/);
  assert.match(JSON.stringify(await call('readFile')), new RegExp(PRIVATE));
  assert.equal((await call('stat') as { size: number }).size, PRIVATE.length);
  await ok(call('writeFile', { content: 'edited' }));
  assert.equal(fs.readFileSync(w.note, 'utf8'), 'edited');
  await ok(call('createFolder', { relPath: 'docs' }));
  await ok(call('createFile', { relPath: 'docs/new.md' }));
  await ok(call('renameEntry', { fromRel: 'docs/new.md', toRel: 'docs/kept.md' }));
  assert.ok(fs.existsSync(path.join(w.repo, 'docs', 'kept.md')));
  await ok(call('deleteEntry', { relPath: 'docs' }));
  assert.equal(fs.existsSync(path.join(w.repo, 'docs')), false);
  fs.writeFileSync(path.join(w.repo, 'logo.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await ok(call('thumbnail', { relPath: 'logo.png' }));
  for (const op of ['fileUrl', 'exportDirStart', 'exportDirStatus']) await refused(call(op), /REMOTE_UNSUPPORTED/);
  await refused(call('constructor'), /unknown op/);
  await refused(registry.dispatch(channel, [{ op: 'readFile', workdir: w.repo, relPath: 'note.txt' }]));
  await refused(call('readFile', {}, 'stranger'));
  await refused(call('readFile', { workdir: '/srv/ssh' }), /UNSUPPORTED_CAPABILITY/);
});

test('a request stays bound to the link, sign-in and account it arrived with', async t => {
  const w = setup(t);
  const { call, state } = routed(t, w);
  for (const change of [
    () => { state.connection = {}; },
    () => { state.epoch += '1'; },
    () => { state.enabled = false; },
    () => { state.trusted = false; },
    () => { state.live = false; },
    () => { setCurrentDbClient(createDbClientForHandle({ db: w.sql, drizzle: drizzle(w.sql) as never }), 'A'); },
    () => { commitVolatileAppSession('cloud', 'B', true); },
  ]) {
    for (const [op, input] of [['readFile', {}], ['writeFile', { content: 'late' }], ['deleteEntry', {}]] as const) {
      state.enabled = state.trusted = state.live = true;
      setCurrentDbClient(w.db, 'A');
      commitVolatileAppSession('cloud', 'A', true);
      await refused(call(op, input, 'phone', change));
      assert.equal(fs.readFileSync(w.note, 'utf8'), PRIVATE);
    }
  }
});

test('every write is refused while held, and a write from before the hold stays refused after it ends', async t => {
  const w = setup(t);
  const { call, state } = routed(t, w);
  const writes = [['writeFile', { content: 'late' }], ['createFile', { relPath: 'new.txt' }], ['createFolder', { relPath: 'new' }],
    ['renameEntry', { fromRel: 'note.txt', toRel: 'moved.txt' }], ['deleteEntry', {}]] as const;
  const before = fs.readdirSync(w.repo).sort();
  const untouched = () => {
    assert.deepEqual(fs.readdirSync(w.repo).sort(), before);
    assert.equal(fs.readFileSync(w.note, 'utf8'), PRIVATE);
  };
  for (const [op, input] of writes) {
    state.held = 'handing over';
    await refused(call(op, input), /handing over/);
    assert.match(JSON.stringify(await call('readFile')), new RegExp(PRIVATE));
    state.held = null;
    await refused(call(op, input, 'phone', () => { state.generation++; }), /PRECONDITION_FAILED/);
    untouched();
    const realpath = fs.promises.realpath;
    let checks = 0;
    let holdAt = 0;
    fs.promises.realpath = (async (...args: Parameters<typeof realpath>) => {
      if (++checks === holdAt) state.held = 'handing over';
      return realpath(...args);
    }) as never;
    syncBuiltinESMExports();
    try {
      holdAt = Infinity;
      await call('stat');
      for (holdAt = 1; ; holdAt++) {
        checks = 0;
        state.held = null;
        const reply = JSON.stringify(await call(op, input).catch((error: Error) => String(error)));
        if (checks < holdAt) break;
        assert.match(reply, /handing over/);
        untouched();
      }
      assert.ok(holdAt > 2);
    } finally {
      fs.promises.realpath = realpath;
      syncBuiltinESMExports();
      state.held = null;
    }
    fs.rmSync(w.repo, { recursive: true });
    fs.mkdirSync(path.join(w.repo, 'src'), { recursive: true });
    fs.writeFileSync(w.note, PRIVATE);
    fs.symlinkSync(w.root, path.join(w.repo, 'outside'), 'junction');
  }
});

test('path escapes, sensitive files, the Cindy profile and hidden companion folders are refused for reads and writes', async t => {
  const w = setup(t);
  const { call } = routed(t, w);
  for (const relPath of ['../note.txt', 'outside/note.txt']) {
    for (const op of ['readFile', 'exportFileStart']) await refused(call(op, { relPath }), /escape|outside|READ_FAILED/i);
    await refused(call('writeFile', { relPath, content: 'late' }), /escape|outside/i);
    await refused(call('deleteEntry', { relPath }), /escape|outside/i);
  }
  const blocked = [[home, '.ssh/note.txt'], [w.ssh, 'note.txt'], [path.join(home, '.ssh', '..'), '.ssh/note.txt'],
    [w.profileDir, 'note.txt'], [path.dirname(w.profileDir), resolveHostRegion() + '/note.txt'],
    [w.companion, 'note.txt'], [w.root, 'team/companion/note.txt'], [w.profileDir, 'chat-workspaces/chat/up/note.txt'],
    [home, '.ssh\\note.txt'], [w.root, 'team\\companion\\note.txt'], [w.root, path.relative(w.root, w.profileDir).split(path.sep).join('\\') + '\\note.txt']];
  fs.symlinkSync(w.profileDir, path.join(w.chat, 'up'), 'junction');
  for (const [name, target] of [['keys', w.ssh], ['friend', w.companion], ['data', w.profileDir]]) {
    const alias = path.join(w.root, name);
    fs.symlinkSync(target, alias, 'junction');
    blocked.push([alias, 'note.txt']);
  }
  if (process.platform === 'darwin') {
    blocked.push([home, '.SSH/note.txt']);
    for (const alias of ['/System/Volumes/Data', '/.nofollow']) blocked.push([alias + w.profileDir, 'note.txt'], [alias + home, '.ssh/note.txt']);
  }
  w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES('wide','idle',stored(?),'desktop')").run(w.root);
  for (const [workdir, relPath] of blocked) {
    for (const op of ['readFile', 'stat', 'thumbnail', 'exportFileStart', 'deleteEntry']) await refused(call(op, { workdir, relPath }));
    await refused(call('writeFile', { workdir, relPath, content: 'late' }));
    await refused(call('createFile', { workdir, relPath: relPath + '.new' }));
  }
  await refused(call('renameEntry', { workdir: home, fromRel: '.ssh', toRel: 'open' }));
  await refused(call('renameEntry', { workdir: w.root, fromRel: 'plain/note.txt', toRel: 'team/companion/in.txt' }));
  await refused(call('renameEntry', { workdir: w.root, fromRel: 'team', toRel: 'open' }));
  await refused(call('deleteEntry', { workdir: w.root, relPath: 'team' }));
  for (const dir of [w.companion, w.profileDir]) fs.symlinkSync(w.plain, path.join(dir, 'way-out'), 'junction');
  for (const alias of ['friend', 'data']) {
    await refused(call('deleteEntry', { workdir: w.root, relPath: alias + '/way-out' }));
    await refused(call('renameEntry', { workdir: w.root, fromRel: alias + '/way-out', toRel: 'plain/taken' }));
  }
  await refused(call('deleteEntry', { workdir: path.dirname(w.chat), relPath: 'chat' }));
  await refused(call('deleteEntry', { workdir: w.root, relPath: 'CindyHost' }));
  await refused(call('deleteEntry', { workdir: base, relPath: 'home' }));
  for (const dir of [w.companion, w.profileDir]) assert.ok(fs.lstatSync(path.join(dir, 'way-out')).isSymbolicLink());
  const names = async (workdir: string, relPath = '') =>
    (await call('listDir', { workdir, relPath, includeIgnored: true }) as { name: string }[]).map(entry => entry.name);
  fs.symlinkSync(path.join(w.root, 'team'), path.join(w.root, 'crew'), 'junction');
  assert.deepEqual([await names(w.root, 'team'), await names(w.root, 'crew'), await names(path.join(w.root, 'team'))], [[], [], []]);
  assert.deepEqual([(await names(home)).includes('.ssh'), await names(path.dirname(w.profileDir))], [false, []]);
  assert.ok((await names(w.root)).includes('plain'));
  for (const dir of [w.profileDir, w.companion, w.ssh, w.root, w.chat])
    assert.equal(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8'), PRIVATE);
  assert.match(JSON.stringify(await call('readFile', { workdir: w.chat })), new RegExp(PRIVATE));
  assert.match(JSON.stringify(await call('readFile', { workdir: w.plain })), new RegExp(PRIVATE));
  w.sql.exec("INSERT INTO bot_profiles VALUES('bot','active',NULL); INSERT INTO bot_session_links VALUES('companion','bot')");
  assert.match(JSON.stringify(await call('readFile', { workdir: w.companion })), new RegExp(PRIVATE));
  assert.deepEqual(await names(w.root, 'team'), ['companion']);
});

test('a sensitive folder that becomes a link while Host is running stays closed at its new place', async t => {
  const w = setup(t);
  const { call } = routed(t, w);
  await refused(call('readFile', { workdir: home, relPath: '.ssh/note.txt' }));
  const notes = path.join(home, 'notes'), moved = path.join(notes, 'moved');
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, 'plan.md'), PRIVATE);
  fs.renameSync(w.ssh, moved);
  fs.symlinkSync(moved, w.ssh, 'junction');
  t.after(() => {
    fs.unlinkSync(w.ssh);
    fs.renameSync(moved, w.ssh);
    fs.rmSync(notes, { recursive: true });
  });
  for (const [workdir, relPath] of [[home, 'notes/moved/note.txt'], [notes, 'moved/note.txt'], [moved, 'note.txt']] as const) {
    for (const op of ['readFile', 'stat', 'thumbnail', 'exportFileStart', 'deleteEntry']) await refused(call(op, { workdir, relPath }));
    await refused(call('writeFile', { workdir, relPath, content: 'late' }));
  }
  await refused(call('renameEntry', { workdir: home, fromRel: 'notes', toRel: 'open' }));
  const names = (await call('listDir', { workdir: home, relPath: 'notes', includeIgnored: true }) as { name: string }[]).map(entry => entry.name);
  assert.deepEqual(names, ['plan.md']);
  assert.equal(fs.readFileSync(path.join(moved, 'note.txt'), 'utf8'), PRIVATE);
  for (const [workdir, relPath] of [[home, 'notes/plan.md'], [w.plain, 'note.txt'], [w.repo, 'note.txt']] as const)
    assert.match(JSON.stringify(await call('readFile', { workdir, relPath })), new RegExp(PRIVATE));
});

test('a large or binary file is uploaded for the device that asked, and only that device can follow it', async t => {
  const w = setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  const { state: remote, ...transfer } = await cloud(t);
  const region = resolveHostRegion() === 'cn' ? 'global' : 'cn';
  transfer.account = { realm: null };
  const { call, state } = routed(t, w, 'rg', transfer);
  transfer.account = { realm: region };
  const bytes = Buffer.from([0, 255, 13, 10, 0]);
  fs.writeFileSync(path.join(w.repo, 'photo.png'), bytes);
  const input = { relPath: 'photo.png', maxBytes: bytes.length, reusable: true };
  const start = async (peer = 'phone', more: object = {}) => (await ok(call('exportFileStart', { ...input, ...more }, peer)) as never as { transferId: string }).transferId;
  const follow = (transferId: string, peer = 'phone') => settled(() => call('exportFileStatus', { transferId }, peer));

  const resume = pause(remote);
  const first = await start();
  assert.equal(await start(), first);
  resume();
  const done = await follow(first);
  assert.deepEqual([done.state, done.key, done.size, done.uploaded], ['done', 'marker-d3-key-0', bytes.length, bytes.length]);
  assert.deepEqual(remote.puts, [{ key: 'marker-d3-key-0', body: bytes }]);
  await refused(call('exportFileStatus', { transferId: first }, 'tablet'), /unknown transfer/);
  assert.equal((await follow(await start())).key, 'marker-d3-key-0');
  assert.equal((await follow(await start('tablet'), 'tablet')).key, 'marker-d3-key-1');
  assert.equal((await follow(await start('phone', { reusable: false }))).key, 'marker-d3-key-2');

  await refused(call('exportFileStart', { ...input, maxBytes: bytes.length - 1 }), /REMOTE_FILE_TOO_LARGE/);
  await refused(call('exportFileStart', { relPath: 'missing.png' }), /ENOENT/);
  await refused(call('exportFileStart', input, 'stranger'));
  for (const canWrite of [true, false]) {
    state.canWrite = canWrite;
    for (const op of ['exportFileStart', 'exportFileStatus']) await refused(call(op, { ...input, transferId: first }, guestPeer), /REMOTE_UNSUPPORTED/);
  }
  assert.equal(remote.issued.length, 3);
  assert.notEqual(readAuthEndpoints(region).deviceLinkApiBaseUrl, readAuthEndpoints(resolveHostRegion()).deviceLinkApiBaseUrl);
  assert.deepEqual([...new Set(remote.servers)], [readAuthEndpoints(region).deviceLinkApiBaseUrl]);

  state.connection = {};
  await refused(call('exportFileStatus', { transferId: first }), /unknown transfer/);
  remote.reject = true;
  const failed = await follow(await start());
  assert.equal(failed.state, 'error');
  assert.deepEqual(remote.removed, ['marker-d3-key-3']);
  flushMainLogSync();
  const logs = fs.readdirSync(logDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('');
  assert.match(logs, /uploaded size=5[^]*code=AccessDenied[^]*removed[^]*device file upload failed/);
  assert.doesNotMatch(logs, /marker-d3/);
});

test('an upload rechecks maxBytes on the actual file, never follows redirects, and rejects protected symlinks or backslash bypasses', async t => {
  const w = setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  const { state: remote, ...transfer } = await cloud(t);
  const { call } = routed(t, w, 'rg', transfer);
  const send = async (input: object) => {
    const started = await ok(call('exportFileStart', input)) as never as { transferId: string };
    return settled(() => call('exportFileStatus', started));
  };
  fs.writeFileSync(path.join(w.repo, 'src', 'note.txt'), 'nested');
  if (process.platform !== 'win32') {
    const literal = path.join(w.repo, 'src\\note.txt');
    fs.symlinkSync(path.join(w.companion, 'note.txt'), literal);
    fs.symlinkSync(path.join(w.companion, 'note.txt'), path.join(w.repo, 'direct-companion.txt'));
    fs.symlinkSync(path.join(w.ssh, 'note.txt'), path.join(w.repo, 'direct-ssh.txt'));
    await refused(call('exportFileStart', { relPath: 'src\\note.txt' }));
    await refused(call('exportFileStart', { relPath: 'direct-companion.txt' }));
    await refused(call('exportFileStart', { relPath: 'direct-ssh.txt' }));
    fs.unlinkSync(literal);
    fs.writeFileSync(literal, 'literal-backslash');
    assert.equal((await send({ relPath: 'src\\note.txt' })).state, 'done');
    assert.equal(String(remote.puts[0]?.body), 'literal-backslash');
  } else {
    assert.equal((await send({ relPath: 'src\\note.txt' })).state, 'done');
    assert.equal(String(remote.puts[0]?.body), 'nested');
  }

  const pub = path.join(w.root, 'public');
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(pub, 'open.txt'), 'visible');
  const { root: fsRoot } = path.parse(w.companion);
  const fromRoot = path.relative(fsRoot, w.companion).split(path.sep).join('/');
  fs.mkdirSync(path.join(w.root, fromRoot), { recursive: true });
  fs.writeFileSync(path.join(w.root, fromRoot, 'open.txt'), 'visible-drive');
  const mixed = 'team/companion/..\\..\\public\\x/../open.txt';
  for (const [relPath, expected] of [
    ...(process.platform === 'win32' ? [[mixed, 'visible'] as const] : []),
    [`./${fsRoot[0] === '/' ? 'C' : fsRoot[0]}:/../${fromRoot}/open.txt`, 'visible-drive'] as const,
  ]) {
    const before = remote.puts.length;
    assert.equal((await send({ workdir: w.root, relPath })).state, 'done', relPath);
    assert.equal(String(remote.puts[before]?.body), expected, relPath);
  }
  if (process.platform !== 'win32') {
    await refused(call('exportFileStart', { workdir: w.root, relPath: mixed }));
  }
  await refused(call('exportFileStart', { workdir: w.root, relPath: 'team\\companion\\note.txt' }));

  const growing = path.join(w.repo, 'growing.bin');
  fs.writeFileSync(growing, '1234');
  const origStat = fs.promises.stat;
  let grew = false;
  const issuedBefore = remote.issued.length;
  fs.promises.stat = (async (...args: Parameters<typeof origStat>) => {
    const st = await origStat(...args);
    if (!grew && String(args[0]) === growing) {
      grew = true;
      fs.writeFileSync(growing, '0123456789abcdef');
    }
    return st;
  }) as never;
  syncBuiltinESMExports();
  try {
    const grown = await send({ relPath: 'growing.bin', maxBytes: 6 });
    assert.equal(grown.state, 'error');
    assert.match(grown.message ?? '', /REMOTE_FILE_TOO_LARGE/);
    assert.equal(grown.key, undefined);
    assert.equal(grew, true);
    assert.equal(remote.issued.length, issuedBefore);
  } finally {
    fs.promises.stat = origStat;
    syncBuiltinESMExports();
  }

  remote.redirect = '/elsewhere';
  assert.equal((await send({ relPath: 'note.txt' })).state, 'error');
});

test('uploads are refused and running ones stop when encryption or a private relay is required', async t => {
  const w = setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  const { state: remote, ...transfer } = await cloud(t);
  const { call, state } = routed(t, w, 'rg', transfer);
  const relay = ownerScopedUserDataPath('device-link-relay', 'config.json');
  const using = (text: string) => { fs.mkdirSync(path.dirname(relay), { recursive: true }); fs.writeFileSync(relay, text); };
  const ready = state.settings;
  for (const [refuse, reason] of [
    [() => { state.settings = { status: 'ready', value: { agentNetEnabled: true, agentNetOnlyEncrypted: true } }; }, /encrypted-only-required/],
    [() => { state.settings = { status: 'unavailable' }; }, /settings-unavailable/],
    [() => using('{"active":{"relayId":"own"}}'), /private-relay-active/],
    [() => using('{'), /private-relay-unreadable/],
  ] as const) {
    const resume = pause(remote);
    const issued = remote.issued.length;
    const { transferId } = await ok(call('exportFileStart')) as never as { transferId: string };
    await until(() => remote.puts.length === remote.issued.length && remote.issued.length > issued);
    refuse();
    await refused(call('exportFileStart'), reason);
    await refused(call('exportFileStatus', { transferId }), /unknown transfer/);
    await ok(call('readFile'));
    resume();
    await until(() => remote.removed.at(-1) === remote.issued.at(-1));
    assert.equal(remote.issued.length, issued + 1);
    state.settings = ready;
    fs.rmSync(relay, { force: true });
  }
  state.settings = { status: 'ready', value: { agentNetEnabled: false, agentNetOnlyEncrypted: true } };
  remote.gate = Promise.resolve();
  const allowed = await ok(call('exportFileStart'));
  assert.equal((await settled(() => call('exportFileStatus', allowed))).state, 'done');
});

test('an upload is discarded when its link, sign-in, account or hold generation ends', async t => {
  const w = setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  const { state: remote, ...transfer } = await cloud(t);
  const { call, state, files } = routed(t, w, 'rg', transfer);
  state.held = 'handing over';
  await refused(call('exportFileStart'), /handing over/);
  state.held = null;
  await refused(call('exportFileStart', {}, 'phone', () => { state.generation++; }), /PRECONDITION_FAILED/);
  assert.deepEqual(remote.issued, []);
  const begin = async () => {
    const resume = pause(remote);
    const { transferId } = await ok(call('exportFileStart')) as never as { transferId: string };
    await until(() => remote.puts.length === remote.issued.length && remote.issued.length > remote.removed.length);
    return { transferId, resume, key: remote.issued.at(-1)! };
  };
  for (const change of [
    () => { state.connection = {}; },
    () => { state.epoch += '1'; },
    () => { state.enabled = false; },
    () => { state.trusted = false; },
    () => { state.live = false; },
    () => { state.held = 'handing over'; },
    () => { state.generation++; },
    () => { setCurrentDbClient(createDbClientForHandle({ db: w.sql, drizzle: drizzle(w.sql) as never }), 'A'); },
  ]) {
    const { transferId, resume, key } = await begin();
    change();
    await refused(call('exportFileStatus', { transferId }), /unknown transfer|PERMISSION_DENIED/);
    resume();
    await until(() => remote.removed.at(-1) === key);
    state.enabled = state.trusted = state.live = true;
    state.held = null;
    setCurrentDbClient(w.db, 'A');
    assert.notEqual((await settled(() => call('exportFileStatus', { transferId }))).state, 'done');
  }
  const closing = await begin();
  files.dispose();
  closing.resume();
  await until(() => remote.removed.at(-1) === closing.key);
  assert.equal(remote.removed.length, remote.issued.length);
});

test('an upload from the previous account never reaches the server as the next one', async t => {
  const w = setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  const { state: remote, ...transfer } = await cloud(t);
  const { call } = routed(t, w, 'rg', transfer);
  const owner = activeOwnerScopeKey();
  const resume = pause(remote);
  const { transferId } = await ok(call('exportFileStart')) as never as { transferId: string };
  await until(() => remote.puts.length === 1);
  commitVolatileAppSession('cloud', 'B', true);
  setCurrentDbClient(w.db, 'B');
  await refused(call('exportFileStatus', { transferId }), /unknown transfer/);
  resume();
  remote.gate = Promise.resolve();
  const next = await ok(call('exportFileStart')) as never as { transferId: string };
  assert.equal((await settled(() => call('exportFileStatus', next))).key, 'marker-d3-key-1');
  assert.deepEqual(remote.owners, [owner, activeOwnerScopeKey()]);
  assert.deepEqual(remote.removed, []);
});

test('a small file upload stops mid-stream when encryption becomes required, held or the account changes', async t => {
  const w = setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  const ownerA = activeOwnerScopeKey();
  const { state: remote, ...transfer } = await cloud(t);
  const { call, state } = routed(t, w, 'rg', transfer);
  const ready = state.settings;
  const small = path.join(w.repo, 'small.bin');
  fs.writeFileSync(small, Buffer.alloc(16 << 20));

  const duringUpload = (key: string, change: () => void) => (uploading: string) => { if (uploading === key) change(); };
  remote.onBytes = duringUpload('marker-d3-key-0', () => { state.settings = { status: 'ready', value: { agentNetEnabled: true, agentNetOnlyEncrypted: true } }; });
  const encrypted = await ok(call('exportFileStart', { relPath: 'small.bin' })) as never as { transferId: string };
  await until(() => remote.removed.includes('marker-d3-key-0'));
  assert.equal(remote.puts.some(entry => entry.key === 'marker-d3-key-0'), false, 'small upload finished instead of stopping mid-stream');
  await refused(call('exportFileStatus', encrypted), /unknown transfer/);

  state.settings = ready;
  remote.onBytes = duringUpload('marker-d3-key-1', () => { state.held = 'handing over'; });
  const held = await ok(call('exportFileStart', { relPath: 'small.bin' })) as never as { transferId: string };
  await until(() => remote.removed.includes('marker-d3-key-1'));
  assert.equal(remote.puts.some(entry => entry.key === 'marker-d3-key-1'), false, 'held small upload finished instead of stopping mid-stream');
  await refused(call('exportFileStatus', held), /unknown transfer/);

  state.held = null;
  remote.onBytes = duringUpload('marker-d3-key-2', () => {
    commitVolatileAppSession('cloud', 'B', true);
    setCurrentDbClient(w.db, 'B');
  });
  const switched = await ok(call('exportFileStart', { relPath: 'small.bin' })) as never as { transferId: string };
  await until(() => remote.aborted.includes('marker-d3-key-2'));
  assert.equal(remote.puts.some(entry => entry.key === 'marker-d3-key-2'), false, 'account-switched small upload finished instead of stopping mid-stream');
  await refused(call('exportFileStatus', switched), /unknown transfer/);
  remote.onBytes = () => {};
  const next = await ok(call('exportFileStart', { relPath: 'note.txt' })) as never as { transferId: string };
  assert.equal((await settled(() => call('exportFileStatus', next))).key, 'marker-d3-key-3');
  assert.deepEqual(remote.owners, [ownerA, ownerA, ownerA, ownerA, ownerA, activeOwnerScopeKey()]);
  assert.deepEqual(remote.removed, ['marker-d3-key-0', 'marker-d3-key-1']);
});

test('a thumbnail shows the image that was checked, however its path is written', async t => {
  const w = setup(t);
  const { call } = routed(t, w);
  const image = (dir: string, width: number) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'photo.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="4"><rect width="${width}" height="4"/></svg>`);
  };
  for (const [dir, workdir, peer] of [[w.companion, w.root, 'phone'], [w.profileDir, w.root, 'phone'], [w.ssh, home, 'phone'], [path.join(w.repo, 'inner'), w.repo, guestPeer]] as const) {
    if (peer === guestPeer) w.sql.prepare("UPDATE sessions SET working_dir = stored(?) WHERE id = 'companion'").run(dir);
    image(dir, 32);
    image(path.join(workdir, 'public'), 8);
    const relative = path.relative(workdir, dir).split(path.sep).join('/');
    const { root } = path.parse(dir);
    const fromRoot = path.relative(root, dir).split(path.sep).join('/');
    image(path.join(workdir, fromRoot), 8);
    const up = relative.split('/').map(() => '..').join('\\');
    await refused(call('thumbnail', { workdir, relPath: `${relative}/photo.svg` }, peer));
    const mixed = `${relative}/${up}\\public\\x/../photo.svg`;
    for (const relPath of ['public/photo.svg', ...(process.platform === 'win32' ? [mixed] : []), `./${root[0] === '/' ? 'C' : root[0]}:/../${fromRoot}/photo.svg`]) {
      const { width } = await ok(call('thumbnail', { workdir, relPath }, peer)) as unknown as { width: number };
      assert.equal(width, 8, relPath);
    }
    if (process.platform === 'win32') continue;
    await refused(call('thumbnail', { workdir, relPath: mixed }, peer));
    const relPath = 'public\\photo.svg';
    const literal = path.join(workdir, relPath);
    fs.writeFileSync(literal, '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="4"><rect width="16" height="4"/></svg>');
    const { width } = await ok(call('thumbnail', { workdir, relPath }, peer)) as unknown as { width: number };
    assert.equal(width, 16, relPath);
    fs.unlinkSync(literal);
    fs.symlinkSync(path.join(dir, 'photo.svg'), literal);
    await refused(call('thumbnail', { workdir, relPath }, peer));
    fs.unlinkSync(literal);
  }
});

test('a folder listing neither shows nor counts hidden folders, and leaves out links to them', async t => {
  const w = setup(t);
  const { call } = routed(t, w);
  const names = async (input: object) => (await call('listDir', { workdir: w.root, ...input }) as { name: string; symlinkTarget?: string }[]).map(entry => entry.name).sort();
  for (const [name, target] of [['friend', w.companion], ['data', w.profileDir], ['open', w.plain], ['crew', path.join(w.root, 'team')]])
    fs.symlinkSync(target!, path.join(w.root, name!), 'junction');
  fs.symlinkSync(w.companion, path.join(w.root, 'plain', 'nested'), 'junction');

  const top = await names({ relPath: '' });
  assert.deepEqual(top.filter(name => ['friend', 'data', 'open', 'crew'].includes(name)), ['crew', 'open']);
  assert.deepEqual(await names({ relPath: 'plain' }), ['note.txt']);
  fs.writeFileSync(path.join(w.root, 'team', 'plan.txt'), PRIVATE);
  for (const limit of [{}, { maxEntries: 1 }, { docMode: true }]) assert.deepEqual(await names({ relPath: 'team', ...limit }), ['plan.txt']);
  w.sql.exec("INSERT INTO bot_profiles VALUES('bot','active',NULL); INSERT INTO bot_session_links VALUES('companion','bot')");
  assert.ok((await names({ relPath: '' })).includes('friend'), 'a companion that is shown again keeps its links');
  await refused(call('listDir', { workdir: w.root, relPath: 'team', maxEntries: 1 }), /DIRECTORY_TOO_LARGE/);
});

test('protected symlinks neither consume maxEntries nor leak docMode across phone, writable guest and read-only guest', async t => {
  const w = setup(t);
  const { call, state } = routed(t, w);
  fs.rmSync(path.join(w.repo, 'src'), { recursive: true, force: true });
  const inner = path.join(w.repo, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'secret.md'), '# hidden');
  fs.writeFileSync(path.join(w.companion, 'secret.md'), '# hidden');
  w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES('inner-hidden','idle',stored(?),'bot')").run(inner);
  for (const [name, target] of [
    ['inner-link', inner],
    ['friend', w.companion],
    ['keys', w.ssh],
    ['profile-link', w.profileDir],
  ]) {
    fs.symlinkSync(target, path.join(w.repo, name), 'junction');
  }
  fs.mkdirSync(path.join(w.repo, 'box'), { recursive: true });
  fs.symlinkSync(inner, path.join(w.repo, 'box', 'hidden-docs'), 'junction');
  fs.symlinkSync(w.companion, path.join(w.root, 'plain', 'nested'), 'junction');
  fs.symlinkSync(w.ssh, path.join(w.root, 'plain', 'keys'), 'junction');
  fs.symlinkSync(w.profileDir, path.join(w.root, 'plain', 'data'), 'junction');

  const actors: Array<[string, string, boolean]> = [
    ['phone', 'phone', true],
    ['writable guest', guestPeer, true],
    ['read-only guest', guestPeer, false],
  ];
  for (const [label, peer, canWrite] of actors) {
    state.canWrite = canWrite;
    const listed = await call('listDir', { workdir: w.repo, relPath: '', maxEntries: 2 }, peer) as { name: string }[];
    assert.deepEqual(listed.map(entry => entry.name).sort(), ['box', 'note.txt'], `${label}: maxEntries counts only visible entries`);
    const docs = await call('listDir', { workdir: w.repo, relPath: '', docMode: true }, peer) as { name: string }[];
    assert.deepEqual(docs.map(entry => entry.name), ['note.txt'], `${label}: docMode ignores protected symlink descendants`);
  }
  const plain = await call('listDir', { workdir: w.root, relPath: 'plain', maxEntries: 1 }, 'phone') as { name: string }[];
  assert.deepEqual(plain.map(entry => entry.name), ['note.txt'], 'phone: plain subdir maxEntries ignores protected symlinks');
});

test('RIPGREP_CONFIG_PATH with --follow cannot traverse workspace symlinks into protected folders across phone, writable guest and read-only guest', { skip: !REAL_RG }, async t => {
  const w = setup(t);
  const { call, state } = routed(t, w, REAL_RG!);
  fs.unlinkSync(path.join(w.repo, 'outside'));
  const leak = 'marker-rg-follow-secret-99123';
  const inner = path.join(w.repo, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES('inner-hidden','idle',stored(?),'bot')").run(inner);
  for (const dir of [inner, w.companion, w.ssh, w.profileDir]) {
    fs.writeFileSync(path.join(dir, 'secret.txt'), `${leak}\n`);
  }
  fs.symlinkSync(inner, path.join(w.repo, 'public-inner'), 'junction');
  fs.symlinkSync(w.companion, path.join(w.repo, 'public-companion'), 'junction');
  fs.symlinkSync(w.ssh, path.join(w.repo, 'public-ssh'), 'junction');
  fs.symlinkSync(w.profileDir, path.join(w.repo, 'public-profile'), 'junction');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(inner, 'secret.txt'), path.join(w.repo, 'public-file.txt'));
  }

  const rgConfig = path.join(w.root, 'follow.rgconf');
  fs.writeFileSync(rgConfig, '--follow\n');
  const prevConfig = process.env.RIPGREP_CONFIG_PATH;
  process.env.RIPGREP_CONFIG_PATH = rgConfig;
  t.after(() => {
    if (prevConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = prevConfig;
  });

  const actors: Array<[string, string, boolean]> = [
    ['phone', 'phone', true],
    ['writable guest', guestPeer, true],
    ['read-only guest', guestPeer, false],
  ];
  for (const [label, peer, canWrite] of actors) {
    state.canWrite = canWrite;
    const listed = await call('listAllFiles', { workdir: w.repo, relPath: undefined }, peer) as { files: string[]; truncated: boolean; error?: string };
    assert.equal(listed.error, undefined, `${label}: listAllFiles should succeed`);
    assert.deepEqual(listed.files, ['note.txt'], `${label}: listAllFiles must ignore RIPGREP_CONFIG_PATH --follow`);
    const found = await call('searchCollect', { workdir: w.repo, relPath: undefined, query: leak }, peer) as {
      matches: { relPath: string }[]; totalMatches: number; totalFiles: number; truncated: boolean;
    };
    assert.deepEqual(found, { matches: [], truncated: false, totalMatches: 0, totalFiles: 0 }, `${label}: searchCollect must ignore RIPGREP_CONFIG_PATH --follow`);
  }
});

test('whole-folder lists and searches keep nearby metacharacter, trailing-space and case-only siblings visible while excluding protected folders', { skip: !REAL_RG }, async t => {
  const w = setup(t);
  const { call, state } = routed(t, w, REAL_RG!);
  const needle = 'marker-sibling-needle-4421';
  const hiddenBracket = path.join(w.repo, 'data [x]');
  const visibleParen = path.join(w.repo, 'data (x)');
  const visibleDigit = path.join(w.repo, 'data 1x2');
  const hiddenSpace = path.join(w.repo, 'trail ');
  const visibleNoSpace = path.join(w.repo, 'trail');
  const hiddenLower = path.join(w.repo, 'secret-case');
  const visibleUpper = path.join(w.repo, 'Secret-case');
  const dirsToCreate = [hiddenBracket, visibleParen, visibleDigit];
  if (process.platform !== 'win32') dirsToCreate.push(hiddenSpace, visibleNoSpace);
  if (process.platform === 'linux') dirsToCreate.push(hiddenLower, visibleUpper);
  for (const dir of dirsToCreate) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'item.txt'), `${needle}\n${needle}\n`);
  }
  const addHidden = w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES(?,'idle',stored(?),'bot')");
  addHidden.run('hidden-bracket', hiddenBracket);
  if (process.platform !== 'win32') addHidden.run('hidden-space', hiddenSpace);
  if (process.platform === 'linux') addHidden.run('hidden-case', hiddenLower);

  const expectedVisible = [
    'data (x)/item.txt',
    'data 1x2/item.txt',
    ...(process.platform !== 'win32' ? ['trail/item.txt'] : []),
    ...(process.platform === 'linux' ? ['Secret-case/item.txt'] : []),
  ].sort();

  const actors: Array<[string, string, boolean]> = [
    ['phone', 'phone', true],
    ['writable guest', guestPeer, true],
    ['read-only guest', guestPeer, false],
  ];
  for (const [label, peer, canWrite] of actors) {
    state.canWrite = canWrite;
    const listed = await call('listAllFiles', { workdir: w.repo, relPath: undefined, cap: expectedVisible.length + 1 }, peer) as { files: string[]; truncated: boolean };
    assert.deepEqual(listed.files.slice().sort(), [...expectedVisible, 'note.txt'].sort(), `${label}: listAllFiles preserves nearby siblings without truncating on protected dirs`);
    assert.equal(listed.truncated, false, `${label}: listAllFiles must not truncate`);
    const found = await call('searchCollect', { workdir: w.repo, relPath: undefined, query: needle, maxMatches: expectedVisible.length * 2 }, peer) as {
      matches: { relPath: string }[]; totalMatches: number; totalFiles: number; truncated: boolean;
    };
    const matchedFiles = [...new Set(found.matches.map(m => m.relPath))].sort();
    assert.deepEqual(matchedFiles, expectedVisible, `${label}: searchCollect preserves nearby siblings`);
    assert.equal(found.totalMatches, expectedVisible.length * 2, `${label}: totalMatches counts only visible siblings`);
    assert.equal(found.totalFiles, expectedVisible.length, `${label}: totalFiles counts only visible siblings`);
    assert.equal(found.truncated, true, `${label}: maxMatches reached exactly on visible matches`);
    const uncapped = await call('searchCollect', { workdir: w.repo, relPath: undefined, query: needle, maxMatches: expectedVisible.length * 2 + 1 }, peer) as {
      totalMatches: number; totalFiles: number; truncated: boolean;
    };
    assert.equal(uncapped.truncated, false, `${label}: protected matches must not trigger truncation`);
    assert.equal(uncapped.totalMatches, expectedVisible.length * 2, `${label}: uncapped totalMatches`);
  }
});

test('a linked profile path still opens its session folders and nothing else', async t => {
  const w = setup(t);
  const linked = path.join(base, path.basename(w.root) + '-linked');
  fs.symlinkSync(w.root, linked, 'junction');
  const profileDir = path.join(linked, path.relative(w.root, w.profileDir));
  const chat = path.join(profileDir, 'chat-workspaces', 'chat');
  w.sql.prepare("UPDATE sessions SET working_dir = stored(?) WHERE id = 'chat'").run(chat);
  const { call } = routed(t, { ...w, profileDir });
  assert.match(JSON.stringify(await call('readFile', { workdir: chat })), new RegExp(PRIVATE));
  for (const workdir of [profileDir, w.profileDir]) await refused(call('readFile', { workdir }));
});

test('a companion with a custom folder opens through its link, and a hidden one stays closed by either path', async t => {
  const w = setup(t);
  const add = w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES(?,'idle',stored(?),?)");
  const folders = ['shown', 'closed'].map(name => {
    const link = path.join(w.profileDir, 'bots', name, 'workspace');
    const real = path.join(w.root, 'custom-' + name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'note.txt'), PRIVATE);
    fs.symlinkSync(real, link, 'junction');
    add.run(name, link, name === 'shown' ? 'desktop' : 'bot');
    return { link, real };
  });
  const { call } = routed(t, w);
  for (const workdir of [folders[0].link, folders[0].real]) {
    assert.match(JSON.stringify(await call('readFile', { workdir })), new RegExp(PRIVATE));
    assert.match(JSON.stringify(await call('listDir', { workdir, relPath: '' })), /note\.txt/);
    await ok(call('writeFile', { workdir, content: PRIVATE }));
  }
  for (const workdir of [folders[1].link, folders[1].real]) {
    await refused(call('readFile', { workdir }));
    await refused(call('listDir', { workdir, relPath: '' }));
    await refused(call('writeFile', { workdir, content: 'late' }));
  }
});

test('every known Cindy profile dir is blocked across phone, writable guest and read-only guest for reads, writes, lists, searches and watches', { skip: !REAL_RG }, async t => {
  const w = setup(t);
  const watchers = fakeWatch(t);
  const { call, state, files, pushes } = routed(t, w, REAL_RG!);
  t.after(() => subscriptions.clearAll());
  const otherRegion = resolveHostRegion() === 'cn' ? 'global' : 'cn';
  const siblingNames = ['Cindy', 'CindyGlobal', 'CindyDev', 'xdt-maker', path.join('CindyHost', otherRegion)];
  const siblingSecret = 'marker-sibling-profile-secret-7731';
  for (const name of siblingNames) {
    const dir = path.join(w.root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cindy-A.db'), siblingSecret);
  }
  fs.symlinkSync(path.join(w.root, 'CindyGlobal'), path.join(w.root, 'plain', 'to-desktop-profile'), 'junction');
  w.sql.prepare("UPDATE sessions SET working_dir = stored(?) WHERE id = 'task'").run(w.root);

  const actors: Array<[string, string, boolean]> = [
    ['phone', 'phone', true],
    ['writable guest', guestPeer, true],
    ['read-only guest', guestPeer, false],
  ];
  for (const [label, peer, canWrite] of actors) {
    state.canWrite = canWrite;
    for (const name of siblingNames) {
      const rel = name.split(path.sep).join('/');
      const fileRel = `${rel}/cindy-A.db`;
      await refused(call('readFile', { workdir: w.root, relPath: fileRel }, peer));
      await refused(call('exportFileStart', { workdir: w.root, relPath: fileRel }, peer), peer === guestPeer ? /REMOTE_UNSUPPORTED/ : /PERMISSION_DENIED/);
      await refused(call('writeFile', { workdir: w.root, relPath: fileRel, content: 'overwrite' }, peer));
      await refused(call('createFile', { workdir: w.root, relPath: `${rel}/injected.txt` }, peer));
      await refused(call('renameEntry', { workdir: w.root, fromRel: fileRel, toRel: 'plain/stolen.db' }, peer));
      await refused(call('renameEntry', { workdir: w.root, fromRel: rel, toRel: 'plain/moved-profile' }, peer));
      await refused(call('deleteEntry', { workdir: w.root, relPath: fileRel }, peer));
      await refused(call('deleteEntry', { workdir: w.root, relPath: rel }, peer));
    }
    const topNames = (await call('listDir', { workdir: w.root, relPath: '', includeIgnored: true }, peer) as { name: string }[]).map(e => e.name);
    for (const top of ['Cindy', 'CindyGlobal', 'CindyDev', 'xdt-maker']) {
      assert.equal(topNames.includes(top), false, `${label}: listDir must hide ${top}`);
    }
    const hostChildren = (await call('listDir', { workdir: w.root, relPath: 'CindyHost', includeIgnored: true }, peer) as { name: string }[]).map(e => e.name);
    assert.deepEqual(hostChildren, [], `${label}: listDir CindyHost must hide both regions`);
    const plainLimited = await call('listDir', { workdir: w.root, relPath: 'plain', maxEntries: 1 }, peer) as { name: string }[];
    assert.deepEqual(plainLimited.map(e => e.name), ['note.txt'], `${label}: symlink to sibling profile must not consume maxEntries`);

    const listed = await call('listAllFiles', { workdir: w.root, relPath: undefined }, peer) as { files: string[] };
    assert.doesNotMatch(JSON.stringify(listed.files), /CindyGlobal|CindyDev|xdt-maker|Cindy\/|CindyHost/, `${label}: listAllFiles must hide sibling profiles`);
    const found = await call('searchCollect', { workdir: w.root, relPath: undefined, query: siblingSecret }, peer) as {
      matches: { relPath: string }[]; totalMatches: number; totalFiles: number; truncated: boolean;
    };
    assert.deepEqual(found, { matches: [], truncated: false, totalMatches: 0, totalFiles: 0 }, `${label}: searchCollect must hide sibling profiles`);
  }

  for (const name of siblingNames) {
    assert.equal(fs.readFileSync(path.join(w.root, name, 'cindy-A.db'), 'utf8'), siblingSecret);
  }
  subscriptions.subscribe('phone', [fsWatchTopic(path.join(w.root, 'CindyGlobal'))]);
  await until(() => files.watching() === 0);
  assert.equal(watchers.length, 0, 'watch must refuse sibling profile directly');
  subscriptions.subscribe('phone', [fsWatchTopic(w.root)]);
  await until(() => watchers.length === 1);
  for (const name of siblingNames) watchers[0].change(`${name.split(path.sep).join('/')}/cindy-A.db`);
  watchers[0].change('plain/note.txt');
  await until(() => pushes.length === 1);
  assert.equal((pushes[0].payload as { relPath: string }).relPath, 'plain/note.txt');

  const unattendedProfile = path.join(home, '.cindy-host-unattended', 'global', 'profile');
  const osDefaultAppData = process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support')
    : process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming')
      : path.join(home, '.config');
  const osDefaultDesktop = path.join(osDefaultAppData, 'CindyGlobal');
  for (const dir of [unattendedProfile, osDefaultDesktop]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cindy-A.db'), siblingSecret);
  }
  const prevAppDataEnv = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = path.dirname(unattendedProfile);
  t.after(() => {
    if (prevAppDataEnv === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevAppDataEnv;
  });
  await refused(call('readFile', { workdir: home, relPath: '.cindy-host-unattended/global/profile/cindy-A.db' }));
  await refused(call('deleteEntry', { workdir: home, relPath: '.cindy-host-unattended' }));
  await refused(call('readFile', { workdir: osDefaultAppData, relPath: 'CindyGlobal/cindy-A.db' }));
  await refused(call('deleteEntry', { workdir: osDefaultAppData, relPath: 'CindyGlobal' }));

  const origRealpath = fs.promises.realpath;
  fs.promises.realpath = (async (...args: Parameters<typeof origRealpath>) => {
    if (String(args[0]) === path.join(w.root, 'CindyGlobal')) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return origRealpath(...args);
  }) as never;
  syncBuiltinESMExports();
  try {
    await refused(call('readFile', { workdir: w.root, relPath: 'plain/note.txt' }), /EACCES|permission denied/i);
  } finally {
    fs.promises.realpath = origRealpath;
    syncBuiltinESMExports();
  }
});

test('inside a profile only the workspace layouts for the active owner are reachable, never owners or codex-home', async t => {
  const w = setup(t);
  const { call } = routed(t, w);
  const myKey = dataOwnerStorageKey('A');
  const otherKey = dataOwnerStorageKey('other-account');
  const add = w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES(?,'idle',stored(?),'desktop')");

  const forbidden = [
    ['sess-owners', path.join(w.profileDir, 'owners')],
    ['sess-owner-root', path.join(w.profileDir, 'owners', myKey)],
    ['sess-codex', path.join(w.profileDir, 'codex-home')],
    ['sess-owner-codex', path.join(w.profileDir, 'owners', myKey, 'codex-home')],
    ['sess-other-owner', path.join(w.profileDir, 'owners', otherKey, 'dialogues', '2026-12-27', 'other-task')],
    ['sess-shallow-dialogue', path.join(w.profileDir, 'dialogues', '2026-12-27')],
    ['sess-bot-root', path.join(w.profileDir, 'bots', 'helper')],
    ['sess-bot-secrets', path.join(w.profileDir, 'bots', 'helper', 'secrets')],
    ['sess-im-root', path.join(w.profileDir, 'im-working-dir')],
    ['sess-chat-root', path.join(w.profileDir, 'chat-workspaces')],
    ['sess-arbitrary', path.join(w.profileDir, 'workspaces', 'arbitrary')],
    ['sess-copy-records', path.join(w.profileDir, 'owners', myKey, 'task-copies', 'records')],
    ['sess-copy-other-owner', path.join(w.profileDir, 'owners', otherKey, 'task-copies', 'project-one')],
    ['sess-group-root', path.join(w.profileDir, 'owners', myKey, 'bot-groups', 'group-1')],
  ] as const;
  for (const [id, dir] of forbidden) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'secret.txt'), PRIVATE);
    add.run(id, dir);
    await refused(call('readFile', { workdir: dir, relPath: 'secret.txt' }));
    await refused(call('exportFileStart', { workdir: dir, relPath: 'secret.txt' }));
    await refused(call('writeFile', { workdir: dir, relPath: 'secret.txt', content: 'tampered' }));
    await refused(call('createFile', { workdir: dir, relPath: 'new.txt' }));
    await refused(call('renameEntry', { workdir: dir, fromRel: 'secret.txt', toRel: 'moved.txt' }));
    await refused(call('deleteEntry', { workdir: dir, relPath: 'secret.txt' }));
    await refused(call('listDir', { workdir: dir, relPath: '' }));
    assert.equal(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8'), PRIVATE);
  }

  const allowed = [
    ['ok-dialogue', path.join(w.profileDir, 'dialogues', '2026-12-27', 'task-1')],
    ['ok-bot', path.join(w.profileDir, 'bots', 'helper', 'workspace')],
    ['ok-im', path.join(w.profileDir, 'im-working-dir', 'wechat-1')],
    ['ok-chat', path.join(w.profileDir, 'chat-workspaces', 'room-1')],
    ['ok-owner-dialogue', path.join(w.profileDir, 'owners', myKey, 'dialogues', '2026-12-27', 'task-2')],
    ['ok-owner-bot', path.join(w.profileDir, 'owners', myKey, 'bots', 'helper', 'workspace')],
    ['ok-owner-im', path.join(w.profileDir, 'owners', myKey, 'im-working-dir', 'slack-1')],
    ['ok-owner-chat', path.join(w.profileDir, 'owners', myKey, 'chat-workspaces', 'room-2')],
    ['ok-owner-received', path.join(w.profileDir, 'owners', myKey, 'task-copies', 'project-one')],
    ['ok-owner-group', path.join(w.profileDir, 'owners', myKey, 'bot-groups', 'group-2', 'files')],
  ] as const;
  for (const [id, dir] of allowed) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'note.txt'), PRIVATE);
    add.run(id, dir);
    assert.match(JSON.stringify(await call('readFile', { workdir: dir, relPath: 'note.txt' })), new RegExp(PRIVATE));
    await ok(call('writeFile', { workdir: dir, relPath: 'note.txt', content: 'updated' }));
    await ok(call('createFile', { workdir: dir, relPath: 'created.txt' }));
    await ok(call('renameEntry', { workdir: dir, fromRel: 'created.txt', toRel: 'renamed.txt' }));
    await ok(call('deleteEntry', { workdir: dir, relPath: 'renamed.txt' }));
    assert.equal(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8'), 'updated');
    await refused(call('deleteEntry', { workdir: path.dirname(dir), relPath: path.basename(dir) }));
  }
  if (process.platform === 'darwin') {
    const upperDir = path.join(w.profileDir, 'OWNERS', myKey.toUpperCase(), 'DIALOGUES', '2026-12-27', 'task-2');
    assert.match(JSON.stringify(await call('readFile', { workdir: upperDir, relPath: 'note.txt' })), /updated/);
    await ok(call('createFile', { workdir: upperDir, relPath: 'darwin-case.txt' }));
    const upperOther = path.join(w.profileDir, 'OWNERS', otherKey.toUpperCase(), 'DIALOGUES', '2026-12-27', 'other-task');
    await refused(call('readFile', { workdir: upperOther, relPath: 'secret.txt' }));
  }
});

test('the folder that is checked is the folder that is listed, searched and watched', async t => {
  const w = setup(t);
  const watchers = fakeWatch(t);
  const { call, files } = routed(t, w);
  t.after(() => subscriptions.clearAll());
  for (const op of ['listAllFiles', 'searchCollect'])
    await refused(call(op, { workdir: w.profileDir, relPath: 'chat-workspaces/chat', query: PRIVATE }));
  const linked = path.join(home, 'linked');
  const own = path.join(w.repo, '.ssh');
  for (const dir of [linked, own]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(own, 'own.txt'), '');
  fs.symlinkSync(linked, path.join(w.repo, 'pkg'), 'junction');
  const workdir = [w.repo, 'pkg', '..', '.ssh'].join(path.sep);
  const listed = JSON.stringify(await call('listDir', { workdir, relPath: '' }));
  assert.match(listed, /own\.txt/);
  assert.doesNotMatch(listed, /note\.txt/);
  subscriptions.subscribe('phone', [fsWatchTopic(workdir)]);
  await until(() => watchers.length === 1 || files.watching() === 0);
  assert.deepEqual(watchers.map(watcher => watcher.dir), [own]);
});

test('a home folder that is itself a blocked system folder keeps its workspaces', { skip: process.platform === 'win32' }, async t => {
  const { call } = routed(t, setup(t));
  const hosts = { workdir: '/etc', relPath: 'hosts' };
  await refused(call('stat', hosts));
  process.env.HOME = '/etc';
  try { assert.equal((await call('stat', hosts) as { type: string }).type, 'file'); }
  finally { process.env.HOME = home; }
});

test('file lists and searches leave out sensitive, profile and hidden files below a wider folder', { skip: process.platform === 'win32' }, async t => {
  const w = setup(t);
  const rg = path.join(w.root, 'rg');
  const accented = path.join(w.root, 'École');
  fs.mkdirSync(accented);
  w.sql.prepare("INSERT INTO sessions(id,status,working_dir,source) VALUES('accented','idle',stored(?),'bot')").run(accented);
  const names = ['home/.ssh/note.txt', ...[accented, w.companion, w.profileDir, w.plain].map(dir => path.join(path.relative(base, dir), 'note.txt'))];
  fs.writeFileSync(rg, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o755 });
  const search = (honours: boolean) => fs.writeFileSync(`${rg}.cjs`, `
const args = process.argv.slice(2);
const ascii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());
const left = ${honours} ? args.filter(arg => arg.startsWith('!/')).map(arg => ascii(arg.slice(2))) : [];
require('node:fs').writeFileSync(${JSON.stringify(rg)} + '.left', args.filter(arg => arg.startsWith('!/')).join());
const names = ${JSON.stringify(names)}.filter(name => !left.some(dir => (ascii(name) + '/').startsWith(dir + '/')));
process.stdout.write(args[0] === '--files' ? names.map(name => './' + name + '\\0').join('') : names.map(name =>
  JSON.stringify({ type: 'match', data: { path: { text: ${JSON.stringify(base)} + '/' + name }, lines: { text: 'hit' }, line_number: 1, submatches: [] } }) + '\\n').join(''));
`);
  const { call } = routed(t, w, rg);
  for (const honours of [false, true]) {
    search(honours);
    for (const [op, input] of [['listAllFiles', {}], ['searchCollect', { query: 'hit' }]] as const) {
      const reply = await call(op, { workdir: base, relPath: undefined, ...input }) as { totalMatches?: number };
      assert.match(JSON.stringify(reply), /plain/);
      assert.match(fs.readFileSync(rg + '.left', 'utf8'), /companion/, 'hidden folders are never walked');
      assert.doesNotMatch(JSON.stringify(reply), /\.ssh|companion|CindyHost|cole/);
      if (honours && op === 'searchCollect') assert.equal(reply.totalMatches, 1);
    }
    const capped = await call('listAllFiles', { workdir: base, relPath: undefined, cap: 1 }) as { files: string[]; truncated: boolean };
    assert.deepEqual([capped.files.length, capped.truncated], [1, false]);
  }
});

test('a shared-task guest reaches only the shared workspace, and only with the permission it still has', async t => {
  const w = setup(t);
  const { call, state } = routed(t, w);
  assert.match(JSON.stringify(await call('readFile', {}, guestPeer)), new RegExp(PRIVATE));
  await ok(call('writeFile', { content: PRIVATE }, guestPeer));
  for (const workdir of [w.root, w.plain, w.chat, path.join(w.repo, 'src')])
    await refused(call('readFile', { workdir }, guestPeer));
  await refused(call('writeFile', { workdir: w.plain, content: 'late' }, guestPeer));
  await refused(call('readFile', { relPath: '../plain/note.txt' }, guestPeer), /escape|outside|READ_FAILED/i);
  const inner = path.join(w.repo, 'inner');
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, 'note.txt'), PRIVATE);
  const own = (dir: string, source: string) => w.sql.prepare("UPDATE sessions SET working_dir = stored(?), source = ? WHERE id = 'companion'").run(dir, source);
  own(inner, 'bot');
  await refused(call('readFile', { relPath: 'inner/note.txt' }, guestPeer));
  own(w.companion, 'bot');
  w.sql.exec("UPDATE sessions SET source = 'bot' WHERE id = 'task'");
  assert.match(JSON.stringify(await call('readFile', {}, guestPeer)), new RegExp(PRIVATE));
  w.sql.exec("UPDATE sessions SET source = 'desktop' WHERE id = 'task'");
  const moved = () => { w.sql.prepare("UPDATE sessions SET working_dir = stored(?) WHERE id = 'task'").run(w.plain); };
  await refused(call('readFile', {}, guestPeer, moved));
  w.sql.prepare("UPDATE sessions SET working_dir = stored(?) WHERE id = 'task'").run(w.repo);
  state.canWrite = false;
  await refused(call('writeFile', { content: 'late' }, guestPeer));
  await refused(call('deleteEntry', {}, guestPeer));
  await refused(call('readFile', {}, guestPeer, () => { state.share = false; }));
  assert.equal(fs.readFileSync(w.note, 'utf8'), PRIVATE);
});

test('a folder watch follows its subscription and sign-in, survives a hold and never starts on a refused folder', async t => {
  const w = setup(t);
  const watchers = fakeWatch(t);
  const { files, state, pushes } = routed(t, w);
  t.after(() => subscriptions.clearAll());
  const topic = fsWatchTopic(w.repo);
  subscriptions.subscribe('phone', [topic]);
  subscriptions.subscribe('tablet', [topic]);
  await until(() => watchers.length === 1);
  state.held = 'handing over';
  watchers[0].change('note.txt');
  await until(() => pushes.length === 1);
  assert.deepEqual(pushes[0].payload, { workdir: w.repo, type: 'change', relPath: 'note.txt' });
  assert.equal((pushes[0].owner as { dataOwnerId: string }).dataOwnerId, 'A');
  subscriptions.unsubscribe('phone', [topic]);
  assert.equal(watchers[0].closed, false);
  subscriptions.unsubscribe('tablet', [topic]);
  assert.equal(watchers[0].closed, true);
  subscriptions.subscribe('phone', [w.companion, w.profileDir, w.ssh, '/srv/ssh'].map(fsWatchTopic));
  await until(() => files.watching() === 0);
  assert.equal(watchers.length, 1);
  subscriptions.subscribe('phone', [topic]);
  subscriptions.unsubscribe('phone', [topic]);
  await until(() => files.watching() === 0);
  subscriptions.subscribe('phone', [topic]);
  await until(() => watchers.at(-1)?.closed === false);
  commitVolatileAppSession('cloud', 'B', true);
  setCurrentDbClient(w.db, 'B');
  const old = watchers.at(-1)!;
  subscriptions.subscribe('phone', [topic]);
  assert.equal(old.closed, true);
  await until(() => watchers.at(-1) !== old);
  watchers.at(-1)!.change('note.txt');
  await until(() => pushes.length === 2);
  assert.equal((pushes[1].owner as { dataOwnerId: string }).dataOwnerId, 'B');
  commitVolatileAppSession('cloud', 'A', true);
  watchers.at(-1)!.change('note.txt');
  await until(() => watchers.at(-1)!.closed);
  assert.equal(pushes.length, 2);
  setCurrentDbClient(w.db, 'A');
  subscriptions.subscribe('phone', [fsWatchTopic(w.root)]);
  await until(() => watchers.at(-1)?.closed === false);
  for (const name of ['team/companion/note.txt', 'CindyHost/note.txt', 'plain/note.txt'])
    watchers.at(-1)!.change(name.replace('CindyHost', path.relative(w.root, w.profileDir)));
  await until(() => pushes.length === 3);
  assert.equal((pushes[2].payload as { relPath: string }).relPath, 'plain/note.txt');

  w.sql.exec("INSERT INTO bot_profiles VALUES('bot','active',NULL); INSERT INTO bot_session_links VALUES('companion','bot')");
  const wide = watchers.at(-1)!;
  subscriptions.subscribe('tablet', [fsWatchTopic(w.companion)]);
  await until(() => watchers.at(-1)!.dir === w.companion && files.watching() === 2);
  wide.change('team/companion/note.txt');
  await until(() => pushes.length === 4);
  watchers.at(-1)!.change('note.txt');
  await until(() => pushes.length === 5);
  w.sql.exec('UPDATE bot_profiles SET hidden_at = 1');
  wide.change('team/companion/note.txt');
  wide.change('plain/seen.txt');
  watchers.at(-1)!.change('note.txt');
  await until(() => watchers.at(-1)!.closed && pushes.length === 6);
  assert.equal((pushes[5].payload as { relPath: string }).relPath, 'plain/seen.txt');
  let asked = false;
  setCurrentDbClient({ get drizzle() { asked = true; throw new Error('closed'); } } as never, 'A');
  wide.change('plain/lost.txt');
  await until(() => asked);
  setCurrentDbClient(w.db, 'A');
  wide.change('plain/note.txt');
  await until(() => pushes.length === 7);
  assert.equal((pushes[6].payload as { relPath: string }).relPath, 'plain/note.txt');
  assert.equal(wide.closed, false);
  setCurrentDbClient({ get drizzle() { commitVolatileAppSession('cloud', 'B', true); return w.db.drizzle; } } as never, 'A');
  wide.change('plain/note.txt');
  await until(() => wide.closed);
  assert.equal(pushes.length, 7);
  files.dispose();
  assert.ok(watchers.every(watcher => watcher.closed));
});

test('a real phone link reads, is refused while held, receives changes and releases its watch when it closes', async t => {
  const w = setup(t);
  const watchers = fakeWatch(t);
  let held: string | null = null;
  const hold = () => held;
  commitVolatileAppSession('cloud', 'A', true);
  const { state: remote, ...transfer } = await cloud(t);
  wireDeviceFileSource({ hostWriteRefusal: hold, agentGraph: { getRipgrepBinaryPath: () => 'rg' }, ...transfer } as never);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  const unused = async () => { throw new Error('Not part of this test'); };
  const host = createHostDeviceLink({
    profileDir: w.profileDir, worktree: createHostWorktreeLifecycle(w.profileDir), businessWriteHold: hold, profileHold: hold, profileHoldGeneration: () => 0,
    version: 'test', sessionInTurn: () => false, getWsUrl: () => relay.url, getToken: async () => 'synthetic-host',
    canRegister: () => true, invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    createRuntimeSession: unused, closeRuntimeSession: unused, disableShareAvailability: unused,
    deviceDirectory: async () => ['host', 'phone'],
  } as never);
  const phone = new DeviceLinkClient({ getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
    getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) } as never);
  t.after(async () => { phone.stop(); await host.stop(); await relay.close(); });
  await host.setEnabled(true);
  phone.start();
  await until(() => host.state().status === 'online' && phone.getStatus() === 'online');
  const open = () => phone.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  await open();
  const invoke = (op: string, input: object = {}) =>
    phone.invoke('host', { channel, args: [{ op, workdir: w.repo, relPath: 'note.txt', ...input }] }, 10_000);
  assert.match(JSON.stringify(await invoke('readFile')), new RegExp(PRIVATE));
  assert.match(JSON.stringify(await host.dispatchDaemonBusinessInvoke('phone', channel,
    [{ op: 'readFile', workdir: w.repo, relPath: 'note.txt' }])), new RegExp(PRIVATE));
  await refused(invoke('readFile', { workdir: w.companion }));
  held = 'handing over';
  await refused(invoke('writeFile', { content: 'late' }), /handing over/);
  held = null;
  assert.equal(fs.readFileSync(w.note, 'utf8'), PRIVATE);
  const unwrapped = async (op: string, input?: object) => (await invoke(op, input) as { result: unknown }).result;
  const exported = await ok(unwrapped('exportFileStart')) as never as { transferId: string };
  assert.equal((await settled(() => unwrapped('exportFileStatus', exported))).key, 'marker-d3-key-0');
  assert.equal(remote.puts[0].body.toString(), PRIVATE);
  const resume = pause(remote);
  await ok(unwrapped('exportFileStart'));
  await until(() => remote.puts.length === 2);
  const events: unknown[] = [];
  phone.onFrame(env => {
    const push = env.payload as { channel?: string; payload?: unknown };
    if (push?.channel === FILE_BROWSER_EVENT_CHANNEL) events.push(push.payload);
  });
  const subscription = (name: string) => phone.invoke('host', { channel: name, args: [{ topics: [fsWatchTopic(w.repo)] }] }, 10_000);
  await ok(subscription(DL_SUBSCRIBE_CHANNEL));
  await until(() => watchers.length === 1);
  watchers[0].change('note.txt');
  await until(() => events.length === 1);
  assert.match(JSON.stringify(events[0]), /note\.txt/);
  await ok(subscription(DL_UNSUBSCRIBE_CHANNEL));
  await until(() => watchers[0].closed);
  await ok(subscription(DL_SUBSCRIBE_CHANNEL));
  await until(() => watchers.length === 2);
  phone.closeLink('host', 'user');
  await until(() => watchers[1].closed);
  resume();
  await until(() => remote.removed.length === 1);
});

function pauseOneDrizzleMethod(
  baseDrizzle: World['db']['drizzle'],
  method: 'select' | 'selectDistinct',
  shouldPause: () => boolean,
  onEntered: () => void,
  release: Promise<void>,
  onSettled?: () => void,
) {
  const wrapQuery = <T extends object>(query: T): T => new Proxy(query, {
    get(target, prop) {
      if (prop === 'then') {
        return (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
          onEntered();
          return release
            .then(() => Promise.resolve(target as PromiseLike<unknown>))
            .finally(() => onSettled?.())
            .then(onFulfilled, onRejected);
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result = value.apply(target, args);
        return result && typeof result === 'object' ? wrapQuery(result) : result;
      };
    },
  });
  return new Proxy(baseDrizzle, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== method || typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const query = value.apply(target, args);
        return shouldPause() && query && typeof query === 'object' ? wrapQuery(query) : query;
      };
    },
  });
}

test('dispose during watch startup skips post-dispose visibility scan and opens no directory handle', async t => {
  const w = setup(t);
  const watchers = fakeWatch(t);
  const { files } = routed(t, w);
  t.after(() => subscriptions.clearAll());
  let lookupEntered = false;
  let lookupSettled = false;
  const releaseLookup = Promise.withResolvers<void>();
  let pauseLookup = true;
  let drizzleReadsAfterDispose = 0;
  let disposed = false;
  const gatedDrizzle = pauseOneDrizzleMethod(
    w.db.drizzle,
    'selectDistinct',
    () => {
      if (!pauseLookup) return false;
      pauseLookup = false;
      return true;
    },
    () => { lookupEntered = true; },
    releaseLookup.promise,
    () => { lookupSettled = true; },
  );
  setCurrentDbClient({
    get drizzle() {
      if (disposed) drizzleReadsAfterDispose += 1;
      return gatedDrizzle;
    },
  } as never, 'A');
  try {
    subscriptions.subscribe('phone', [fsWatchTopic(w.repo)]);
    await until(() => lookupEntered);
    disposed = true;
    files.dispose();
    releaseLookup.resolve();
    await until(() => lookupSettled);
    for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(drizzleReadsAfterDispose, 0);
    assert.equal(watchers.length, 0);
    assert.equal(files.watching(), 0);
  } finally {
    releaseLookup.resolve();
    setCurrentDbClient(w.db, 'A');
  }
});

test('dispose while a watch batch awaits visibility skips queued follow-up scans and emits nothing', async t => {
  const w = setup(t);
  const watchers = fakeWatch(t);
  const { files, pushes } = routed(t, w);
  t.after(() => subscriptions.clearAll());
  subscriptions.subscribe('phone', [fsWatchTopic(w.repo)]);
  await until(() => watchers.length === 1);
  let drizzleReads = 0;
  let pauseNextQuery = false;
  let firstScanEntered = false;
  const releaseFirstScan = Promise.withResolvers<void>();
  const gatedDrizzle = pauseOneDrizzleMethod(
    w.db.drizzle,
    'select',
    () => {
      if (!pauseNextQuery) return false;
      pauseNextQuery = false;
      return true;
    },
    () => { firstScanEntered = true; },
    releaseFirstScan.promise,
  );
  setCurrentDbClient({
    get drizzle() {
      drizzleReads += 1;
      return gatedDrizzle;
    },
  } as never, 'A');
  watchers[0].change('note.txt');
  await until(() => pushes.length === 1);
  const readsPerBatch = drizzleReads;
  assert.ok(readsPerBatch > 0);
  drizzleReads = 0;
  pushes.length = 0;
  pauseNextQuery = true;

  try {
    watchers[0].change('note.txt');
    await until(() => firstScanEntered);
    watchers[0].change('second.txt');
    // real-wait: 等待 WorkdirWatchManager 50ms 合并定时器把第二批变更推入 send 队列
    await new Promise(resolve => setTimeout(resolve, 120));
    files.dispose();
    releaseFirstScan.resolve();
    await until(() => drizzleReads >= readsPerBatch);
    for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(watchers[0].closed, true);
    assert.equal(drizzleReads, readsPerBatch);
    assert.equal(pushes.length, 0);
  } finally {
    releaseFirstScan.resolve();
    setCurrentDbClient(w.db, 'A');
  }
});
