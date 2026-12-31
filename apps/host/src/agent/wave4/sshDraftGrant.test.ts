import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { resolvePosixShell } from '../../../../../scripts/lib/posix-shell.mjs';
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
import { createSshDraftGrant } from './sshDraftGrant.js';

const channel = 'git-context:get-for-ssh-draft';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'read',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const remoteHostId = 'saved';
const branch = { kind: 'branch', branch: 'main', shortSha: null };

const windows = process.platform === 'win32';

function remoteFixturePath(local: string) {
  return windows ? local.replace(/\\/g, '/').replace(/^([a-z]):/i, (_, drive: string) => '/' + drive.toLowerCase()) : local;
}

const windowsGitLoopback = [
  'git() {',
  '  local args=() i=1 a converted',
  '  while [ "$i" -le "$#" ]; do',
  '    a="${!i}"',
  '    if [ "$a" = "-C" ] && [ "$i" -lt "$#" ]; then',
  '      i=$((i+1))',
  '      converted=$(cygpath -w -- "${!i}") || return',
  '      args+=(-C "$converted")',
  '    elif [[ "$a" == --git-dir=* ]]; then',
  '      converted=$(cygpath -w -- "${a#--git-dir=}") || return',
  '      args+=("--git-dir=$converted")',
  '    else',
  '      args+=("$a")',
  '    fi',
  '    i=$((i+1))',
  '  done',
  '  if [[ "${*: -3}" == "rev-parse --path-format=absolute --git-common-dir" ]]; then',
  '    local common',
  '    common=$(command git "${args[@]}") || return',
  "    common=${common%$'\\r'}",
  '    cygpath -u -- "$common"',
  '  else',
  '    command git "${args[@]}"',
  '  fi',
  '}',
].join('\n');

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'draft-')));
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
  const state = {
    held: false, generation: 0, active: true, ready: true, hostKey: 1, calls: 0, captures: 0,
    firstKey: undefined as (() => void) | undefined,
    before: undefined as (() => void | Promise<void>) | undefined, after: undefined as (() => void) | undefined,
    onReply: undefined as (() => void) | undefined, lose: false,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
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
  const save = (workingDir: string, projectDir: string | null = null) =>
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, 'project', NULL, 'active', 1, 1)")
      .run(randomUUID(), workingDir, projectDir, remoteHostId);
  const shell = windows ? resolvePosixShell('bash') : '/bin/sh';
  assert.ok(shell, 'Git for Windows Bash is required for SSH loopback tests');
  const env = {
    PATH: windows
      ? [path.resolve(path.dirname(shell), '../usr/bin'), process.env.PATH].join(path.delimiter)
      : process.env.PATH ?? '/usr/bin:/bin',
    SystemRoot: process.env.SystemRoot, HOME: remoteFixturePath(root), USERPROFILE: root,
    TEMP: root, TMP: root, LANG: windows ? 'C.UTF-8' : 'C',
    GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
  };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: repo, env, encoding: 'utf8' });
  const workingDir = remoteFixturePath(repo);
  const draft = { remoteHostId, workingDir };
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
    state.captures++;
    const key = state.hostKey;
    if (state.captures === 1) state.firstKey?.();
    return { fingerprint: String(key), assertCurrent: () => assert.equal(state.hostKey, key) };
  });
  t.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    assert.equal(opts.label, 'git context probe');
    assert.equal(opts.maxOutputBytes, 1024);
    await state.before?.();
    opts.beforeDispatch?.();
    state.calls++;
    const input = (windows ? windowsGitLoopback + '\n' : '') + command + '\n';
    const stdout = execFileSync(shell, ['-s'], { input, cwd: root, encoding: 'utf8', env, maxBuffer: 1024 });
    state.after?.();
    if (state.lose) throw new Error('Response unavailable');
    return { stdout, stderr: '', exitCode: 0, signal: null };
  });
  const ports = { pool: () => pool, holdGeneration: () => state.generation, admission: () => lease };
  const bind = createSshDraftGrant(ports);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID();
  const instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      for (const other of ['list-remote-dir', 'stat-remote-path', 'mkdir-p-remote'])
        assert.equal(bind('maker:remote-ssh:' + other, ctx, scope), null);
      const action = bind(channel, ctx, scope)!;
      const result = await action(args[0]);
      await assert.rejects(action(args[0]));
      state.onReply?.();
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
    const documentTicket = opened.result;
    return {
      headers,
      call: (payload = draft, extra = {}) => post(channel, { documentTicket, args: [payload] }, extra),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: documentTicket }),
    };
  }
  return { state, draft, repo, git, save, db, client, pool, ports, window, controllers, config: configFiles.user, lease,
    hold() { state.generation++; state.held = true; } };
}

