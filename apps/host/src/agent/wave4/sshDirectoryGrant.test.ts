import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readSshConfigDetailed, type ExecOpts } from '@cindy/maker-remote-ssh';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { createHostSshPool } from '../../ssh/pool.js';
import { admitHostProfile } from '../handover-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createSshDirectoryGrant } from './sshDirectoryGrant.js';

const remote = { skip: process.platform === 'win32' && 'requires a POSIX remote filesystem fixture' };
const select = 'test:directory-picker';
const stat = 'maker:remote-ssh:stat-remote-path';
const list = 'maker:remote-ssh:list-remote-dir';
const mkdir = 'maker:remote-ssh:mkdir-p-remote';
const entries: HostIpcEntry[] = [select, stat, list, mkdir].map((channel): HostIpcEntry => ({
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
}));
const remoteHostId = 'saved';

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'directory-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const repo = path.join(root, "user's project");
  const ssh = path.join(root, 'isolated');
  for (const dir of [profile, importSource, repo, ssh]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const outside = path.join(root, 'outside');
  await fs.promises.mkdir(outside);
  fs.mkdirSync(path.join(repo, 'folder'));
  fs.writeFileSync(path.join(repo, 'file'), 'test');
  const state = {
    held: false, generation: 0, active: true, ready: true, hostKey: 1, connection: 0, scans: 0, writes: 0,
    modes: [] as string[], bytes: [] as number[], draft: false, revoked: false, truncated: false,
    before: undefined as (() => void | Promise<void>) | undefined, after: undefined as (() => void) | undefined,
    onReply: undefined as (() => void) | undefined, lose: false,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'draft.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, project_dir TEXT, remote_host_id TEXT," +
    "workspace_kind TEXT, hidden_at INTEGER, status TEXT, created_at INTEGER, updated_at INTEGER)");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, 'project', NULL, 'active', 1, 1)")
    .run(randomUUID(), repo, null, remoteHostId);
  const configFiles = { user: path.join(ssh, 'config'), managed: path.join(ssh, 'cindy.conf') };
  fs.writeFileSync(configFiles.user, 'Host saved\n  HostName example.invalid\n  User fixture\n');
  const unexpected = () => assert.fail('Unexpected connection');
  const pool = createHostSshPool({
    configFiles, owner: getActiveDataOwnerPushStamp, profileDir: profile, db: getCurrentDbClientSnapshot,
    isOwnerBoundaryPending: () => false, profileHold: () => null, holdGeneration: () => state.generation,
    logger: { info: unexpected, warn: unexpected, debug: unexpected, error: unexpected }, requestWindow: unexpected,
  });
  cleanup.push(() => pool.close());
  const catalog = await readSshConfigDetailed(configFiles.user, { managedConfigPath: configFiles.managed });
  pool.directory.hydrate(catalog.hosts, lease.assertCurrent);
  const host = pool.get(remoteHostId)!;
  t.mock.method(host, 'getStatus', () => state.ready ? 'ready' : 'disconnected');
  t.mock.method(host, 'captureReadyHostKey', async () => {
    const epoch = state.connection;
    return { fingerprint: String(state.hostKey), assertCurrent: () => assert.equal(state.connection, epoch) };
  });
  t.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    await state.before?.();
    opts.beforeDispatch?.();
    const mode = opts.label!.slice('ssh-directory-'.length);
    state.modes.push(mode);
    const audit = 'sys.addaudithook(lambda e,a: print(e,file=sys.stderr) if e in ("os.scandir","os.mkdir") else None)';
    const result = spawnSync('/bin/sh', ['-c', command.replace('flags = os.O_RDONLY', audit + '\nflags = os.O_RDONLY')], {
      cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, LANG: 'en_US.UTF-8' },
    });
    state.scans += result.stderr.match(/^os\.scandir$/gm)?.length ?? 0;
    state.writes += result.stderr.match(/^os\.mkdir$/gm)?.length ?? 0;
    state.bytes.push(Buffer.byteLength(result.stdout));
    state.after?.();
    if (state.lose && mode === 'create') throw new Error('Lost receipt');
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status, signal: result.signal, truncated: state.truncated };
  });
  const ports = { pool: () => pool, holdGeneration: () => state.generation, admission: () => lease };
  const grant = createSshDirectoryGrant({
    ...ports, pool: () => ports.pool(), admission: () => ports.admission(),
    async selectRoot(registration, id) {
      const choice = { purpose: 'ssh-directory' as const, registration, id, root: repo, dev: '0', ino: '1',
        assertCurrent() { assert.ok(!state.revoked); } };
      if (state.draft) Object.assign(choice, { purpose: 'ssh-draft' });
      return choice;
    },
  });
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: Object.fromEntries(entries.map(({ channel }) => [channel, async (args: readonly unknown[], ctx: HostIpcHandlerContext) => {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      assert.equal(grant.bind('git-context:get-for-ssh-draft', ctx, scope), null);
      if (channel === select) return grant.select(ctx, scope, remoteHostId);
      const action = grant.bind(channel, ctx, scope)!;
      const result = await action(args[0]);
      await assert.rejects(action(args[0]));
      state.onReply?.();
      return result;
    }])),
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
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entries[0]!), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: unexpected,
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: {code: string} } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      call: (key: string, value = repo, extra = {}) => post(key, { documentTicket: opened.result, args: [{ id: remoteHostId, path: value, ...extra }] },
        { 'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === key)!) }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  return { state, repo, outside, client, pool, ports, window, controllers, config: configFiles.user, lease,
    hold() { state.generation++; state.held = true; } };
}

