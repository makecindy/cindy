import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { DeviceLinkClient, GIT_REVIEW_REMOTE_OP_CHANNEL as channel, PROTOCOL_VERSION, sharedTaskGuestPeer, type Envelope } from '@cindy/device-link';
import WebSocket from 'ws';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createEventHub } from '../events.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';

import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { getTableColumns } from 'drizzle-orm';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { FileDiff } from '../../../desktop/src/main/git-review/types.js';
import type { PeerLinks } from '@cindy/agent-net';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { registerDeviceGitReview } from './device-git-review.js';
import { wireWorktrees } from './wiring/worktrees.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 200_000; turn++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not reached');
}

type Phone = { client: DeviceLinkClient; linked(): Promise<void> };

async function setup(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'device-review-')));
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  const importSource = path.join(base, 'retired');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(importSource);
  const appData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = base;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const sql = new Database(path.join(ownerDir, 'session.sqlite'));
  sql.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const repo = path.join(base, 'repo');
  git(base, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'user.name', 'fixture');
  git(repo, 'config', 'commit.gpgsign', 'false');
  const file = path.join(repo, 'guide.md');
  await fs.promises.writeFile(file, '# Guide\none\ntwo\n');
  await fs.promises.writeFile(
    path.join(repo, 'logo.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'seed');
  const oid = git(repo, 'rev-parse', 'HEAD');
  fs.appendFileSync(file, 'marker-d6-private\n');
  fs.appendFileSync(path.join(repo, 'logo.png'), Buffer.from([0]));
  const init = sql;
  init.exec(
    'CREATE TABLE sessions (' +
      Object.values(getTableColumns(sessions))
        .map((c) => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''))
        .join(',') +
      ')',
  );
  const insert = init.prepare(
    'INSERT INTO sessions(id,status,workspace_kind,working_dir,project_dir,remote_host_id,source) VALUES(?,?,?,?,?,?,?)',
  );
  insert.run('task', 'idle', 'project', repo, repo, null, 'desktop');
  insert.run('ssh', 'idle', 'project', '/srv/ssh', '/srv/ssh', 'ssh-fixture', 'desktop');
  init.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, hidden_at INTEGER)');
  init.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT)');
  init.exec('CREATE TABLE messages (session_id TEXT, role TEXT, rewind_at INTEGER, client_id TEXT)');
  init.exec("INSERT INTO messages VALUES ('task', 'user', NULL, 'anchor')");
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  const hub = createEventHub();
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const held = () => input.isHeldForDesktop();
  const occupancy = await admitHostProfile(profileDir, path.join(profileDir, 'migrations'), {
    target: profileDir, importSource, assertCurrent() {},
    verifyRetirement: async (profile: string) => ({ profile, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  } as never, held);
  const admission = occupancy.admission!;
  const worktree = createHostWorktreeLifecycle(profileDir);
  const writeHold = () => input.profileHoldReason();
  const service = { admission, worktree, profileDir, hostSsh: null as unknown,
    hostWriteRefusal: writeHold, getWorktreeLifecycle: () => worktree,
    hostLog: { warn() {} }, ownerBoundary: {}, profileHolds: {}, taskWriteAdmission: {}, account: {} };
  wireWorktrees(service as never);
  const outbound: string[] = [];
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'],
    dropFrame(id: string, frame: { kind: string }) {
      if (id === 'host' && frame.kind === 'invoke-result') outbound.push(JSON.stringify(frame));
      return false;
    },
  } as never);
  const host = createHostDeviceLink({
    profileDir, worktree, businessWriteHold: writeHold, version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => input.isHeldForDesktop() ? input.profileHoldReason() : null,
    profileHoldGeneration: input.profileHoldGeneration,
    deviceDirectory: async () => ['host', 'phone'],
  } as never);
  const phones: DeviceLinkClient[] = [];
  const connectPhone = async (): Promise<Phone> => {
    const client = new DeviceLinkClient({ getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
      getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) } as never);
    phones.push(client);
    client.start();
    await until(() => client.getStatus() === 'online');
    return { client, async linked() {
      await client.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
    } };
  };
  t.after(async () => {
    for (const phone of phones) phone.stop();
    await host.stop();
    await relay.close();
    occupancy.release();
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    if (process.platform === 'linux') {
      if (appData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = appData;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  const phone = await connectPhone();
  await phone.linked();
  await until(() => host.state().status === 'online');

  const invoke = (op: string, payload: object = {}, sessionId = 'task') =>
    phone.client.invoke('host', { channel, args: [{ op, payload: { sessionId, ...payload } }] }, 10_000);
  return { invoke, outbound, db, worktree, service, phone, host, sql, base, repo, oid, input, profileDir, occupancy };
}

test('paired controller reads ten review operations through the inbound registry without writing the repo', async t => {
  const f = await setup(t);
  const before = fs.readFileSync(path.join(f.repo, '.git', 'index'));
  const copy = fs.promises.copyFile;
  const samples: number[] = [];
  fs.promises.copyFile = async (...args) => {
    const started = performance.now();
    await copy(...args);
    if (String(args[1]).includes('cindy-review-index-')) samples.push(performance.now() - started);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.promises.copyFile = copy; syncBuiltinESMExports(); });
  const history = path.join(f.profileDir, 'turn-change-sets', 'task');
  await fs.promises.mkdir(history, { recursive: true });
  const entries = [];
  for (const owner of ['A', 'foreign']) {
    const id = 'change-' + owner;
    const files = [{ id: 'guide', path: 'guide.md', oldPath: null, status: 'modified', additions: 1, deletions: 1 }];
    const record = {
      id,
      sessionId: 'task',
      anchorClientId: 'anchor',
      provider: 'codex',
      providerTurnId: id,
      cwd: f.repo,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files,
    };
    entries.push({
      ...record,
      workspaceState: 'applied',
      isReversible: false,
      fileCount: 1,
      additions: 1,
      deletions: 1,
    });
    const unifiedDiff =
      'diff --git a/guide.md b/guide.md\n--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old\n+' + owner + '\n';
    await fs.promises.writeFile(
      path.join(history, id + '.json'),
      JSON.stringify({ ...record, version: 1, dataOwnerId: owner, unifiedDiff }),
    );
  }
  await fs.promises.writeFile(path.join(history, 'index.json'), JSON.stringify({ version: 3, entries }));
  const preview = (name: string) =>
    ({ source: 'unstaged', id: name, path: name, oldPath: null, index: {} }) as FileDiff;
  const cases: Record<string, object> = {
    get: {},
    summary: {},
    commits: {},
    'branch-diff': { baseRef: 'main' },
    'commit-diff': { oid: f.oid },
    'file-diff': { source: 'unstaged', path: 'guide.md' },
    'markdown-preview': { diff: preview('guide.md') },
    'image-preview': { diff: preview('logo.png') },
    'turn-list': {},
    'turn-get': { ids: ['change-A', 'change-foreign'] },
  };
  for (const [op, payload] of Object.entries(cases)) {
    const wire = await f.invoke(op, payload);
    assert.ok(wire.ok, JSON.stringify({ op, wire }));
    const result = wire.result as { ok: boolean; result: unknown };
    assert.ok(result.ok, JSON.stringify({ op, result }));
    if (op === 'turn-get' || op === 'turn-list') {
      assert.ok(Array.isArray(result.result));
      assert.deepEqual(result.result.map(row => row.id), ['change-A']);
    }
    if (op === 'file-diff') assert.match(JSON.stringify(result.result), /marker-d6-private/);
  }
  const detail = path.join(history, 'change-A.json');
  const data = JSON.parse(fs.readFileSync(detail, 'utf8'));
  const setDiff = (line: string) => fs.writeFileSync(detail,
    JSON.stringify({ ...data, unifiedDiff: data.unifiedDiff.replace('+A\n', '+' + line + '\n') }));
  const request = () => f.invoke('turn-get', { ids: ['change-A'] });
  setDiff('X'.repeat(1_900_000));
  const compressed = await request();
  assert.ok(compressed.ok);
  const encoded = (compressed.result as { resultGz: string }).resultGz;
  assert.ok(encoded);
  assert.match(gunzipSync(Buffer.from(encoded, 'base64')).toString(), /X{100}/);
  setDiff(randomBytes(1_600_000).toString('base64'));
  const oversized = await request();
  assert.ok(oversized.ok);
  assert.deepEqual(oversized.result, { ok: false, code: 'OVERSIZE' });
  assert.deepEqual(fs.readFileSync(path.join(f.repo, '.git', 'index')), before);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Symbol.for('cindy.testSlowFs') in copy);
    assert.ok(samples.length && samples.every(n => n > 0));
    t.diagnostic(JSON.stringify({ seed: process.env.CINDY_TEST_SLOW_FS_SEED, pid: process.pid, indexCopyMs: samples }));
  }
});