test('SSH draft reads the saved worktree and its verified common repository on the original stream', async t => {
  const f = await fixture(t);
  f.git('init', '-b', 'main');
  f.git('commit', '--allow-empty', '-m', 'fixture');
  f.git('worktree', 'add', '-b', 'linked', '.cindy-worktrees/task', 'main');
  const linked = f.draft.workingDir + '/.cindy-worktrees/task';
  f.save(linked);
  const a = await f.window(), b = await f.window();
  assert.deepEqual((await a.call()).result, branch);
  assert.deepEqual((await b.call({ ...f.draft, workingDir: linked })).result, { ...branch, branch: 'linked' });
  assert.equal((await a.call(f.draft, { 'x-cindy-model-connection': b.headers['x-cindy-model-connection'] })).status, 403);
  assert.notEqual((await a.call(f.draft, { origin: 'https://other.invalid' })).status, 200);
  assert.equal(f.state.calls, 2);
});

test('only an authorised, completed read may return an empty Git head', async t => {
  const f = await fixture(t);
  const w = await f.window();
  const empty = await w.call();
  assert.equal(empty.error?.code, 'PERMISSION_DENIED');
  f.save(f.draft.workingDir);
  for (const change of ["status='deleted'", "status='active',hidden_at=1", "hidden_at=NULL,remote_host_id='other'"]) {
    f.db.exec('UPDATE sessions SET ' + change);
    assert.equal((await w.call()).error?.code, 'PERMISSION_DENIED');
  }
  f.db.exec("UPDATE sessions SET remote_host_id='saved'");
  assert.notEqual((await w.call({ ...f.draft, workingDir: f.draft.workingDir + '/other' })).status, 200);
  assert.equal(f.state.calls, 0);
  assert.equal(f.state.captures, 0);
  assert.equal((await w.call()).result, null);
  f.state.lose = true;
  assert.equal((await w.call()).error?.code, 'SSH_EXEC_FAILED');
  assert.equal(f.state.calls, 2);
});

test('a ready connection cannot replace the one captured before configuration checks', async t => {
  const f = await fixture(t);
  f.save(f.draft.workingDir);
  const w = await f.window();
  f.state.firstKey = () => { f.state.hostKey++; };
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.calls, 0);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const changes: Record<string, (f: Fixture) => void> = {
  delete: f => { f.db.exec('DELETE FROM sessions'); },
  replace: f => { f.db.exec("UPDATE sessions SET id='replacement'"); },
  revision: f => { f.db.exec('UPDATE sessions SET updated_at=2'); },
  hide: f => { f.db.exec('UPDATE sessions SET hidden_at=2'); },
  config: f => { fs.appendFileSync(f.config, '\nHost other\n'); },
  disconnected: f => { f.state.ready = false; },
  key: f => { f.state.hostKey++; },
  pool: f => { f.ports.pool = () => ({ ...f.pool }); },
  database: f => { setCurrentDbClient(f.client, 'A'); },
  lease: f => { f.ports.admission = () => ({ ...f.lease }); },
  retired: f => { f.controllers.retireDocuments(); },
  account: () => { commitVolatileAppSession('cloud', 'B', true); },
  cutover: f => { f.state.active = false; },
  hold: f => { f.hold(); },
  generation: f => { f.state.generation++; },
};

for (const [name, change] of Object.entries(changes)) {
  test('reject before Git dispatch on ' + name, async t => {
    const f = await fixture(t);
    f.save(f.draft.workingDir);
    const w = await f.window();
    let reached = false;
    f.state.before = () => { change(f); reached = true; };
    assert.notEqual((await w.call()).status, 200);
    assert.equal(reached, true);
    assert.equal(f.state.calls, 0);
  });
}

test('navigation retires the original document while the probe is queued', async t => {
  const f = await fixture(t);
  f.save(f.draft.workingDir);
  const w = await f.window();
  let status: number | undefined;
  f.state.before = async () => { status = (await w.retire()).status; };
  assert.notEqual((await w.call()).status, 200);
  assert.equal(status, 200);
  assert.equal(f.state.calls, 0);
});

test('completed Git read survives hold but the next request cannot start', async t => {
  const f = await fixture(t);
  f.git('init', '-b', 'main');
  f.save(f.draft.workingDir);
  const w = await f.window();
  f.state.after = f.hold;
  assert.deepEqual((await w.call()).result, branch);
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.calls, 1);
});

for (const name of ['revision', 'key', 'lease', 'retired', 'cutover', 'database', 'account'] as const) {
  test('withhold completed Git head before HTTP delivery on ' + name, async t => {
    const f = await fixture(t);
    f.git('init', '-b', 'main');
    f.save(f.draft.workingDir);
    const w = await f.window();
    f.state.onReply = () => changes[name]!(f);
    const response = await w.call();
    assert.equal(f.state.calls, 1);
    assert.notEqual(response.status, 200);
    assert.equal(response.result, undefined);
  });
}
