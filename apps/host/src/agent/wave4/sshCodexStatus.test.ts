import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
import { createSshCodexStatus, SSH_CODEX_SYNC_CHANNEL } from './sshCodexStatus.js';

const channel = 'maker:remote-ssh:check-codex-auth';
type Restart = { ok: true; deferred?: true } | { ok: false; reason: 'pkill_failed' };
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'read',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const remoteHostId = 'saved';
const remote = { remoteExists: true, remoteMtime: '2023-11-14T22:13:20.000Z' };
const inert = 'invalid fixture, not a credential';
type Hook = () => void | Promise<void>;

async function fixture(t: TestContext, legacy = false, restart?: (host: unknown, version: string) => Promise<Restart>) {
  const name = restart ? SSH_CODEX_SYNC_CHANNEL : channel;
  const routed: HostIpcEntry = restart ? { ...entry, channel: name, access: 'write' } : entry;
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-status-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const managed = path.join(profile, 'codex-home', 'auth.json');
  const system = path.join(root, '.codex', 'auth.json');
  const ssh = path.join(root, 'isolated');
  for (const dir of [profile, importSource, path.dirname(managed), path.dirname(system), ssh]) fs.mkdirSync(dir, { recursive: true });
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
    held: false, generation: 0, active: true, ready: true, hostKey: 1, calls: 0, inputs: 0, dials: 0,
    before: undefined as Hook | undefined, input: undefined as Hook | undefined,
    after: undefined as Hook | undefined, onReply: undefined as Hook | undefined,
    stdout: 'EXISTS 1700000000', fail: false, exitCode: 0, cliAuthPath: system, homedir: root,
    pushes: [] as string[],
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
  const db = new Database(path.join(dir, 'status.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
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
    const key = state.hostKey;
    return { fingerprint: String(key), assertCurrent: () => assert.equal(state.hostKey, key) };
  });
  const dial = () => { state.dials++; return unexpected(); };
  for (const method of ['connect', 'connectForCatalog', 'connectForExplicitAction'] as const)
    t.mock.method(pool, method, dial);
  t.mock.method(host, 'connect', dial);
  t.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    const push = opts.label === 'push codex auth';
    if (push) {
      assert.ok(command.startsWith('bash -c ') && !command.includes(inert));
      assert.equal(opts.timeoutMs, 15_000);
    } else {
      assert.equal(command, 'bash -l -s');
      assert.equal(opts.label, 'check codex auth');
      assert.equal(opts.timeoutMs, 10_000);
      assert.ok(typeof opts.input === 'string' && !opts.input.includes(inert));
    }
    assert.equal(opts.maxOutputBytes, 4096);
    await state.before?.();
    opts.beforeDispatch?.();
    state.calls++;
    await state.input?.();
    opts.beforeInput?.();
    state.inputs++;
    await state.after?.();
    if (state.fail) throw new Error(inert);
    if (push) state.pushes.push(opts.input as string);
    return { stdout: push ? 'OK\n' : state.stdout, stderr: inert, exitCode: state.exitCode, signal: null };
  });
  const admission = legacy ? { profile, assertCurrent: lease.assertCurrent } : lease;
  const ports = {
    profileDir: profile, homeDir: root, accountInfo: () => ({ homedir: state.homedir, cliAuthPath: state.cliAuthPath }),
    pool: () => pool, holdGeneration: () => state.generation, admission: () => admission,
    ...(restart ? { restart: () => restart } : {}),
  };
  const bind = createSshCodexStatus(ports);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID();
  const instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [routed], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [name](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      if (!restart) assert.throws(() => bind(SSH_CODEX_SYNC_CHANNEL, ctx, scope), /UNSUPPORTED_CAPABILITY/);
      assert.equal(bind('maker:remote-ssh:probe-agent', ctx, scope), null);
      const action = bind(name, ctx, scope)!;
      const result = await action(args[0]);
      await assert.rejects(action(args[0]));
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
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(routed), 'content-type': 'application/json',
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
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = opened.result;
    return {
      headers,
      call: (payload = { id: remoteHostId }, extra = {}) => post(name, { documentTicket, args: [payload] }, extra),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: documentTicket }),
    };
  }
  return { state, managed, system, client, pool, ports, window, controllers, config: configFiles.user, lease, host,
    hold() { state.generation++; state.held = true; } };
}