type Fixture = Awaited<ReturnType<typeof setup>>;
type Wire = Awaited<ReturnType<Fixture['invoke']>>;

function refused(reply: Wire) {
  assert.ok(!reply.ok || (reply.result as { ok?: boolean })?.ok === false, JSON.stringify(reply));
  assert.doesNotMatch(JSON.stringify(reply), /marker-d6-private/);
}

test('device reads cannot switch to writes or follow an invisible session, invalid request or held admission', async t => {
  const f = await setup(t);
  const before = fs.readFileSync(path.join(f.repo, '.git', 'index'));
  for (const op of ['open-target', 'stage', 'discard', 'commit', 'push', 'constructor']) {
    refused(await f.invoke(op, { path: 'guide.md' }));
  }
  const invalid = await f.invoke('commit-diff', { oid: '--help' });
  assert.match(JSON.stringify(invalid), /INVALID_PARAMS/);
  refused(await f.invoke('get', {}, 'missing'));
  f.sql.exec("UPDATE sessions SET hidden_at = 1 WHERE id = 'task'");
  refused(await f.invoke('get'));
  f.sql.exec("UPDATE sessions SET hidden_at = NULL, source = 'bot' WHERE id = 'task'");
  refused(await f.invoke('get'));
  f.sql.exec("INSERT INTO bot_profiles VALUES('bot', 'active', NULL); INSERT INTO bot_session_links VALUES('task','bot')");
  assert.match(JSON.stringify(await f.invoke('get')), /marker-d6-private/);
  f.outbound.length = 0;
  f.sql.exec("UPDATE bot_profiles SET status = 'archived'");
  refused(await f.invoke('get'));
  f.sql.exec("UPDATE sessions SET source = 'desktop'");
  f.input.holdForDesktop('held');
  refused(await f.invoke('get'));
  assert.equal(f.outbound.some(frame => frame.includes('marker-d6-private')), false);
  assert.deepEqual(fs.readFileSync(path.join(f.repo, '.git', 'index')), before);
  assert.match(fs.readFileSync(path.join(f.repo, 'guide.md'), 'utf8'), /marker-d6-private/);
});

