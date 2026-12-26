import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { activeOwnerScopeKey, isAppSessionBoundaryPending, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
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
import { admitHostProfile } from '../handover-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createCompanionHomeRegistry } from '../../../../desktop/src/main/companion-cloud/homes.js';
import { cancelWorkspaceMove, workspaceMoveStatus } from '../../../../desktop/src/main/workspace-migration/service.js';
import { createWorkspaceJobOwner, type WorkspaceJobPorts } from './workspaceJobOwner.js';

const botId = 'local-buddy';
const [choose, schedule, restart, progress] = ['choose-target', 'schedule', 'restart', 'startup-progress']
  .map(key => 'local-db:bots:workspace-migration:' + key) as [string, string, string, string];
const entries = [choose, schedule, restart, progress].map((channel): HostIpcEntry => ({
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: channel === progress ? 'read' : 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
}));

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'workspace-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  for (const dir of [profile, importSource]) await fs.promises.mkdir(dir, { recursive: true });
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
    held: false, active: true, generation: 0, allowed: true, changed: false, foreign: false, busy: false,
    binds: 0, launches: 0, onBind: undefined as (() => void) | undefined, onReply: undefined as (() => void) | undefined,
    onLaunch: undefined as (() => void) | undefined,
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
  const db = new Database(path.join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  db.exec("CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, status TEXT); INSERT INTO bot_profiles VALUES ('local-buddy','active'), ('other','active')");
  const homes = createCompanionHomeRegistry();
  const parent = path.join(root, 'target');
  const source = path.join(dir, 'bots', botId, 'workspace');
  for (const folder of [parent, source, path.join(dir, 'bots', 'other', 'workspace')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(source, 'keep'), 'work');
  const unexpected = (): never => assert.fail('Unexpected push');
  const offline = new AbortController();
  const startup = { profile, scopeKey: activeOwnerScopeKey(), ownerId: 'A', generation: randomUUID() };
  const producer: NonNullable<ReturnType<NonNullable<WorkspaceJobPorts['startup']>>> = {
    ...startup, signal: offline.signal, async observe() { return { ...startup, progress: null }; },
  };
  const bound = new Set<string>();
  const ports: WorkspaceJobPorts = {
    profileDir: profile, lease: () => state.changed ? { ...lease } : lease,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => state.generation, assertWritable: lease.assertCurrent,
    },
    documentRole: id => id === first ? 'main' : 'secondary', homes: () => homes, canSchedule: () => state.allowed,
    async selectTargetParentDirectory({ registration, assertCurrent }) {
      assertCurrent();
      return { registration: state.foreign ? { ...registration } : registration, parent };
    },
    async bindMaintenance(receipt, action) {
      action.assertCurrent();
      assert.equal(receipt.pid, process.pid);
      assert.ok(receipt.processIdentity);
      assert.ok(receipt.processToken.startsWith('maintenance-v1:'));
      if (state.busy) throw new Error('Maintenance denied');
      state.binds++;
      bound.add(receipt.id);
      state.onBind?.();
    },
    relaunchDesktop(id, receipt, action) {
      action.assertCurrent();
      assert.equal(id, botId);
      assert.ok(bound.has(receipt.id));
      state.launches++;
      state.onLaunch?.();
    },
    startup: () => producer,
  };
  const jobs = createWorkspaceJobOwner(ports);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: Object.fromEntries(entries.map(({ channel }) => [channel, async (args: readonly unknown[], ctx: HostIpcHandlerContext) => {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const call = jobs.forCall(ctx, document);
      const input = args[0] as { botId: string; grantId: string; restartNow: boolean };
      const result = channel === choose ? await call.chooseTarget(input.botId)
        : channel === schedule ? await call.schedule(input)
        : channel === restart ? await call.restart(input.botId) : await call.startupProgress();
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
    jobs.close();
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
      document, stop: stream.stop,
      call: (key: string, input: object = {}) => post(key, { documentTicket: opened.result, args: [input] },
        { 'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === key)!) }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  const a = await window(), first = a.document, b = await window();
  async function grant() {
    const response = await a.call(choose, { botId });
    assert.equal(response.ok, true, JSON.stringify(response));
    const { preview } = response.result as { preview: { grantId: string; target: string } };
    assert.equal(path.dirname(preview.target), parent);
    return { botId, grantId: preview.grantId, restartNow: false };
  }
  return { a, b, grant, state, db, client, controllers, jobs, ports, homes, parent, source, offline, producer, startup, dir,
    status: () => workspaceMoveStatus(dir, botId), hold() { state.held = true; state.generation++; } };
}
test('original selection schedules once and only a pending receipt restarts Desktop', async t => {
  const f = await fixture(t);
  const input = await f.grant();
  const response = await f.a.call(schedule, { ...input, restartNow: true });
  assert.equal(response.ok, true, JSON.stringify(response));
  const result = response.result as { status: {phase: string}; relaunching: boolean };
  assert.equal(result.status.phase, 'pending');
  assert.equal(result.relaunching, true);
  assert.equal((await f.status()).phase, 'pending');
  assert.equal(f.state.binds, 1);
  assert.equal(f.state.launches, 1);
  const journal = path.join(f.dir, 'workspace-migrations');
  const files = fs.readdirSync(journal).filter(file => file.endsWith('.json'));
  assert.equal(files.length, 1);
  t.diagnostic('journal bytes=' + fs.readFileSync(path.join(journal, files[0]!)).length + ', result bytes=' + Buffer.byteLength(JSON.stringify(result)));
  assert.equal((await f.a.call(schedule, input)).ok, false);
  await cancelWorkspaceMove(f.dir, botId, () => assert.equal(f.state.active, true));
  assert.equal((await f.status()).phase, 'cancelled');
  assert.deepEqual((await f.a.call(restart, { botId })).result, { relaunching: false });
  assert.equal(f.state.launches, 1);
  assert.equal(fs.readFileSync(path.join(f.source, 'keep'), 'utf8'), 'work');
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = (globalThis as typeof globalThis & { [key: symbol]: { first: number[] } })[Symbol.for('cindy.testSlowFs')];
    assert.ok(slow?.first.some(ms => ms > 0));
    t.diagnostic('slow fs peak ms=' + Math.max(...slow.first));
  }
});
test('hold after journal rename keeps the receipt without launching', async t => {
  const f = await fixture(t);
  const input = await f.grant(), rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (String(args[1]).endsWith('.json')) f.hold();
  });
  const reply = await f.a.call(schedule, { ...input, restartNow: true });
  assert.ok(f.state.held && reply.ok);
  assert.equal((reply.result as { relaunching: boolean }).relaunching, false);
  assert.equal(f.state.launches, 0);
});
test('only the original registration and buddy can redeem the grant', async t => {
  const f = await fixture(t);
  f.state.foreign = true;
  assert.equal((await f.a.call(choose, { botId })).ok, false);
  f.state.foreign = false;
  const input = await f.grant();
  assert.equal((await f.b.call(schedule, input)).ok, false);
  assert.equal((await f.a.call(schedule, { ...input, botId: 'other' })).ok, false);
  assert.equal((await f.status()).phase, 'none');
  const results = await Promise.all([f.a.call(schedule, input), f.a.call(schedule, input)]);
  assert.equal(results.filter(x => x.ok).length, 1);
  assert.equal(f.state.binds, 1);
});
test('missing Desktop relaunch rejects restartNow before scheduling and rejects restart', async t => {
  const f = await fixture(t);
  delete f.ports.relaunchDesktop;
  const input = await f.grant();
  assert.equal((await f.a.call(schedule, { ...input, restartNow: true })).ok, false);
  assert.equal((await f.status()).phase, 'none');
  assert.equal((await f.a.call(schedule, input)).ok, true);
  assert.equal((await f.a.call(restart, { botId })).ok, false);
});
test('restart reads a managed pending receipt and delivers after hold', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.a.call(restart, { botId })).result, { relaunching: false });
  assert.equal((await f.a.call(schedule, await f.grant())).ok, true);
  f.state.allowed = false;
  assert.equal((await f.a.call(restart, { botId })).ok, false);
  f.state.allowed = true;
  f.homes.setPersistedShadows([botId]);
  assert.equal((await f.a.call(restart, { botId })).ok, false);
  f.homes.setPersistedShadows([]);
  f.state.onLaunch = f.hold;
  assert.deepEqual((await f.a.call(restart, { botId })).result, { relaunching: true });
  assert.equal(f.state.launches, 1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const invalid = {
  hold: (f: Fixture) => { f.state.held = true; },
  cycle: (f: Fixture) => { f.state.generation++; },
  lease: (f: Fixture) => { f.state.changed = true; },
  db: (f: Fixture) => setCurrentDbClient(f.client, 'A'),
  account: () => commitVolatileAppSession('cloud', 'B', true),
  retire: (f: Fixture) => f.controllers.retireDocuments(),
  close: (f: Fixture) => f.jobs.close(),
};
for (const [key, change] of Object.entries({
  ...invalid,
  physical: (f: Fixture) => { fs.renameSync(f.parent, f.parent + '-old'); fs.mkdirSync(f.parent); },
  remote: (f: Fixture) => f.homes.setPersistedShadows([botId]),
  deleted: (f: Fixture) => f.db.exec('DELETE FROM bot_profiles'),
  passive: (f: Fixture) => { f.state.allowed = false; },
  exclusive: (f: Fixture) => { f.state.busy = true; },
})) {
  test('no migration or restart after ' + key, async t => {
    const f = await fixture(t);
    const input = await f.grant();
    if (['physical', 'remote', 'deleted', 'passive', 'exclusive'].includes(key)) change(f);
    else f.state.onBind = () => change(f);
    assert.equal((await f.a.call(schedule, { ...input, restartNow: true })).ok, false);
    assert.equal((await f.status()).phase, 'none');
    assert.equal(f.state.launches, 0);
  });
}
for (const [key, change] of Object.entries(invalid)) {
  test('final receipt on ' + key, async t => {
    const f = await fixture(t);
    const input = await f.grant();
    f.state.onReply = () => change(f);
    assert.equal((await f.a.call(schedule, input)).ok, ['hold', 'cycle'].includes(key));
    assert.equal((await f.status()).phase, 'pending');
    assert.equal(f.state.binds, 1);
    assert.equal(f.state.launches, 0);
  });
}
test('startup rejects unavailable, wrong generation, malformed and disconnected producers', async t => {
  const f = await fixture(t);
  const read = () => f.a.call(progress);
  delete f.ports.startup;
  assert.equal((await read()).ok, false);
  f.ports.startup = () => f.producer;
  const empty = await read();
  assert.equal(empty.ok, true);
  assert.equal(empty.result, null);
  for (const k of ['profile', 'scopeKey', 'generation', 'ownerId']) {
    f.producer.observe = async () => ({ ...f.startup, [k]: 'wrong', progress: null });
    assert.equal((await read()).ok, false);
  }
  f.producer.observe = async () => { throw new Error('producer offline'); };
  assert.equal((await read()).ok, false);
  f.producer.observe = async () => ({ ...f.startup, progress: {} as never });
  assert.equal((await read()).ok, false);
  f.producer.observe = async () => ({ ...f.startup, progress: null });
  f.state.onReply = () => f.offline.abort();
  assert.equal((await read()).ok, false);
});
test('independent startup process publishes real progress without authorizing restart', async t => {
  const f = await fixture(t);
  const module = new URL('../../../../desktop/src/main/workspace-migration/startupState.ts', import.meta.url);
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', [
    'import { beginWorkspaceMigrationStartupProgress as begin, getWorkspaceMigrationStartupProgress as get } from ' + JSON.stringify(module.href),
    'const dir = process.env.JOB_DIR, job = begin("job", 1, Date.now, dir)',
    'process.on("message", value => {',
    '  if (value < 0) job.finish()',
    '  else job.update({ phase: value === 100 ? "cleaning" : "copying", progress: value })',
    '  process.send(get(dir))',
    '})',
  ].join('\n')], { env: { ...process.env, JOB_DIR: f.dir }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.after(() => { child.kill(); });
  let value = 40;
  f.producer.observe = async signal => {
    const reply = once(child, 'message', { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    child.send(value);
    const [snapshot] = await reply;
    return { ...f.startup, progress: snapshot };
  };
  for (value of [40, 100, -1]) {
    const reply = await f.a.call(progress);
    assert.equal(reply.ok, true);
    if (value < 0) assert.equal(reply.result, null);
    else assert.equal((reply.result as { progress: number }).progress, value);
    assert.deepEqual((await f.a.call(restart, { botId })).result, { relaunching: false });
  }
  assert.equal(f.state.launches, 0);
});