test('Codex status returns only metadata on the original native stream, never credential bytes', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  assert.deepEqual((await a.call()).result, { localExists: false, ...remote });
  fs.writeFileSync(f.managed, '');
  fs.writeFileSync(f.system, '');
  assert.deepEqual((await b.call()).result, { localExists: false, ...remote });
  fs.writeFileSync(f.system, inert);
  const rawRead = fs.promises.open;
  let opens = 0;
  t.mock.method(fs.promises, 'open', (...args: Parameters<typeof rawRead>) => {
    if (args[0] === f.system || args[0] === f.managed) opens++;
    return rawRead(...args);
  });
  assert.deepEqual((await a.call()).result, { localExists: true, ...remote });
  fs.writeFileSync(f.managed, inert);
  f.state.input = () => { fs.unlinkSync(f.system); };
  f.state.stdout = 'NOT_EXISTS';
  assert.deepEqual((await b.call()).result, { localExists: true, remoteExists: false, remoteMtime: null });
  assert.equal(opens, 0);
  assert.equal((await a.call(undefined, { 'x-cindy-model-connection': b.headers['x-cindy-model-connection'] })).status, 403);
  assert.notEqual((await b.call(undefined, { origin: 'https://untrusted.invalid' })).status, 200);
  assert.equal(f.state.calls, 4);
  assert.equal(f.state.inputs, 4);
  assert.equal(fs.readFileSync(f.managed, 'utf8'), inert);
});

test('a managed alias must still point at the original CLI file', async t => {
  const f = await fixture(t);
  const w = await f.window();
  fs.writeFileSync(f.system, inert);
  const alias = (target: string) => process.platform === 'win32'
    ? fs.linkSync(target, f.managed) : fs.symlinkSync(target, f.managed, 'file');
  alias(f.system);
  assert.deepEqual((await w.call()).result, { localExists: true, ...remote });
  f.state.before = () => { fs.unlinkSync(f.managed); alias(f.system); };
  assert.notEqual((await w.call()).status, 200);
  fs.unlinkSync(f.managed);
  fs.writeFileSync(f.system + '.other', inert);
  alias(f.system + '.other');
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.calls, 1);
});

test('offline hosts, foreign CLI homes and missing aliases do not open connections', async t => {
  const f = await fixture(t);
  const w = await f.window();
  f.state.ready = false;
  assert.equal((await w.call()).error?.code, 'SSH_NOT_CONNECTED');
  assert.equal((await w.call({ id: 'unknown' })).error?.code, 'SSH_NOT_CONNECTED');
  f.state.ready = true;
  f.state.homedir += '-other';
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.dials, 0);
  assert.equal(f.state.calls, 0);
});