function simulatedSsh(f: Fixture) {
  const state = {
    ready: true, epoch: 0, config: 0, calls: 0, beforeReturn: async () => {}, owner: true,
  };
  function makeHost() {
    return {
      config: { id: 'ssh-fixture' },
      getStatus: () => state.ready ? 'ready' : 'reconnecting',
      async captureReadyHostKey() {
        const epoch = state.epoch;
        return { assertCurrent() { if (epoch !== state.epoch) throw new Error('changed epoch'); } };
      },
      async exec(command: string, options: { beforeDispatch(): void; label: string }) {
        options.beforeDispatch();
        assert.equal(options.label, 'git-review-read');
        const argv = command.split("' -- ").at(-1)!.split(' ').map(arg => Buffer.from(arg.slice(1, -1), 'base64').toString());
        assert.equal(argv[0], '/srv/ssh');
        state.calls++;
        await state.beforeReturn();
        const output = argv.includes('--show-toplevel') ? '/srv/ssh\n'
          : argv.includes('symbolic-ref') ? 'fixture-remote-only\n'
          : argv.includes('rev-parse') ? f.oid + '\n' : '';
        return { exitCode: 0, stdout: Buffer.from(output).toString('base64'), stderr: '' };
      },
    };
  }
  let host = makeHost();
  const pool = {
    get: (id: string) => id === 'ssh-fixture' ? host : undefined,
    assertReplyIdentity() { if (!state.owner) throw new Error('closed pool'); },
    captureAdmission: () => () => pool.assertReplyIdentity(),
    async captureActionTarget() {
      const config = state.config;
      return () => { if (config !== state.config) throw new Error('stale target'); };
    },
    connectForCatalog: () => assert.fail('no interactive dial'),
  };
  f.service.hostSsh = { pool };
  return { state, pool, replace() { host = makeHost(); } };
}