async function selected(t: TestContext) {
  const f = await fixture(t);
  const a = await f.window();
  assert.deepEqual((await a.call(select)).result, { resolvedPath: f.repo });
  return { ...f, a, dest: path.join(f.repo, 'new') };
}

test('remote physical root supports file, missing, directory, listing and nested creation', remote, async t => {
  const { a, repo, state, dest } = await selected(t);
  for (const [file, kind] of [['', 'dir'], ['file', 'file'], ['new', 'missing']] as const) {
    const resolvedPath = path.join(repo, file);
    assert.deepEqual((await a.call(stat, resolvedPath)).result, { resolvedPath, kind });
  }
  assert.deepEqual((await a.call(list)).result, { resolvedPath: repo, entries: [{ name: 'folder', kind: 'dir' }] });
  assert.equal(state.scans, 1);
  const nested = path.join(dest, 'nested');
  assert.deepEqual((await a.call(mkdir, nested)).result, { resolvedPath: nested });
  assert.ok(fs.statSync(nested).isDirectory());
  assert.equal(state.writes, 2);
  t.diagnostic('stdout bytes ' + state.modes.map((m, i) => m + '=' + state.bytes[i]).join(' '));
  const slow = (globalThis as typeof globalThis & { [key: symbol]: { first: number[] } })[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow?.first.some(ms => ms > 0));
    t.diagnostic('slow fs peak ms=' + Math.max(...slow.first));
  }
});

test('saved SSH draft and wrong selection purpose never authorize first browse', remote, async t => {
  const f = await fixture(t);
  const a = await f.window();
  for (const channel of [stat, list, mkdir]) assert.notEqual((await a.call(channel)).status, 200);
  f.state.draft = true;
  assert.notEqual((await a.call(select)).status, 200);
  assert.notEqual((await a.call(list)).status, 200);
  assert.deepEqual(f.state.modes, []);
});

test('other window cannot borrow the root or supply its own physical credentials', remote, async t => {
  const f = await selected(t);
  const b = await f.window();
  for (const key of [stat, list, mkdir]) assert.notEqual((await b.call(key, f.dest)).status, 200);
  assert.deepEqual(f.state.modes, ['select']);
  const { dev, ino } = fs.statSync(f.repo, { bigint: true });
  assert.notEqual((await f.a.call(list, f.repo, { dev: String(dev), ino: String(ino) })).status, 200);
  for (const value of [f.outside, f.repo + '-other', f.repo + '/../outside', f.repo + '/./folder'])
    assert.notEqual((await f.a.call(list, value)).status, 200);
  assert.deepEqual(f.state.modes, ['select']);
  assert.equal((await b.call(select)).status, 200);
  await b.retire();
  assert.equal((await f.a.call(list)).status, 200);
});