test('failed inspection is not reported as absent and never exposes transport errors', async t => {
  const f = await fixture(t);
  const w = await f.window();
  f.state.exitCode = 1;
  assert.equal((await w.call()).error?.code, 'SSH_EXEC_FAILED');
  f.state.fail = true;
  const failed = await w.call();
  assert.equal(failed.error?.code, 'SSH_EXEC_FAILED');
  assert.ok(!JSON.stringify(failed).includes(inert));
  assert.equal(f.state.calls, 2);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const revoke: Record<string, (f: Fixture) => void> = {
  file: f => { fs.renameSync(f.system, f.system + '.old'); fs.writeFileSync(f.system, inert); },
  precedence: f => { fs.writeFileSync(f.managed, inert); },
  location: f => { f.state.cliAuthPath += '.other'; },
  profile: f => { f.ports.profileDir += '-other'; },
  pool: f => { f.ports.pool = () => ({ ...f.pool }); },
  key: f => { f.state.hostKey++; },
  config: f => { fs.appendFileSync(f.config, '\nHost changed\n'); },
  database: f => { setCurrentDbClient(f.client, 'A'); },
  account: () => { commitVolatileAppSession('cloud', 'B', true); },
  lease: f => { f.ports.admission = () => ({ ...f.lease }); },
  cutover: f => { f.state.active = false; },
  document: f => { f.controllers.retireDocuments(); },
  hold: f => { f.hold(); },
  generation: f => { f.state.generation++; },
};

for (const phase of ['before', 'input', 'onReply'] as const) {
  for (const [name, change] of Object.entries(revoke)) {
    if (phase === 'onReply' && (name === 'hold' || name === 'generation')) continue;
    if (phase === 'input' && !['file', 'hold', 'key'].includes(name)) continue;
    test('Codex status rejects ' + name + ' at ' + phase, async t => {
      const f = await fixture(t);
      const w = await f.window();
      fs.writeFileSync(f.system, inert);
      let entered = false;
      f.state[phase] = () => { change(f); entered = true; };
      const result = await w.call();
      assert.equal(entered, true);
      assert.notEqual(result.status, 200);
      assert.equal(result.result, undefined);
      assert.equal(f.state.calls, phase === 'before' ? 0 : 1);
      assert.equal(f.state.inputs, phase === 'onReply' ? 1 : 0);
    });
  }
}

test('navigation cancels a pending request on its own stream', async t => {
  const f = await fixture(t);
  const w = await f.window();
  let retired: number | undefined;
  f.state.before = async () => { retired = (await w.retire()).status; };
  assert.notEqual((await w.call()).status, 200);
  assert.equal(retired, 200);
  assert.equal(f.state.calls, 0);
});

test('only a completed read survives a hold on the same profile', async t => {
  const f = await fixture(t);
  const w = await f.window();
  f.state.after = f.hold;
  assert.deepEqual((await w.call()).result, { localExists: false, ...remote });
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.calls, 1);
});

test('old admission without a delivery guard keeps the strict hold check', async t => {
  const f = await fixture(t, true);
  const w = await f.window();
  f.state.after = f.hold;
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.inputs, 1);
});

function restarts(outcome: Restart = { ok: true }) {
  const hosts: unknown[] = [];
  const versions: string[] = [];
  return { hosts, versions, async restart(host: unknown, version: string) {
    hosts.push(host);
    versions.push(version);
    return outcome;
  } };
}

for (const outcome of [{ ok: true }, { ok: true, deferred: true }, { ok: false, reason: 'pkill_failed' }] as const) {
  test('Codex sync pushes the selected login over stdin and reports restart ' + JSON.stringify(outcome), async t => {
    const daemon = restarts(outcome);
    const f = await fixture(t, false, daemon.restart);
    const w = await f.window();
    fs.writeFileSync(f.system, inert);
    const result = await w.call();
    assert.equal(result.status, 200);
    assert.deepEqual(result.result, { ok: true, daemonRestart: outcome });
    assert.ok(!JSON.stringify(result).includes(inert));
    assert.deepEqual(f.state.pushes, [inert]);
    assert.deepEqual(daemon.hosts, [f.host]);
    assert.deepEqual(daemon.versions, [createHash('sha256').update(inert).digest('hex')]);
    assert.ok(!JSON.stringify(result).includes(daemon.versions[0]!));
  });
}

test('Codex sync without a local login neither pushes nor restarts', async t => {
  const daemon = restarts();
  const f = await fixture(t, false, daemon.restart);
  const w = await f.window();
  assert.equal((await w.call()).error?.code, 'SSH_AGENT_NOT_INSTALLED');
  assert.equal(f.state.calls, 0);
  assert.deepEqual(daemon.hosts, []);
});

test('a hold before the push refuses it while a hold after dispatch keeps the committed reply', async t => {
  const daemon = restarts();
  const f = await fixture(t, false, daemon.restart);
  const w = await f.window();
  fs.writeFileSync(f.system, inert);
  f.state.before = f.hold;
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.calls, 0);
  assert.deepEqual(daemon.hosts, []);

  const g = await fixture(t, false, daemon.restart);
  const v = await g.window();
  fs.writeFileSync(g.system, inert);
  g.state.after = g.hold;
  const committed = await v.call();
  assert.equal(committed.status, 200);
  assert.deepEqual(committed.result, { ok: true, daemonRestart: { ok: true } });
  assert.deepEqual(g.state.pushes, [inert]);
  assert.deepEqual(daemon.hosts, [g.host]);
});