test('only the original ready SSH host, pool, connection and alias may return remote results', async t => {
  const f = await setup(t);
  const read = () => f.invoke('get', {}, 'ssh');
  refused(await read());
  const ssh = simulatedSsh(f);
  const { state } = ssh;
  state.ready = false;
  refused(await read());
  assert.equal(state.calls, 0);
  state.ready = true;
  const wire = await read();
  assert.match(JSON.stringify(wire), /fixture-remote-only/);
  assert.doesNotMatch(JSON.stringify(wire), /marker-d6-private/);
  assert.ok(state.calls >= 3);
  for (const change of [
    () => { state.epoch++; },
    () => { state.config++; },
    ssh.replace,
    () => { state.ready = false; },
    () => { state.owner = false; },
    () => { f.service.hostSsh = { pool: { ...ssh.pool } }; },
    () => { f.sql.exec("UPDATE sessions SET remote_host_id = NULL WHERE id = 'ssh'"); },
  ]) {
    state.owner = state.ready = true;
    f.service.hostSsh = { pool: ssh.pool };
    f.outbound.length = 0;
    const calls: number = state.calls;
    state.beforeReturn = async () => { change(); };
    refused(await read());
    assert.equal(state.calls, calls + 1);
    assert.ok(f.outbound.every(frame => !/fixture-remote-only|marker-d6-private/.test(frame)));
  }
});

test('concurrent review cannot hand a result to a replaced workspace or a new visibility generation', async t => {
  const f = await setup(t);
  const original = f.worktree.getForSession;
  for (const change of [
    () => { f.sql.exec("UPDATE sessions SET cleared_at = 1 WHERE id = 'task'"); },
    () => { f.sql.exec("UPDATE sessions SET working_dir = project_dir || '/sub' WHERE id = 'task'"); },
    () => { f.sql.exec("UPDATE sessions SET remote_host_id = 'ssh-fixture' WHERE id = 'task'"); },
    () => { f.sql.exec("UPDATE sessions SET hidden_at = 1 WHERE id = 'task'"); },
    () => { fs.writeFileSync(path.join(f.profileDir, 'worktrees.json'), '{}'); },
    () => {
      fs.renameSync(f.repo, f.repo + '-retired');
      fs.mkdirSync(f.repo);
    },
  ]) {
    f.sql.exec("UPDATE sessions SET working_dir = project_dir, cleared_at = NULL, remote_host_id = NULL, hidden_at = NULL WHERE id = 'task'");
    let entered = false;
    f.worktree.getForSession = async (...args) => {
      const result = await original(...args);
      entered = true;
      change();
      return result;
    };
    refused(await f.invoke('get'));
    assert.ok(entered);
    assert.ok(f.outbound.every(frame => !frame.includes('marker-d6-private')));
  }
});