for (const change of ['inode', 'link']) {
  test('reject before enumeration and creation on ' + change, remote, async t => {
    const f = await selected(t);
    const dir = change === 'link' ? f.dest : f.repo;
    if (change === 'link') fs.symlinkSync(f.outside, dir);
    else {
      fs.renameSync(dir, dir + '-old');
      fs.mkdirSync(dir);
    }
    const child = path.join(dir, 'child');
    for (const key of [list, stat, mkdir]) assert.notEqual((await f.a.call(key, key === mkdir ? child : dir)).status, 200);
    assert.deepEqual(f.state.modes, ['select', 'list', 'stat', 'create']);
    assert.equal(f.state.scans, 0);
    assert.equal(f.state.writes, 0);
    assert.deepEqual(fs.readdirSync(f.outside), []);
  });
}

test('truncated listing is never returned', remote, async t => {
  const f = await selected(t);
  f.state.truncated = true;
  assert.notEqual((await f.a.call(list)).status, 200);
});

test('new fingerprint on same alias requires another selection', remote, async t => {
  const f = await selected(t);
  f.state.hostKey++;
  assert.notEqual((await f.a.call(mkdir, f.dest)).status, 200);
  assert.deepEqual(f.state.modes, ['select']);
});

type Fixture = Awaited<ReturnType<typeof selected>>;
const changes: Record<string, (f: Fixture) => void> = {
  config: f => { fs.appendFileSync(f.config, '\nHost other\n'); },
  connection: f => { f.state.connection++; },
  revoke: f => { f.state.revoked = true; },
  database: f => { setCurrentDbClient(f.client, 'A'); },
  lease: f => { f.ports.admission = () => ({ ...f.lease }); },
  retired: f => { f.controllers.retireDocuments(); },
  account: () => { commitVolatileAppSession('cloud', 'B', true); },
  hold: f => { f.hold(); },
  generation: f => { f.state.generation++; },
};

for (const [name, change] of Object.entries(changes)) {
  test('no queued create after ' + name, remote, async t => {
    const f = await selected(t);
    let reached = false;
    f.state.before = () => { change(f); reached = true; };
    assert.notEqual((await f.a.call(mkdir, f.dest)).status, 200);
    assert.ok(reached);
    assert.deepEqual(f.state.modes, ['select']);
    assert.equal(fs.existsSync(f.dest), false);
  });
  if (name === 'hold' || name === 'generation') continue;
  test('no final receipt after ' + name, remote, async t => {
    const f = await selected(t);
    f.state.onReply = () => change(f);
    const reply = await f.a.call(mkdir, f.dest);
    assert.equal(f.state.writes, 1);
    assert.notEqual(reply.status, 200);
    assert.equal(reply.result, undefined);
  });
}

test('hold after commit permits delivery only', remote, async t => {
  const f = await selected(t);
  f.state.after = f.hold;
  assert.deepEqual((await f.a.call(mkdir, f.dest)).result, { resolvedPath: f.dest });
  assert.notEqual((await f.a.call(mkdir, f.dest)).status, 200);
  assert.deepEqual(f.state.modes, ['select', 'create']);
});

test('lost receipt only verifies even on duplicate', remote, async t => {
  const f = await selected(t);
  f.state.lose = true;
  for (let i = 0; i < 2; i++) assert.deepEqual((await f.a.call(mkdir, f.dest)).result, { resolvedPath: f.dest });
  assert.deepEqual(f.state.modes, ['select', 'create', 'verify', 'verify']);
  assert.equal(f.state.writes, 1);
  t.diagnostic('verify stdout bytes=' + f.state.bytes[2]);
});

test('disconnect after creation requires fresh selection and verification', remote, async t => {
  const f = await selected(t);
  f.state.lose = true;
  f.state.after = () => { f.state.connection++; };
  assert.notEqual((await f.a.call(mkdir, f.dest)).status, 200);
  f.state.after = undefined;
  assert.notEqual((await f.a.call(mkdir, f.dest)).status, 200);
  assert.equal((await f.a.call(select)).status, 200);
  assert.equal((await f.a.call(mkdir, f.dest)).status, 200);
  assert.deepEqual(f.state.modes, ['select', 'create', 'select', 'verify']);
});