test('a host key change before stdin write refuses the push cleanly and skips the restart', async t => {
  const daemon = restarts();
  const f = await fixture(t, false, daemon.restart);
  const w = await f.window();
  fs.writeFileSync(f.system, inert);
  f.state.input = () => { f.state.hostKey++; };
  const result = await w.call();
  assert.notEqual(result.status, 200);
  assert.notEqual(result.error?.code, 'RESULT_UNKNOWN');
  assert.equal(result.result, undefined);
  assert.equal(f.state.calls, 1);
  assert.equal(f.state.inputs, 0);
  assert.deepEqual(f.state.pushes, []);
  assert.deepEqual(daemon.hosts, []);
});

test('a hold or hold-generation change while opening the push channel refuses before writing credentials', async t => {
  for (const mutate of [
    (f: Awaited<ReturnType<typeof fixture>>) => f.hold(),
    (f: Awaited<ReturnType<typeof fixture>>) => { f.state.generation++; },
  ]) {
    const daemon = restarts();
    const f = await fixture(t, false, daemon.restart);
    const w = await f.window();
    fs.writeFileSync(f.system, inert);
    f.state.input = () => mutate(f);
    const result = await w.call();
    assert.notEqual(result.status, 200);
    assert.notEqual(result.error?.code, 'RESULT_UNKNOWN');
    assert.equal(result.result, undefined);
    assert.equal(f.state.calls, 1);
    assert.equal(f.state.inputs, 0);
    assert.deepEqual(f.state.pushes, []);
    assert.deepEqual(daemon.hosts, []);
  }
});

test('a channel-open transport error before stdin reports SSH_EXEC_FAILED without leaking, while post-input failure reports RESULT_UNKNOWN', async t => {
  const daemonOpen = restarts();
  const fOpen = await fixture(t, false, daemonOpen.restart);
  const wOpen = await fOpen.window();
  fs.writeFileSync(fOpen.system, inert);
  fOpen.state.input = () => { throw Object.assign(new Error(inert), { code: 'ECONNRESET' }); };
  const openRes = await wOpen.call();
  assert.notEqual(openRes.status, 200);
  assert.equal(openRes.error?.code, 'SSH_EXEC_FAILED');
  assert.ok(!JSON.stringify(openRes).includes(inert));
  assert.equal(fOpen.state.calls, 1);
  assert.equal(fOpen.state.inputs, 0);
  assert.deepEqual(fOpen.state.pushes, []);
  assert.deepEqual(daemonOpen.hosts, []);

  const daemonAfter = restarts();
  const fAfter = await fixture(t, false, daemonAfter.restart);
  const wAfter = await fAfter.window();
  fs.writeFileSync(fAfter.system, inert);
  fAfter.state.after = () => { fAfter.state.fail = true; };
  const afterRes = await wAfter.call();
  assert.notEqual(afterRes.status, 200);
  assert.equal(afterRes.error?.code, 'RESULT_UNKNOWN');
  assert.ok(!JSON.stringify(afterRes).includes(inert));
  assert.equal(fAfter.state.calls, 2);
  assert.equal(fAfter.state.inputs, 2);
  assert.deepEqual(daemonAfter.hosts, []);
});

test('a legacy admission without delivery guard still refuses a hold after stdin write', async t => {
  const daemon = restarts();
  const f = await fixture(t, true, daemon.restart);
  const w = await f.window();
  fs.writeFileSync(f.system, inert);
  f.state.after = f.hold;
  const result = await w.call();
  assert.notEqual(result.status, 200);
  assert.equal(f.state.inputs, 1);
  assert.deepEqual(daemon.hosts, []);
});

test('a replaced restart owner is refused before the push', async t => {
  const daemon = restarts();
  const f = await fixture(t, false, daemon.restart);
  const w = await f.window();
  fs.writeFileSync(f.system, inert);
  f.state.before = () => { f.ports.restart = () => restarts().restart; };
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.state.calls, 0);
  assert.deepEqual(daemon.hosts, []);
});