test('the final transport guard blocks content after retirement but delivers a completed read across hold', async t => {
  const f = await setup(t);
  const send = DeviceLinkClient.prototype.sendInvokeResult;
  let change = () => {};
  const admitted: boolean[] = [];
  t.mock.method(DeviceLinkClient.prototype, 'sendInvokeResult', function (
    this: DeviceLinkClient, ...args: Parameters<typeof send>
  ) {
    if (args[0] === 'phone' && JSON.stringify(args[2]).includes('marker-d6-private')) {
      change();
      const guard = args[3];
      admitted.push(guard ? ('isAuthorized' in guard ? guard.isAuthorized() : !guard.authorizeSend || guard.authorizeSend()) : true);
    }
    return send.apply(this, args);
  });
  for (const mutate of [
    () => f.sql.exec("UPDATE sessions SET hidden_at = 100 WHERE id = 'task'"),
    () => f.sql.exec("UPDATE sessions SET working_dir = 'retired' WHERE id = 'task'"),
    () => setCurrentDbClient(f.db, 'A'),
    () => fs.renameSync(f.repo, f.repo + '-old'),
  ]) {
    const sent = admitted.length;
    change = mutate;
    refused(await f.invoke('get'));
    assert.equal(admitted.length, sent + 1);
    assert.equal(admitted.at(-1), false);
    assert.ok(f.outbound.length > 0 && f.outbound.every(frame => !frame.includes('marker-d6-private')));
    f.sql.exec("UPDATE sessions SET working_dir = project_dir, hidden_at = NULL WHERE id = 'task'");
    if (!fs.existsSync(f.repo)) fs.renameSync(f.repo + '-old', f.repo);
  }
  change = () => f.input.holdForDesktop('held after read');
  assert.match(JSON.stringify(await f.invoke('get')), /marker-d6-private/);
  assert.equal(admitted.at(-1), true);
  refused(await f.invoke('get'));
});

test('revoked controller cannot receive a late reply from an in-flight SSH read', async t => {
  const f = await setup(t);
  const { state } = simulatedSsh(f);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  state.beforeReturn = async () => {
    started.resolve();
    await gate.promise;
  };
  const request = f.invoke('get', {}, 'ssh').catch((error: Error) => error);
  try {
    await Promise.race([started.promise, request.then(() => assert.fail('did not reach SSH'))]);
    await f.host.revoke('phone');
  } finally { gate.resolve(); }
  const result = await request;
  if (result instanceof Error) assert.match(result.message, /closed|revoked|denied|disconnected/i);
  else refused(result);
  assert.ok(f.outbound.every(frame => !frame.includes('fixture-remote-only')));
  assert.equal(state.calls, 1);
});

