import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { channel } from 'node:diagnostics_channel';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, hostIpcPath, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { dbSlimmingRequestPath } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import type { DatabaseScanExecutor } from './databaseScanOwnerCore.js';
import { createHostDatabaseScan, createHostDatabaseScanOwner } from '../../assembly/database-scan.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { ownerDatabasePath } from '../../profile-path.mjs';
import { readDbSlimmingScan } from '../../../../desktop/src/main/localDb/dbSlimmingScan.js';
import { beginDbSlimmingStartupProgress, cancelDbSlimmingStartupProgress, getDbSlimmingStartupProgress } from '../../../../desktop/src/main/localDb/dbSlimmingStartupState.js';
import { readDbSlimmingRequest } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { runHostDatabaseScan } from './databaseScanCore.js';
import { createDatabaseScanGrants } from './databaseScanGrants.js';

type Ports = Parameters<typeof createDatabaseScanGrants>[0];
const entry: HostIpcEntry = {
  channel: 'maintenance-test:grants', audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const defaults = { archiveAgeMonths: 1, includeActiveTasks: false };

async function fixture(t: TestContext, missing = false, isolated = false, managed: boolean | 'startup' = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'scan-grant-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
      assert.ok(sample.first.some((ms: number) => ms > 0));
      t.diagnostic('fs seed=' + sample.seed + ' delays-ms=' + sample.first.slice(0, 8).join(','));
    }
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  configureUserDataDir(profile);
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const state = { owner: { dataOwnerId: 'A', ownerGeneration: 1 }, boundary: false, hold: 0, held: false,
    queries: 0, cancels: 0, consent: true, online: true, confirms: [] as string[], restarts: [] as string[],
    beforeCommit: () => {}, beforeReply: () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.push(occupancy.release);
  const lease = occupancy.admission; assert.ok(lease);
  const db = new Database(ownerDatabasePath(profile, 'A'));
  cleanup.push(() => { if (db.open) db.close(); });
  db.exec(`CREATE TABLE sessions(id TEXT, status TEXT, updated_at INTEGER);
    CREATE TABLE messages(id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT);
    INSERT INTO sessions VALUES ('s','archived',0),('d','deleted',0),('a','active',0),('f','active',9000000000000);
    INSERT INTO messages(id,session_id,client_id,role,content) SELECT id,id,id,'user','测试' FROM sessions;`);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const swap = () => {
    const other = new Database(path.join(profile, 'successor.db'));
    cleanup.push(() => other.close());
    setCurrentDbClient(createDbClientForHandle({ db: other, drizzle: drizzle(other, { schema }) }), 'A');
  };
  cleanup.push(() => clearCurrentDbClient());
  const readOwnerStamp = () => state.owner;
  const controllers = createHostConfirmations({ current: () => !state.boundary });
  cleanup.push(controllers.close);
  const authority = { readOwnerStamp, isOwnerBoundaryPending: () => state.boundary, profileHoldGeneration: () => state.hold,
    assertWritable: () => lease.assertCurrent() };
  const retirement = new AbortController();
  const origin = { processInstance: randomUUID(), generation: 1, ownerId: 'A', jobId: randomUUID() };
  const live = { ...origin };
  const job = beginDbSlimmingStartupProgress({ version: 1, id: origin.jobId, ownerId: 'A', phase: 'scheduled',
    createdAt: 1, scannedAt: 1, archivedBeforeMs: 1, archiveAgeMonths: 1, deletedTaskCount: 1, archivedTaskCount: 1,
    messageCount: 2, beforeBytes: 128, backupEnabled: false });
  cleanup.push(job.finish);
  const port: Ports['startup'] = {
    origin,
    current: () => state.online ? { ...live, jobId: getDbSlimmingStartupProgress() ? live.jobId : null } : null,
    async cancel(target, beforeCommit) {
      await state.beforeCommit();
      beforeCommit();
      assert.deepEqual(target, origin);
      state.cancels++;
      return cancelDbSlimmingStartupProgress(target.ownerId);
    },
  };
  const retired = Promise.withResolvers<void>();
  const shared = { authority, admission: () => lease, ownerLeaseRetired: retirement.signal,
    startup: missing ? undefined : port, canSchedule: () => true,
    relaunch(id: string) { state.restarts.push(id); },
  };
  if (managed === true) job.finish();
  const control = { exclusive: '', count: 0, stopped: 0, backup: importSource, guard: () => {},
    stop: async () => {}, afterRestart: () => {} };
  const executor: DatabaseScanExecutor = {
    current: () => ({ ...live, profile, ownerGeneration: 1, jobId: getDbSlimmingStartupProgress() ? live.jobId : null }),
    async drainPrevious(ask, signal, check) {
      control.count++;
      await state.beforeCommit();
      signal.throwIfAborted();
      check();
      control.exclusive = ask.nonce;
      return { ...ask, stopped: true, drained: true };
    },
    assertExclusive(ask) {
      assert.equal(control.exclusive, ask.nonce);
      control.guard();
    },
    async selectDirectory(ask, scope) {
      const handle = openMaintenanceDirectory(control.backup);
      handle.close();
      return { ...ask, registration: scope.registration, directory: { path: control.backup, identity: handle.identity } };
    },
    async cancel(ask, signal, check) {
      await state.beforeCommit();
      signal.throwIfAborted();
      check();
      state.cancels++;
      return { ...ask, cancelled: cancelDbSlimmingStartupProgress(ask.ownerId) };
    },
    async status(ask) { return { ...ask, status: state.restarts.includes(ask.id) ? 'accepted' : 'absent' }; },
    async relaunch(ask, signal, check) {
      signal.throwIfAborted();
      check();
      shared.relaunch(ask.id);
      control.afterRestart();
      return { ...ask, status: 'accepted' };
    },
    async stopAndDrain(ask) {
      await control.stop();
      control.stopped++;
      control.exclusive = '';
      return { ...ask, stopped: true, drained: true };
    },
  };
  if (managed === 'startup' && missing) clearCurrentDbClient();
  const build = () => createHostDatabaseScanOwner({ authority, admission: () => lease, ownerLeaseRetired: retirement.signal,
    executor: () => state.online ? executor : null, confirmations: controllers, translate: key => key });
  const service = managed ? build() : isolated ? createHostDatabaseScan({ ...shared, confirmations: controllers, translate: key => key })
    : createDatabaseScanGrants({
      ...shared,
      async scanDatabase(input) {
        state.queries++;
        const row = readDbSlimmingScan(input);
        await state.beforeCommit();
        return row;
      },
      captureDocument(...args) {
        const scope = controllers.captureDocument(...args);
        if (scope) scope.registration.signal.addEventListener('abort', () => retired.resolve(), { once: true });
        return scope;
      },
      async confirm(registration) {
        state.confirms.push(registration.document);
        await state.beforeCommit();
        return state.consent;
      },
    });
  cleanup.push(service.drain);
  const windows = new Map<string, (id: string, answer: boolean) => boolean>();
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries: [entry], readOwnerStamp, assertWritable: authority.assertWritable,
    bindings: { [entry.channel]: async ([input], ctx) => {
      const { action, params } = input as { action: string; params: never };
      const result = action === 'scan' ? await service.scan(params, ctx)
        : action === 'choose' ? await service.chooseBackupDirectory(ctx)
        : action === 'schedule' ? await service.schedule(params, ctx) : await service.cancelStartup(ctx);
      await state.beforeReply();
      return result;
    } },
  });
  type Connect = Parameters<typeof controllers.connect>;
  const server = createHostServer({ instanceId, token, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => !state.boundary,
    connectController(caller: Connect[0], send: Connect[1]) {
      const connection = controllers.connect(caller, send);
      const owner = readOwnerStamp();
      return Object.assign(() => connection(), {
        registerDocument(id: string, deliver: Connect[1]) {
          const handle = connection.registerDocument(id, owner, deliver);
          if (handle) windows.set(id, (key, answer) => handle.resolve('confirm', key, answer));
          return handle;
        },
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function open(document = randomUUID()) {
    const owner = readOwnerStamp(), stream = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const prompt = Promise.withResolvers<{ requestId: string; body: string; danger: boolean; document: string }>();
    const events = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(status) { if (status.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent(event) {
        if (event.type === 'plugin_push' && event.channel === 'ghosts:confirm-request')
          prompt.resolve(event.payload as Parameters<typeof prompt.resolve>[0]);
      },
    });
    cleanup.push(events.stop);
    await ready.promise;
    async function post(key: string, body: object, extra: Record<string, string> = {}) {
      const response = await fetch(url + hostIpcPath(key), { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': document,
          'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...extra }, body: JSON.stringify({ owner, ...body }) });
      return { status: response.status, body: await response.json() };
    }
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    const call = (action: string, params?: unknown, documentTicket = ticket) =>
      post(entry.channel, { args: [{ action, params }], documentTicket });
    return { document, ticket, stop: events.stop, call, prompt: prompt.promise,
      answer: (id: string, answer: boolean) => windows.get(document)!(id, answer),
      scan: (params: unknown = defaults) => call('scan', params),
      backup: (scanId: string, backupDirectoryGrantId?: string) =>
        call('schedule', { scanId, backupEnabled: true, backupDirectoryGrantId }),
      schedule: (scanId: string) => call('schedule', { scanId, backupEnabled: false }),
      cancel: () => call('cancel'),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  const a = await open(), b = await open();
  function change(reason: string, notify = false) {
    if (notify && ['owner', 'epoch', 'release'].includes(reason)) retirement.abort();
    switch (reason) {
      case 'owner': state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
      case 'epoch': state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
      case 'release': occupancy.release(); break;
      case 'hold': state.held = true; state.hold++; break;
      case 'generation': state.hold++; break;
      case 'db': setCurrentDbClient(client, 'A'); break;
      case 'swap': swap(); break;
      case 'retire': retirement.abort(); break;
      case 'close': service.close(); break;
      case 'navigation': return a.retire();
      default: throw Error('change');
    }
  }
  return { a, b, open, build, profile, control, executor, state, change, live, job, service, retired, db, client, marker: () => readDbSlimmingRequest(profile) };
}

test('real SQL and original document consume exactly once and persist the original scan', async t => {
  const f = await fixture(t);
  const reply = await f.a.scan();
  const scan = reply.body.result;
  assert.equal(reply.status, 200);
  assert.deepEqual([scan.deletedTaskCount, scan.archivedTaskCount, scan.activeTaskCount, scan.messageCount, scan.estimatedMessageBytes], [1, 1, 0, 2, 24]);
  assert.ok(scan.databaseBytes > 0);
  const id = scan.scanId;
  assert.equal((await f.b.call('schedule', { scanId: id, backupEnabled: true }, f.a.ticket)).status, 403);
  assert.notEqual((await f.b.schedule(id)).status, 200);
  assert.equal(f.service.pendingGrants, 1);
  const scheduled = await f.a.schedule(id);
  assert.deepEqual(scheduled.body.result, { scheduled: true });
  assert.equal(f.marker()?.id, id);
  assert.equal(f.marker()?.messageCount, 2);
  assert.deepEqual(f.state.restarts, [id]);
  assert.deepEqual(f.state.confirms, [f.a.document]);
  assert.notEqual((await f.a.schedule(id)).status, 200);
  assert.equal(f.service.pendingGrants, 0);
  assert.equal(f.state.queries, 1);
});

test('age and active options are validated before SQL', async t => {
  const f = await fixture(t);
  for (const archiveAgeMonths of [0, 2, 7, '1', null, false])
    assert.equal((await f.a.scan({ archiveAgeMonths })).status, 400);
  for (const includeActiveTasks of [0, 1, 'true', null, {}])
    assert.equal((await f.a.scan({ ...defaults, includeActiveTasks })).status, 400);
  assert.equal(f.state.queries, 0);
  assert.equal(f.service.pendingGrants, 0);
  for (const archiveAgeMonths of ['7-days', 1, 3, 6]) {
    const reply = await f.a.scan({ archiveAgeMonths, includeActiveTasks: true });
    assert.equal(reply.body.result.activeTaskCount, 1);
    assert.equal(reply.body.result.messageCount, 3);
  }
});

test('declined and concurrent confirmations cannot reuse the same scan', async t => {
  const f = await fixture(t);
  const scanId = (await f.a.scan()).body.result.scanId;
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.state.beforeCommit = () => { started.resolve(); return finish.promise; };
  f.state.consent = false;
  const scheduling = f.a.schedule(scanId);
  await started.promise;
  try { assert.notEqual((await f.a.schedule(scanId)).status, 200); }
  finally { finish.resolve(); }
  assert.deepEqual((await scheduling).body.result, { scheduled: false });
  assert.notEqual((await f.a.schedule(scanId)).status, 200);
  assert.equal(f.state.confirms.length, 1);
  assert.equal(f.marker(), null);
});

test('an expired scan cannot open confirmation or create a marker', async t => {
  const f = await fixture(t);
  const id = (await f.a.scan()).body.result.scanId;
  const future = Date.now() + 1800001;
  const clock = t.mock.method(Date, 'now', () => future);
  try { assert.notEqual((await f.a.schedule(id)).status, 200); }
  finally { clock.mock.restore(); }
  assert.deepEqual(f.state.confirms, []);
  assert.equal(f.marker(), null);
});

test('stream retirement removes only its grants and the same document string grants no access', async t => {
  const f = await fixture(t);
  const scan = (await f.a.scan()).body.result;
  await f.b.scan();
  assert.equal(f.service.pendingGrants, 2);
  f.a.stop();
  await f.retired.promise;
  assert.equal(f.service.pendingGrants, 1);
  const next = await f.open(f.a.document);
  assert.notEqual((await next.schedule(scan.scanId)).status, 200);
  f.service.close();
  assert.equal(f.service.pendingGrants, 0);
  assert.notEqual((await f.b.scan()).status, 200);
});

for (const reason of ['db', 'swap', 'owner', 'epoch', 'release', 'retire', 'navigation', 'close']) {
  test('outstanding scan invalidated on ' + reason, async t => {
    const f = await fixture(t);
    const id = (await f.a.scan()).body.result.scanId;
    await f.change(reason, true);
    assert.equal(f.service.pendingGrants, 0);
    assert.notEqual((await f.a.schedule(id)).status, 200);
    assert.equal(f.service.pendingGrants, 0);
    assert.equal(f.marker(), null);
  });
}

for (const absent of [true, false]) {
  test('unavailable startup rejects ' + (absent ? 'missing' : 'offline'), async t => {
    const f = await fixture(t, absent);
    f.state.online = false;
    const response = await f.a.cancel();
    assert.equal(response.status, 501);
    assert.equal(response.body.error.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(f.state.cancels, 0);
  });
}

test('original process distinguishes active cancellation from an idle job', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.a.cancel()).body.result, { cancelled: true });
  assert.ok(f.job.signal.aborted);
  f.job.finish();
  assert.deepEqual((await f.b.cancel()).body.result, { cancelled: false });
  assert.equal(f.state.cancels, 1);
});

for (const key of ['ownerId', 'processInstance', 'generation', 'jobId'] as const) {
  test('original job rechecked before cancellation for ' + key, async t => {
    const f = await fixture(t);
    f.state.beforeCommit = () => {
      if (key === 'generation') f.live.generation++;
      else f.live[key] = randomUUID();
    };
    assert.notEqual((await f.a.cancel()).status, 200);
    assert.equal(f.state.cancels, 0);
    assert.equal(f.job.signal.aborted, false);
  });
}

for (const action of ['scan', 'cancel', 'schedule'] as const) {
  for (const reason of ['hold', 'generation', 'db', 'owner', 'release', 'navigation']) {
    test(action + ' blocked before commit by ' + reason, async t => {
      const f = await fixture(t);
      const id = action === 'schedule' ? (await f.a.scan()).body.result.scanId : '';
      f.state.beforeCommit = () => f.change(reason);
      const reply = action === 'schedule' ? await f.a.schedule(id) : await f.a[action]();
      assert.notEqual(reply.status, 200);
      assert.equal(f.service.pendingGrants, 0);
      assert.equal(f.state.cancels, 0);
      assert.deepEqual(f.state.restarts, []);
      assert.equal(f.marker(), null);
    });
  }
  for (const reason of ['hold', 'swap', 'release', 'owner', 'navigation']) {
    test(action + ' delivery after ' + reason, async t => {
      const f = await fixture(t);
      const id = action === 'schedule' ? (await f.a.scan()).body.result.scanId : '';
      f.state.beforeReply = () => f.change(reason);
      const reply = action === 'schedule' ? await f.a.schedule(id) : await f.a[action]();
      assert.equal(reply.status === 200, reason === 'hold');
      assert.equal(f.state.queries, action === 'cancel' ? 0 : 1);
      assert.equal(f.state.cancels, action === 'cancel' ? 1 : 0);
      assert.equal(f.job.signal.aborted, action === 'cancel');
      if (action === 'schedule') assert.deepEqual(f.state.restarts, [id]);
      if (reason === 'hold') assert.ok(reply.body.result.scanId || reply.body.result.cancelled || reply.body.result.scheduled);
    });
  }
}

test('the second window retains independent scans across retirement of the first', async t => {
  const f = await fixture(t);
  const [left, right] = await Promise.all([f.a.scan(), f.b.scan({ ...defaults, includeActiveTasks: true })]);
  assert.equal(f.service.pendingGrants, 2);
  await f.a.retire();
  assert.equal(f.service.pendingGrants, 1);
  assert.notEqual((await f.b.schedule(left.body.result.scanId)).status, 200);
  assert.equal((await f.b.schedule(right.body.result.scanId)).body.result.scheduled, true);
  assert.equal(f.marker()?.activeTaskCount, 1);
  assert.deepEqual(f.state.confirms, [f.b.document]);
});

test('a new job already present before dispatch cannot receive the original request', async t => {
  const f = await fixture(t);
  f.live.jobId = randomUUID();
  let dispatched = false;
  f.state.beforeCommit = () => { dispatched = true; };
  assert.notEqual((await f.a.cancel()).status, 200);
  assert.equal(dispatched, false);
  assert.equal(f.job.signal.aborted, false);
});

test('isolated reader sees committed WAL data only, then the issuing window confirms one marker', { timeout: 20000 }, async t => {
  const f = await fixture(t, false, true);
  f.db.pragma('journal_mode = WAL');
  f.db.exec("INSERT INTO messages SELECT 'w','s','w','user','abc',NULL,NULL,NULL; BEGIN; DELETE FROM messages");
  const before = fs.readFileSync(f.db.name);
  assert.equal((await f.a.scan({ ...defaults, dbFilePath: f.db.name })).status, 400);
  const reply = await f.a.scan({ ...defaults, includeActiveTasks: true });
  assert.equal(reply.status, 200);
  assert.deepEqual(fs.readFileSync(f.db.name), before);
  f.db.exec('ROLLBACK');
  const scan = reply.body.result;
  assert.deepEqual([scan.messageCount, scan.estimatedMessageBytes, scan.activeTaskCount], [4, 45, 1]);
  const id = scan.scanId;
  assert.notEqual((await f.b.schedule(id)).status, 200);
  assert.equal((await f.a.call('schedule', { scanId: id, backupEnabled: true, backupDirectory: f.db.name })).status, 400);
  const scheduling = f.a.schedule(id);
  const prompt = await f.a.prompt;
  assert.equal(prompt.document, f.a.document);
  assert.equal(prompt.danger, true);
  assert.match(prompt.body, /IncludeActiveConfirmDescription/);
  assert.match(prompt.body, /ConfirmDescriptionWithoutBackup/);
  assert.equal(f.b.answer(prompt.requestId, true), false);
  assert.notEqual((await f.a.schedule(id)).status, 200);
  assert.equal(f.marker(), null);
  f.state.beforeReply = () => f.change('hold');
  assert.equal(f.a.answer(prompt.requestId, true), true);
  assert.equal((await scheduling).body.result.scheduled, true);
  f.state.held = false;
  f.state.beforeReply = () => {};
  assert.equal(f.a.answer(prompt.requestId, true), false);
  assert.notEqual((await f.a.schedule(id)).status, 200);
  assert.deepEqual(f.state.restarts, [id]);
  assert.equal(f.marker()?.messageCount, 4);
  assert.equal(f.marker()?.id, id);
});

test('draining interrupts outstanding original window confirmation before publishing', { timeout: 20000 }, async t => {
  const f = await fixture(t, false, true);
  const id = (await f.a.scan()).body.result.scanId;
  const scheduling = f.a.schedule(id);
  const prompt = await f.a.prompt;
  await f.service.drain();
  assert.equal(f.a.answer(prompt.requestId, true), false);
  assert.notEqual((await scheduling).status, 200);
  assert.equal(f.marker(), null);
  assert.deepEqual(f.state.restarts, []);
});

test('a changed file identity cannot use the original read grant', async t => {
  const f = await fixture(t, false, true);
  const id = (await f.a.scan()).body.result.scanId;
  const file = f.db.name;
  f.db.close();
  fs.renameSync(file, file + '.prior');
  const successor = new Database(file);
  successor.close();
  assert.notEqual((await f.a.schedule(id)).status, 200);
  assert.equal(f.service.pendingGrants, 0);
  assert.equal(f.marker(), null);
  assert.deepEqual(f.state.restarts, []);
});

test('SQLite corruption reaches the original client and a missing schema does not poison it', async t => {
  const f = await fixture(t, false, true);
  f.db.exec('ALTER TABLE messages RENAME TO saved');
  assert.notEqual((await f.a.scan()).status, 200);
  assert.ok(!f.client.corruptionError);
  f.db.exec('ALTER TABLE saved RENAME TO messages');
  const page = f.db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='messages'").pluck().get() as number;
  const size = f.db.pragma('page_size', { simple: true }) as number;
  assert.ok(page > 1 && size > 0);
  const fd = fs.openSync(f.db.name, 'r+');
  try { fs.writeSync(fd, Buffer.alloc(1), 0, 1, (page - 1) * size); }
  finally { fs.closeSync(fd); }
  assert.notEqual((await f.a.scan()).status, 200);
  assert.ok(f.client.corruptionError);
  assert.equal(f.service.pendingGrants, 0);
});

for (const reason of ['navigation', 'disconnect', 'owner', 'swap', 'retire', 'close', 'hold', 'generation', 'release']) {
  test('slow SQL does not block other Host requests and drains on ' + reason, { timeout: 20000 }, async t => {
    const f = await fixture(t, false, true);
    f.db.exec(`ALTER TABLE messages RENAME TO saved;
      CREATE VIEW messages AS WITH RECURSIVE seq(n) AS
        (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 100000000)
        SELECT saved.* FROM saved CROSS JOIN seq;`);
    const reading = Promise.withResolvers<void>();
    const events: string[] = [];
    const phases = channel('cindy.host.database-scan');
    const observe = (message: unknown) => {
      const { phase } = message as { phase: string };
      events.push(phase);
      if (phase === 'reading') reading.resolve();
    };
    phases.subscribe(observe);
    t.after(() => { phases.unsubscribe(observe); });
    const scan = f.a.scan();
    try {
      await Promise.race([reading.promise, scan.then(() => assert.fail('scan ended before reading'))]);
      const started = performance.now();
      assert.equal((await f.b.cancel()).body.result.cancelled, true);
      assert.equal(f.job.signal.aborted, true);
      assert.notEqual((await f.b.scan()).status, 200);
      assert.deepEqual(events, ['reading']);
      t.diagnostic('parallel cancel and busy check ms=' + (performance.now() - started).toFixed(1));
      if (reason === 'disconnect') f.a.stop();
      else if (reason === 'close') await f.service.drain();
      else await f.change(reason);
      assert.notEqual((await scan).status, 200);
      assert.deepEqual(events, ['reading', 'closed']);
      assert.equal(f.service.pendingGrants, 0);
      assert.equal(f.marker(), null);
      assert.ok(!f.client.corruptionError);
    } finally { await f.service.drain(); }
  });
}

test('managed maintenance keeps the lease exclusive through retirement and drain', async t => {
  const f = await fixture(t, false, true, true);
  assert.throws(f.build);
  f.service.close();
  assert.throws(f.build);
  await f.service.drain();
  await f.build().drain();
});

test('managed schedule admits one original window only after prior writer drain', async t => {
  const f = await fixture(t, false, true, true);
  const a = await f.a.scan(), b = await f.b.scan();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.state.beforeCommit = () => { entered.resolve(); return resume.promise; };
  const pending = f.a.schedule(a.body.result.scanId);
  const prompt = await f.a.prompt;
  assert.equal(f.b.answer(prompt.requestId, true), false);
  assert.equal(f.control.count, 0);
  assert.equal(f.a.answer(prompt.requestId, true), true);
  await entered.promise;
  try {
    assert.notEqual((await f.b.backup(b.body.result.scanId)).status, 200);
    assert.equal(f.marker(), null);
    assert.equal(f.control.count, 1);
  } finally { resume.resolve(); }
  assert.equal((await pending).body.result.scheduled, true);
  assert.deepEqual(f.state.restarts, [a.body.result.scanId]);
  assert.notEqual((await f.b.backup(b.body.result.scanId)).status, 200);
});

test('managed interrupted relaunch reconciles the same file without reissuing a restart', async t => {
  const f = await fixture(t, false, true, true);
  const id = (await f.a.scan()).body.result.scanId;
  const grant = (await f.a.call('choose')).body.result.grantId;
  f.control.afterRestart = () => { throw Error('reply lost'); };
  assert.notEqual((await f.a.backup(id, grant)).status, 200);
  assert.equal(f.marker()?.backupDirectory, f.control.backup);
  const path = dbSlimmingRequestPath(f.profile);
  const original = fs.statSync(path, { bigint: true });
  assert.notEqual((await f.a.backup(id)).status, 200);
  await f.b.scan();
  assert.notEqual((await f.b.backup(id, grant)).status, 200);
  assert.equal((await f.a.backup(id, grant)).body.result.scheduled, true);
  assert.deepEqual(f.state.restarts, [id]);
  assert.equal(fs.statSync(path, { bigint: true }).ino, original.ino);
  const status = f.executor.status;
  f.executor.status = async ask => ({ ...ask, status: 'absent' });
  assert.notEqual((await f.a.backup(id, grant)).status, 200);
  assert.deepEqual(f.state.restarts, [id]);
  f.executor.status = status;
  fs.renameSync(path, path + '.old');
  fs.copyFileSync(path + '.old', path);
  assert.notEqual((await f.a.backup(id, grant)).status, 200);
});

test('managed retirement waits for the in-flight writer and authenticated release', async t => {
  const f = await fixture(t, false, true, true);
  const id = (await f.a.scan()).body.result.scanId;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.state.beforeCommit = () => { entered.resolve(); return resume.promise; };
  const pending = f.a.backup(id);
  await entered.promise;
  const stop = f.executor.stopAndDrain;
  f.executor.stopAndDrain = async ask => ({ ...await stop(ask), writer: 'wrong' });
  const drained = assert.rejects(f.service.drain());
  assert.throws(f.build);
  assert.equal(f.control.stopped, 0);
  resume.resolve();
  assert.notEqual((await pending).status, 200);
  await drained;
  assert.equal(f.marker(), null);
  assert.throws(f.build);
  f.executor.stopAndDrain = stop;
  await Promise.all([f.service.drain(), f.service.drain()]);
  assert.equal(f.control.stopped, 2);
  await f.build().drain();
});

for (const reason of ['offline', 'hold', 'owner', 'generation', 'navigation', 'directory', 'process', 'receipt', 'exclusive']) {
  test('managed before publication refuses ' + reason, async t => {
    const f = await fixture(t, false, true, true);
    const id = (await f.a.scan()).body.result.scanId;
    const grant = (await f.a.call('choose')).body.result.grantId;
    if (reason === 'receipt') {
      const drain = f.executor.drainPrevious;
      f.executor.drainPrevious = async (...args) => ({ ...await drain(...args), nonce: 'stale' });
    } else if (reason === 'exclusive') {
      f.control.guard = () => { throw Error('lost writer'); };
    } else if (reason === 'hold') {
      f.control.guard = () => {
        if (fs.readdirSync(f.profile).some(name => name.endsWith('.tmp'))) f.change('hold');
      };
    } else {
      f.state.beforeCommit = () => {
        if (reason === 'offline') f.state.online = false;
        else if (reason === 'process') f.live.generation++;
        else if (reason === 'directory') {
          fs.renameSync(f.control.backup, f.control.backup + '-old');
          fs.mkdirSync(f.control.backup);
        } else return f.change(reason);
      };
    }
    assert.notEqual((await f.a.backup(id, grant)).status, 200);
    if (reason === 'hold') assert.equal(f.state.held, true);
    assert.equal(f.marker(), null);
    assert.deepEqual(f.state.restarts, []);
  });
}

test('managed startup cancellation targets the original job once and accepts a committed hold', async t => {
  const f = await fixture(t, true, true, 'startup');
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.state.beforeCommit = () => { entered.resolve(); return resume.promise; };
  const first = f.a.cancel();
  await entered.promise;
  try { assert.notEqual((await f.b.cancel()).status, 200); }
  finally { resume.resolve(); }
  f.state.beforeReply = () => f.change('hold');
  assert.equal((await first).body.result.cancelled, true);
  assert.equal(f.job.signal.aborted, true);
  assert.equal(f.state.cancels, 1);
  assert.equal(f.control.count, 0);
});

test('managed cancellation refuses a receipt from a different startup job', async t => {
  const f = await fixture(t, false, true, 'startup');
  const cancel = f.executor.cancel;
  f.executor.cancel = async (...args) => ({ ...await cancel(...args), jobId: randomUUID() });
  assert.notEqual((await f.a.cancel()).status, 200);
  assert.equal(f.job.signal.aborted, true);
});

test('managed original process unavailable never falls back to a local cancel or relaunch', async t => {
  const f = await fixture(t, false, true, 'startup');
  f.state.online = false;
  assert.notEqual((await f.a.cancel()).status, 200);
  assert.equal(f.job.signal.aborted, false);
  await f.service.drain();
  assert.throws(f.build);
});

for (const reason of ['hold', 'epoch', 'owner', 'release', 'db']) {
  test('managed committed schedule delivery after ' + reason, async t => {
    const f = await fixture(t, false, true, true);
    const id = (await f.a.scan()).body.result.scanId;
    f.control.afterRestart = () => f.change(reason);
    const result = await f.a.backup(id);
    assert.equal(result.status === 200, reason === 'hold');
    assert.equal(f.marker()?.id, id);
    assert.deepEqual(f.state.restarts, [id]);
  });
}

test('managed wrong directory identity cannot mint a grant and another window cannot use one', async t => {
  const f = await fixture(t, false, true, true);
  const picker = f.executor.selectDirectory;
  f.executor.selectDirectory = async (...args) => ({ ...await picker(...args),
    directory: { path: f.control.backup, identity: 'stale' } });
  assert.notEqual((await f.a.call('choose')).status, 200);
  f.executor.selectDirectory = picker;
  const grant = (await f.a.call('choose')).body.result.grantId;
  const id = (await f.b.scan()).body.result.scanId;
  assert.notEqual((await f.b.backup(id, grant)).status, 200);
  assert.equal(f.control.count, 0);
  assert.equal(f.marker(), null);
});

test('managed refuses to redispatch a published request on unknown restart status', async t => {
  const f = await fixture(t, false, true, true);
  const id = (await f.a.scan()).body.result.scanId;
  const status = f.executor.status;
  f.executor.status = async ask => ({ ...ask, nonce: 'old', status: 'absent' });
  assert.notEqual((await f.a.backup(id)).status, 200);
  assert.equal(f.marker()?.id, id);
  assert.deepEqual(f.state.restarts, []);
  f.executor.status = status;
  assert.equal((await f.a.backup(id)).body.result.scheduled, true);
  assert.deepEqual(f.state.restarts, [id]);
});

test('managed preflight rejects an active writer even if the prior queue was drained', async t => {
  const f = await fixture(t, false, true, true);
  const id = (await f.a.scan()).body.result.scanId;
  const drain = f.executor.drainPrevious;
  f.executor.drainPrevious = async (...args) => Object.assign(await drain(...args), { stopped: false });
  assert.notEqual((await f.a.backup(id)).status, 200);
  assert.equal(f.marker(), null);
  assert.deepEqual(f.state.restarts, []);
});

test('isolated Host scan includes aux reclaimable estimates and excludes uncompactable rich tool results', { timeout: 20000 }, async t => {
  const f = await fixture(t, false, true);
  const pad = 'z'.repeat(10 * 1024);
  const hashA = 'a'.repeat(64);
  f.db.exec(`
    ALTER TABLE sessions ADD COLUMN source TEXT;
    ALTER TABLE messages ADD COLUMN created_at INTEGER;
    UPDATE sessions SET source = 'user';
    UPDATE messages SET created_at = 100;
    CREATE TABLE chat_cache_messages (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE subagent_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, ended_at INTEGER, updated_at INTEGER);
    CREATE TABLE subagent_transcript_entries (sequence INTEGER PRIMARY KEY, run_id TEXT NOT NULL, entry TEXT NOT NULL);
    INSERT INTO sessions (id, status, updated_at, source) VALUES ('bot-aux', 'active', 9000000000000, 'bot');
    INSERT INTO messages (id, session_id, client_id, role, content, created_at)
    VALUES ('ctx-aux', 'bot-aux', 'ctx-aux', 'context_rebuild', '{}', 5000);
    INSERT INTO chat_cache_messages (id, payload) VALUES ('cc-1', '1234567890');
    INSERT INTO subagent_runs (id, session_id, status, ended_at, updated_at) VALUES ('run-1', 'bot-aux', 'completed', 2000, 2000);
    INSERT INTO subagent_transcript_entries (sequence, run_id, entry) VALUES (1, 'run-1', 'abcdef');
  `);
  const insertTool = f.db.prepare(
    "INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, 'bot-aux', ?, 'tool_result', ?, ?)",
  );
  insertTool.run('tr-plain', 'tr-plain', JSON.stringify({ output: pad }), 1000);
  insertTool.run('tr-process-media', 'tr-process-media', JSON.stringify({
    ok: true,
    cindy_process_media: [{ kind: 'image', url: `cindy-media://blobs/${hashA}.png` }],
    log: pad,
  }), 1100);
  insertTool.run('tr-file-link', 'tr-file-link', JSON.stringify({
    ok: true,
    text: `saved xdt-file:///tmp/out.pdf ${pad}`,
  }), 1200);

  const reply = await f.a.scan(defaults);
  assert.equal(reply.status, 200);
  const scan = reply.body.result;
  assert.equal(scan.auxReclaimableCount, 3);
  assert.ok(scan.auxReclaimableBytes > 9 * 1024 && scan.auxReclaimableBytes < 11 * 1024);
});

test('isolated Host scan preserves late SQLITE_CORRUPT notification after DB_SCAN_TIMEOUT', { timeout: 20000 }, async t => {
  const originalSpawn = childProcess.spawn;
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    send(_payload: unknown, cb?: (err: Error | null) => void) {
      cb?.(null);
      return true;
    },
    kill(signal?: NodeJS.Signals) {
      this.signalCode = signal ?? 'SIGTERM';
      return true;
    },
  });
  childProcess.spawn = (() => child) as unknown as typeof childProcess.spawn;
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    t.mock.timers.reset();
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  });

  let reported = 0;
  const controller = new AbortController();
  const pending = runHostDatabaseScan(
    { dbFilePath: 'owner.db', archivedBeforeMs: 1, includeActiveTasks: false },
    '1/2/3',
    controller.signal,
    () => {},
    () => { reported += 1; },
  );
  child.emit('message', 'ready');
  child.emit('message', 'reading');

  t.mock.timers.tick(5 * 60_000);
  assert.equal(child.signalCode, 'SIGKILL');
  child.emit('message', { code: 'SQLITE_CORRUPT' });
  child.emit('close', null, 'SIGKILL');

  await assert.rejects(pending, /DB_SCAN_TIMEOUT/);
  assert.equal(reported, 1, 'expected late SQLITE_CORRUPT to invoke reportCorruption');
});