function routed(f: Fixture) {
  const registry = createInvokeRegistry();
  const entries: Parameters<PeerLinks['sendInvokeResult']>[] = [];
  let receive: Parameters<PeerLinks['onFrame']>[0];
  let release: (peer: string) => void;
  let access: (scope: 'all' | { deviceId: string }) => void;
  const revisions = new Map<string, number>();
  const state = { current: true, connection: {}, epoch: '1', global: 0, granted: true, enabled: true, share: true };
  const peer = sharedTaskGuestPeer('shared', 'member', 'guest');
  const guest = {
    author: { sharedTaskId: 'shared', memberId: 'member', sessionId: 'task', accountId: 'member-account', displayName: 'Member' },
    isCurrent: () => state.share,
    authorize: (permission: string) => state.granted && permission === 'file.read',
  };
  setSharedTaskDispatchHost({ capturePeer: (id: string) => id === peer ? guest : null } as never);
  const transport = registerDeviceGitReview({
    registry, deps: { profileDir: f.profileDir, worktree: f.worktree,
      businessWriteHold: f.service.hostWriteRefusal, profileHoldGeneration: f.input.profileHoldGeneration, canRegister: () => true },
    current: () => state.current,
    controllerAllowed: id => id === 'phone' && state.granted,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: state.enabled }),
    access: {
      deviceAccessGeneration: id => revisions.get(id) ?? 0,
      isControllerAccessAllowed: () => true,
      remoteControlAccessGeneration: () => state.global,
      onRemoteControlAccessChanged(cb) { access = cb; return () => {}; },
    },
    dispatch: {
      captureInboundController(id) {
        const token = state.connection;
        return () => token === state.connection && (id === peer || id === 'phone');
      },
      remoteInvokeEpoch: () => state.epoch,
    },
    transport: {
      onFrame(cb: typeof receive) { receive = cb; return () => {}; },
      onInboundPeerReleased(cb: typeof release) { release = cb; return () => {}; },
      sendInvokeResult(...args: Parameters<PeerLinks['sendInvokeResult']>) { entries.push(args); },
    } as PeerLinks,
  });
  let operation: Promise<unknown>;
  let seq = 0;
  let caller = '';
  const off = transport.onFrame(env => {
    const { args } = env.payload as { args: unknown[] };
    operation = runDeviceLinkInvokeContext({ channel, controllerDeviceId: caller,
      sharedTask: caller === peer ? guest : undefined }, () => registry.dispatch(channel, args));
  });
  const request = async (src = 'phone', op = 'summary', payload = {}, identity = src) => {
    const id = 'review-' + ++seq;
    caller = identity;
    receive({ src, v: PROTOCOL_VERSION, id, kind: 'invoke',
      payload: { channel, args: [{ op, payload: { sessionId: 'task', ...payload } }] } });
    const result = await operation;
    const send = (dst = src, requestId = id) => {
      transport.sendInvokeResult(dst, requestId, { ok: true, result });
      return entries.at(-1)!;
    };
    const first = send();
    const guard = first[3];
    if (!guard || !('isAuthorized' in guard)) throw new Error('expected outbound guard');
    assert.ok(first[2].ok && guard.isAuthorized());
    return { result, send, guard };
  };
  return { peer, request, registry, state, revisions,
    retire: (src: string) => release(src), revoke: (id: string) => access({ deviceId: id }),
    close() { off(); setSharedTaskDispatchHost(null); } };
}

test('the guest session, file.read and the staged/unstaged subset survive projection and delayed retries', async t => {
  const f = await setup(t);
  const r = routed(f);
  t.after(r.close);
  assert.equal(r.registry.size(), 1);
  await assert.rejects(r.registry.dispatch(channel, [{ op: 'get', payload: { sessionId: 'task' } }]), /PERMISSION_DENIED/);
  await assert.rejects(r.request('phone', 'get', {}, r.peer), /PERMISSION_DENIED/);
  await assert.rejects(r.request(r.peer, 'get', {}, 'phone'), /PERMISSION_DENIED/);
  for (const op of ['summary', 'commits', 'branch-diff', 'commit-diff', 'turn-list', 'turn-get', 'image-preview', 'markdown-preview']) {
    await assert.rejects(r.request(r.peer, op), /PERMISSION_DENIED/);
  }
  await assert.rejects(r.request(r.peer, 'get', { sessionId: 'ssh' }), /PERMISSION_DENIED/);
  await assert.rejects(r.request(r.peer, 'file-diff', { source: 'branch', path: 'guide.md' }), /PERMISSION_DENIED/);
  for (const source of ['staged', 'unstaged']) {
    const { result } = await r.request(r.peer, 'file-diff', { source, path: 'guide.md' });
    assert.equal((result as { ok: boolean }).ok, true);
  }
  const first = await r.request(r.peer, 'get');
  assert.match(JSON.stringify(first.result), /marker-d6-private/);
  assert.equal(first.send('phone')[2].ok, false);
  assert.equal(first.send(r.peer, 'another-request')[2].ok, false);
  r.state.granted = false;
  assert.equal(first.guard.isAuthorized(), false);
  await assert.rejects(r.request(r.peer, 'get'), /PERMISSION_DENIED/);
  r.state.granted = true;
  assert.equal(first.send()[2].ok, false);
  for (const change of [
    () => r.revisions.set('guest', 1),
    () => r.revisions.set(r.peer, 1),
    () => r.revoke('guest'),
    () => { r.state.share = false; },
  ]) {
    const reply = await r.request(r.peer, 'get');
    change();
    assert.equal(reply.guard.isAuthorized(), false);
    assert.equal(reply.send()[2].ok, false);
    assert.doesNotMatch(JSON.stringify(reply.send()[2]), /marker-d6-private/);
  }
});

test('cached sends remain tied to the same controller, owner, authorization generations and lifetime', async t => {
  const f = await setup(t);
  const r = routed(f);
  t.after(r.close);
  for (const change of [
    () => { r.state.global++; },
    () => { r.state.connection = {}; },
    () => { r.state.epoch += '1'; },
    () => r.retire('phone'),
    () => r.revisions.set('phone', 1),
    () => { r.state.enabled = false; },
    () => { r.state.current = false; },
    () => f.occupancy.release(),
  ]) {
    r.state.enabled = r.state.current = true;
    const reply = await r.request('phone', 'turn-list');
    change();
    assert.equal(reply.guard.isAuthorized(), false);
    assert.equal(reply.send()[2].ok, false);
  }
  await assert.rejects(r.request(), /PERMISSION_DENIED/);
});

test('a concurrent same-account reconnect retires the first read before its new sibling completes', async t => {
  const f = await setup(t);
  const r = routed(f);
  t.after(r.close);
  const original = f.worktree.getForSession;
  const gate = Promise.withResolvers<void>();
  let started = false;
  f.worktree.getForSession = async (...args) => {
    started = true;
    await gate.promise;
    return original(...args);
  };
  const first = r.request('phone', 'get');
  try {
    await Promise.race([until(() => started), first.then(() => assert.fail('expected suspended read'))]);
    r.retire('phone');
    r.state.connection = {};
    f.worktree.getForSession = original;
    const second = await r.request('phone', 'get');
    assert.match(JSON.stringify(second.result), /marker-d6-private/);
    commitVolatileAppSession('cloud', 'A', true);
    assert.equal(second.guard.isAuthorized(), false);
    assert.equal(second.send()[2].ok, false);
  } finally { gate.resolve(); }
  await assert.rejects(first, /PERMISSION_DENIED/);
});

test('a closing phone cannot deliver its old result on a replacement link with the same device id', async t => {
  const f = await setup(t);
  const original = f.worktree.getForSession;
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  f.worktree.getForSession = async (...args) => {
    const entry = await original(...args);
    started.resolve();
    await gate.promise;
    returned.resolve();
    return entry;
  };
  const request = f.invoke('get').catch((error: Error) => error);
  try {
    await Promise.race([started.promise, request.then(() => assert.fail('did not start local read'))]);
    f.phone.client.closeLink('host', 'user');
    await f.phone.linked();
    f.worktree.getForSession = original;
    const live = await f.invoke('summary');
    assert.ok(live.ok && (live.result as { ok: boolean }).ok);
  } finally {
    gate.resolve();
  }
  await returned.promise;
  const result = await request;
  if (result instanceof Error) assert.match(result.message, /closed|disconnect|cancel|interrupted|link/i);
  else refused(result);
  assert.ok(f.outbound.every(frame => !frame.includes('marker-d6-private')));
});

test('switching accounts and tearing down the inbound handler invalidates otherwise valid cached results', async t => {
  const f = await setup(t);
  const r = routed(f);
  t.after(r.close);
  const reply = await r.request('phone', 'get');
  commitVolatileAppSession('cloud', 'B', true);
  assert.equal(reply.guard.isAuthorized(), false);
  assert.equal(reply.send()[2].ok, false);
  assert.doesNotMatch(JSON.stringify(reply.send()[2]), /marker-d6-private/);
  await assert.rejects(r.request(), /PERMISSION_DENIED/);
});
