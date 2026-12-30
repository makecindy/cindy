import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { captureSharedTaskPeer, isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { startHostSharedTasks, type SharedTaskCaller, type SharedTaskResources } from './shared-tasks-stage5.js';

function fixture() {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shared-task-assembly-')));
  const sql = new Database(path.join(profile, 'owner.sqlite'));
  sql.exec(`CREATE TABLE shared_task_events (id INTEGER PRIMARY KEY, shared_task_id TEXT, session_id TEXT, revision INTEGER,
    kind TEXT, terminal INTEGER, snapshot TEXT, recorded_at INTEGER, UNIQUE(shared_task_id,kind,revision));
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE orca_workers (session_id TEXT,team_id TEXT,execution_device_id TEXT,remote_stop_confirmed_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT,archived_at INTEGER,
      side_chat_close_pending INTEGER,snoozed_until INTEGER,snoozed_at INTEGER,updated_at INTEGER,
      working_dir TEXT,workspace_kind TEXT,remote_host_id TEXT,orca_remote_lead TEXT,last_turn_inbox_policy TEXT);
    INSERT INTO sessions (id,title,status,source) VALUES ('session','Task','active',NULL);`);
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql, { schema }) });
  const owner = 'alice', deviceId = 'desktop';
  const doc: SharedTaskCaller = { kind: 'document', owner, assertCurrent() {} };
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run() });
  const state = { owner, deviceId, live: true, generation: 1, online: 0, closes: 0, failClose: false, revision: 1, notifications: 0, calls: [] as string[] };
  settings.onDeviceLinkSettingChanged(() => state.notifications++);
  const own = { sharedTaskId: 'share', sessionId: 'session', ownerAccountId: owner, hostDeviceId: deviceId, status: 'active', title: 'Task',
    guests: [{ memberId: 'm', accountId: 'bob', version: 2, deviceIds: ['phone'], displayName: 'Bob', joinedAt: 1 }] };
  const other = { ...own, sessionId: 'remote', sharedTaskId: 'joined', ownerAccountId: 'bob', hostDeviceId: 'phone',
    guests: [{ memberId: 'visitor', accountId: owner, version: 1, deviceIds: [deviceId], displayName: 'Alice', joinedAt: 1 }] };
  const scopedPeer = sharedTaskHostPeer('joined', 'phone');
  const resources: SharedTaskResources = {
    owner, deviceId, profile, db, settings,
    assertOwner() { if (state.owner !== owner) throw Error('owner changed'); },
    admission: { profile, assertCurrent() { if (!state.live) throw Error('lease changed'); } },
    credentials: { encrypt() { throw Error('unexpected encrypt'); }, decrypt() { throw Error('unexpected decrypt'); } },
    network: { member: () => null, service: () => null, realm: 'global', allowLegacy: () => true, encryptedActive: () => false, app: 'cindy',
      serverRoot: 'https://fixture.invalid', displayName: () => 'Alice',
      identityCard: async () => { throw Error('unexpected identity'); }, createWebSocket: () => { throw Error('unexpected socket'); },
      fetch: async () => { throw Error('unexpected fetch'); },
      async legacyRequest(url, opts) {
        assert.ok(opts.isCurrent());
        state.calls.push(url);
        const addRevision = (row: typeof own) => ({ ...row, revision: state.revision });
        if (url.endsWith('/shared-tasks')) return { sharedTasks: [own, other].map(addRevision) };
        if (url.endsWith('/share/close')) return { sharedTaskId: 'share', status: 'closed' };
        if (url.endsWith('/share')) return addRevision(own);
        if (url.endsWith('/joined')) return addRevision(other);
        throw Error('unexpected route ' + url);
      } },
    async connect(check) {
      check(owner, state.deviceId, 'global');
      state.online++;
      return { owner, realm: 'global', generation: () => state.generation, deviceId: () => state.deviceId, hasCapability: () => true,
        close: async () => { state.closes++; if (state.failClose) throw Error('close failed'); state.online--; }, scoped: {
          async open(peer, client, current) { current(); assert.equal(peer, scopedPeer); assert.equal(client, null); },
          async session(peer, id, current) { current(); assert.equal(peer, scopedPeer); assert.equal(id, 'remote'); return { id }; },
          close() {},
        } };
    },
    interaction: () => undefined, queue: () => undefined, changed() {}, revoke() {}, refreshFailed(error) { throw error; },
  };
  let active: Awaited<ReturnType<typeof startHostSharedTasks>> | undefined;
  return { resources, settings, sql, state, doc, profile, async start() { return active = await startHostSharedTasks(resources); },
    async close() { try { await active?.stop(); } finally { sql.close(); fs.rmSync(profile, { recursive: true, force: true }); } } };
}
function otherProcessCanOwn(profile: string) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    import {createSqliteExclusiveFileLock} from '@cindy/maker-core/runtime-owner-lock';
    const lock = createSqliteExclusiveFileLock(process.argv[1], name => new Database(name, {timeout:0}));
    process.stdout.write(String(lock.tryAcquire())); lock.release();
  `, path.join(profile, 'device-link-ownership-alice.lock.db')], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout === 'true';
}
test('one physical device owner across processes and handoff retains shares', async () => {
  const f = fixture();
  try {
    assert.ok(otherProcessCanOwn(f.profile));
    const previous = spawn(process.execPath, ['--input-type=module', '-e', `
      import Database from 'better-sqlite3';
      import {createSqliteExclusiveFileLock} from '@cindy/maker-core/runtime-owner-lock';
      const lock = createSqliteExclusiveFileLock(process.argv[1], name => new Database(name, {timeout:0}));
      process.stdin.resume(); process.stdin.once('end', () => lock.release());
      process.stdout.write(String(lock.tryAcquire()));
    `, path.join(f.profile, 'device-link-ownership-alice.lock.db')], { stdio: ['pipe','pipe','pipe'] });
    const exited = once(previous, 'close');
    try {
      const [ready] = await once(previous.stdout, 'data');
      assert.equal(ready.toString(), 'true');
      await assert.rejects(f.start(), /WRITER_STILL_RUNNING/);
      assert.equal(f.state.online, 0);
      assert.equal(f.state.calls.length, 0);
    } finally {
      previous.stdin.end();
      assert.equal((await exited)[0], 0);
    }
    const first = await f.start();
    assert.ok(!otherProcessCanOwn(f.profile));
    assert.ok(isSessionSharedTaskActive('session'));
    await first.stop();
    assert.ok(otherProcessCanOwn(f.profile));
    assert.ok(!isSessionSharedTaskActive('session'));
    f.state.deviceId = 'successor';
    await assert.rejects(f.start());
    assert.equal(f.state.online, 0);
    f.state.deviceId = 'desktop';
    const second = await f.start();
    assert.deepEqual(await second.openJoined(f.doc, 'joined'), {
      peer: sharedTaskHostPeer('joined', 'phone'), session: { id: 'remote' }, ownerAccountId: 'bob',
    });
    assert.ok(!f.state.calls.some(url => url.endsWith('/close')));
    assert.equal(f.state.online, 1);
  } finally { await f.close(); }
});
test('source, owner, member version and delegation toggle stay bound to queued work', async () => {
  const f = fixture();
  try {
    const active = await f.start();
    const account = (raw: unknown) => active['shared-task:account'](f.doc, raw);
    await assert.rejects(active['shared-task:account']({ ...f.doc, kind: 'paired' }, { action: 'list' }));
    await assert.rejects(active['maker:shared-task']({ ...f.doc, kind: 'guest' }, { action: 'state', sessionId: 'session' }));
    await assert.rejects(active['maker:shared-task']({ ...f.doc, owner: 'bob' }, { action: 'state', sessionId: 'session' }));
    const req = { id: 'r', kind: 'shared-task' as const, networkId: 'net', hostDeviceId: 'desktop', guestDeviceId: 'phone',
      resourceId: 'share', guestSigningKey: '', guestTransportKey: '', requestedAt: 1, expiresAt: 2,
      scope: { memberId: 'm', memberVersion: 2, guestSubject: 'bob' } };
    assert.ok(await active.authorizeTransport(req));
    assert.equal(await active.authorizeTransport({ ...req, scope: { ...req.scope, memberVersion: 1 } }), false);
    assert.deepEqual(await account({ action: 'settings', guestDelegation: true }), { guestDelegation: true });
    const queued = active.captureGuestDelegation(sharedTaskGuestPeer('share', 'm', 'phone'));
    queued();
    await account({ action: 'settings', guestDelegation: false });
    assert.throws(queued);
    await account({ action: 'settings', guestDelegation: true });
    assert.throws(queued);
    const settingsFile = path.join(f.profile, 'device-link-settings.json');
    const previous = fs.readFileSync(settingsFile);
    const writeLock = settingsFile + '.lock';
    fs.writeFileSync(writeLock, String(process.pid));
    let current = true;
    const write = active['shared-task:account']({ ...f.doc, assertCurrent() { if (!current) throw Error('revoked'); } },
      { action: 'settings', guestDelegation: true });
    await new Promise(resolve => setImmediate(resolve));
    current = false;
    fs.unlinkSync(writeLock);
    const watcher = fs.watch(f.profile, () => {});
    try { await assert.rejects(write, /revoked/); } finally { watcher.close(); }
    assert.deepEqual(fs.readFileSync(settingsFile), previous);
    assert.equal(f.state.notifications, 3);
    f.state.generation++;
    await assert.rejects(account({ action: 'settings', guestDelegation: false }));
    assert.deepEqual(fs.readFileSync(settingsFile), previous);
  } finally { await f.close(); }
});
test('the original write lease is rechecked inside the journal transaction before commit', async () => {
  const f = fixture();
  try {
    const active = await f.start();
    f.state.revision++;
    f.sql.function('retire', () => { f.state.live = false; return 0; });
    f.sql.exec('CREATE TRIGGER retire_on_record AFTER INSERT ON shared_task_events BEGIN SELECT retire(); END');
    await assert.rejects(active['maker:shared-task'](f.doc, { action: 'state', sessionId: 'session' }));
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM shared_task_events WHERE revision=2').pluck().get(), 0);
    f.state.live = true;
    f.sql.exec('DROP TRIGGER retire_on_record');
    await active['maker:shared-task'](f.doc, { action: 'state', sessionId: 'session' });
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM shared_task_events WHERE revision=2').pluck().get(), 1);
  } finally { await f.close(); }
});
test('deletion failure rolls back exactly the preparation and successful deletion stays terminal', async () => {
  const f = fixture();
  try {
    const active = await f.start();
    const markers = () => f.sql.prepare("SELECT terminal FROM shared_task_events WHERE kind='local-close'").pluck().all();
    const remove = async (check: () => void) => { check(); assert.deepEqual(markers(), [0]); throw Error('synthetic failure'); };
    await assert.rejects(active.withSessionDeletion(f.doc, 'session', remove), /synthetic failure/);
    assert.deepEqual(markers(), []);
    let current = true;
    const caller = { ...f.doc, assertCurrent() { if (!current) throw Error('document expired'); } };
    await assert.rejects(active.withSessionDeletion(caller, 'session', async check => { current = false; check(); }), /document expired/);
    assert.deepEqual(markers(), []);
    await assert.rejects(active.withSessionDeletion(f.doc, 'session', async check => { f.state.live = false; check(); }), /lease changed/);
    assert.deepEqual(markers(), [0]);
    await active.stop();
    f.state.live = true;
    const successor = await f.start();
    assert.deepEqual(markers(), []);
    await successor.withSessionDeletion(f.doc, 'session', async check => { check(); f.sql.prepare('DELETE FROM sessions WHERE id=?').run('session'); });
    assert.deepEqual(markers(), [1]);
    assert.equal(isSessionSharedTaskActive('session'), false);
  } finally { await f.close(); }
});

for (const status of ['deleted', 'archived']) {
  test(status + ' fences a concurrent revision through session restoration and restart', async () => {
    const f = fixture();
    try {
      const active = await f.start();
      const state = (runtime: typeof active) => runtime['maker:shared-task'](f.doc, { action: 'state', sessionId: 'session' });
      let refresh: Promise<unknown> | undefined;
      await active.withSessionDeletion(f.doc, 'session', async check => {
        check();
        f.state.revision = 2;
        const requests = f.state.calls.length;
        refresh = state(active);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.state.calls.length, requests);
        assert.equal(f.sql.prepare('SELECT count(*) FROM shared_task_events WHERE revision=2').pluck().get(), 0);
        f.sql.prepare('UPDATE sessions SET status=?').run(status);
      });
      assert.deepEqual(await refresh, { available: true, detail: null });
      assert.equal(isSessionSharedTaskActive('session'), false);
      f.sql.exec("UPDATE sessions SET status='active'");
      await active.stop();
      const successor = await f.start();
      assert.equal(isSessionSharedTaskActive('session'), false);
      assert.deepEqual(await state(successor), { available: true, detail: null });
    } finally { await f.close(); }
  });
  for (const outcome of ['committed', 'unchanged', 'unknown']) {
    test(status + ' reconciles a lost receipt with outcome ' + outcome, async () => {
      const f = fixture();
      try {
        const runtime = await f.start();
        const peer = sharedTaskGuestPeer('share', 'm', 'phone');
        const captured = captureSharedTaskPeer(peer);
        assert.ok(captured);
        assert.ok(captured.isCurrent());
        await assert.rejects(runtime.withSessionDeletion(f.doc, 'session', async check => {
          check();
          if (outcome !== 'unchanged') f.sql.prepare('UPDATE sessions SET status=?').run(status);
          if (outcome === 'unknown') f.sql.exec('ALTER TABLE sessions RENAME TO unavailable_sessions');
          throw Error('lost receipt');
        }), /lost receipt/);
        const markers = f.sql.prepare("SELECT terminal FROM shared_task_events WHERE kind='local-close'").pluck().all();
        assert.deepEqual(markers, outcome === 'unknown' ? [0] : outcome === 'committed' ? [1] : []);
        assert.equal(isSessionSharedTaskActive('session'), outcome === 'unchanged');
        assert.equal(captured.isCurrent(), outcome === 'unchanged');
        assert.equal(Boolean(captureSharedTaskPeer(peer)), outcome === 'unchanged');
        const read = (host: typeof runtime) => host['maker:shared-task'](f.doc, { action: 'state', sessionId: 'session' });
        if (outcome !== 'unchanged') assert.deepEqual(await read(runtime), { available: true, detail: null });
        if (outcome === 'unknown') f.sql.exec('ALTER TABLE unavailable_sessions RENAME TO sessions');
        if (outcome === 'committed') f.sql.exec("UPDATE sessions SET status='active'");
        await runtime.stop();
        const successor = await f.start();
        assert.equal(isSessionSharedTaskActive('session'), outcome === 'unchanged');
        if (outcome !== 'unchanged') assert.deepEqual(await read(successor), { available: true, detail: null });
      } finally { await f.close(); }
    });
  }
}

test('settings write enforces assertCurrent before publish and assertDeliveryCurrent after publish', async () => {
  const f = fixture();
  try {
    const active = await f.start();
    let writable = true;
    let deliverable = true;
    let flipAfterPublish: (() => void) | undefined;
    f.settings.onDeviceLinkSettingChanged(() => { flipAfterPublish?.(); });
    const caller: SharedTaskCaller = {
      ...f.doc,
      assertCurrent() { if (!writable) throw Error('write-blocked'); },
      assertDeliveryCurrent() { if (!deliverable) throw Error('delivery-blocked'); },
    };
    flipAfterPublish = () => { writable = false; };
    assert.deepEqual(await active['shared-task:account'](caller, { action: 'settings', guestDelegation: true }), { guestDelegation: true });
    assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
    writable = true;
    flipAfterPublish = () => { deliverable = false; };
    await assert.rejects(active['shared-task:account'](caller, { action: 'settings', guestDelegation: false }), /delivery-blocked/);
    assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);
    deliverable = true;
    flipAfterPublish = () => { writable = false; };
    await assert.rejects(active['shared-task:account']({
      ...f.doc,
      assertCurrent() { if (!writable) throw Error('fallback-blocked'); },
    }, { action: 'settings', guestDelegation: true }), /fallback-blocked/);
    assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
  } finally { await f.close(); }
});

test('stop retries the actual close and holds the exclusive lock until success', async () => {
  const f = fixture();
  try {
    const runtime = await f.start();
    f.state.failClose = true;
    await assert.rejects(runtime.stop(), /close failed/);
    assert.equal(otherProcessCanOwn(f.profile), false);
    f.state.failClose = false;
    await runtime.stop();
    assert.equal(f.state.closes, 2);
    assert.equal(otherProcessCanOwn(f.profile), true);
  } finally { await f.close(); }
});

test('an admitted refresh settles before preparing the close for its session', async () => {
  const f = fixture();
  try {
    const runtime = await f.start();
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const request = f.resources.network.legacyRequest;
    f.resources.network.legacyRequest = async (url, opts) => {
      if (url.endsWith('/share')) { entered.resolve(); await resume.promise; }
      return request(url, opts);
    };
    f.state.revision++;
    const refresh = runtime['maker:shared-task'](f.doc, { action: 'state', sessionId: 'session' });
    await entered.promise;
    let called = false;
    const close = runtime.withSessionDeletion(f.doc, 'session', async check => {
      check();
      called = true;
      f.sql.exec("UPDATE sessions SET status='archived'");
    });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(called, false);
    } finally { resume.resolve(); await Promise.allSettled([refresh, close]); }
    await refresh;
    await close;
    assert.equal(called, true);
    assert.equal(isSessionSharedTaskActive('session'), false);
  } finally { await f.close(); }
});

for (const firstReadFails of [true, false]) {
  test('committed archive survives restoration ' + (firstReadFails ? 'after reconciliation EIO' : 'before lost receipt'), async t => {
    const f = fixture();
    try {
      const runtime = await f.start();
      const peer = sharedTaskGuestPeer('share', 'm', 'phone');
      const original = captureSharedTaskPeer(peer);
      assert.ok(original?.isCurrent());
      const setStatus = (status: 'archived' | 'active') => f.resources.db.tx('sessions.setStatus', {
        sessionIds: ['session'], status, closeSharedTasks: status === 'archived',
      });
      const read = (host: typeof runtime) => host['maker:shared-task'](f.doc, { action: 'state', sessionId: 'session' });
      let ioErrors = 0;
      await assert.rejects(runtime.withSessionDeletion(f.doc, 'session', async check => {
        check();
        await setStatus('archived');
        if (firstReadFails) {
          const prepare = f.sql.prepare.bind(f.sql);
          t.mock.method(f.sql, 'prepare', (sql: string) => {
            if (!ioErrors && /^SELECT/i.test(sql.trim())) {
              ioErrors++;
              throw Object.assign(Error('injected read EIO'), { code: 'SQLITE_IOERR_READ' });
            }
            return prepare(sql);
          });
        } else await setStatus('active');
        throw Error('lost archive receipt');
      }), /lost archive receipt/);
      assert.equal(ioErrors, Number(firstReadFails));
      if (firstReadFails) await setStatus('active');
      assert.equal(f.sql.prepare("SELECT status FROM sessions WHERE id='session'").pluck().get(), 'active');
      async function assertClosed(host: typeof runtime) {
        assert.equal(isSessionSharedTaskActive('session'), false);
        assert.deepEqual(await read(host), { available: true, detail: null });
        assert.equal(original?.isCurrent(), false);
        assert.equal(captureSharedTaskPeer(peer), null);
      }
      await assertClosed(runtime);
      await runtime.stop();
      await assertClosed(await f.start());
      assert.deepEqual(f.sql.prepare("SELECT terminal FROM shared_task_events WHERE kind='local-close'").pluck().all(), [1]);
    } finally { await f.close(); }
  });
}

test('startup failure with failing close holds the lock until retry succeeds via restart or background cleanup', async t => {
  const f = fixture();
  try {
    const request = f.resources.network.legacyRequest;
    const connect = f.resources.connect;
    let closed = Promise.withResolvers<void>();
    f.resources.connect = async check => {
      const conn = await connect(check);
      return { ...conn, async close() { await conn.close(); closed.resolve(); } };
    };
    let failRestore = true;
    f.resources.network.legacyRequest = async (url, opts) => {
      if (failRestore && url.endsWith('/shared-tasks')) throw Error('restore failed');
      return request(url, opts);
    };
    f.state.failClose = true;
    await assert.rejects(f.start(), /restore failed/);
    assert.equal(otherProcessCanOwn(f.profile), false);
    await assert.rejects(f.start(), /close failed/);
    assert.equal(otherProcessCanOwn(f.profile), false);

    failRestore = false;
    f.state.failClose = false;
    const recovered = await f.start();
    assert.equal(f.state.online, 1);
    await recovered.stop();
    assert.equal(otherProcessCanOwn(f.profile), true);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    closed = Promise.withResolvers<void>();
    failRestore = true;
    f.state.failClose = true;
    await assert.rejects(f.start(), /restore failed/);
    assert.equal(otherProcessCanOwn(f.profile), false);
    f.state.failClose = false;
    t.mock.timers.tick(100);
    await closed.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(otherProcessCanOwn(f.profile), true);
  } finally {
    f.state.failClose = false;
    await f.close();
  }
});

test('shared-task:account close stays inside the session fence while deletion is paused', async () => {
  const f = fixture();
  try {
    const runtime = await f.start();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const deletion = runtime.withSessionDeletion(f.doc, 'session', async check => {
      check();
      entered.resolve();
      await resume.promise;
      f.sql.exec('ALTER TABLE sessions RENAME TO unavailable_sessions');
      throw Error('lost receipt');
    });
    await entered.promise;
    const closeDuringDeletion = runtime['shared-task:account'](f.doc, { action: 'close', sharedTaskId: 'share' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.state.calls.some(url => url.endsWith('/share/close')), false);
    resume.resolve();
    await assert.rejects(deletion, /lost receipt/);
    assert.deepEqual(await closeDuringDeletion, { closed: [], failed: [{ sharedTaskId: 'share' }] });
    assert.equal(f.state.calls.some(url => url.endsWith('/share/close')), false);

    const closeAllWhilePaused = await runtime['shared-task:account'](f.doc, { action: 'close', all: true });
    assert.deepEqual(closeAllWhilePaused, { closed: [], failed: [{ sharedTaskId: 'share' }] });
    assert.equal(f.state.calls.some(url => url.endsWith('/share/close')), false);
  } finally { await f.close(); }
});

test('shared task archive settles a failed revoke on the production timer without repeating the archive',
  { timeout: 30000 }, async () => {
    const f = fixture();
    const retried = Promise.withResolvers<void>();
    const failures: unknown[] = [];
    let attempts = 0;
    let armed = false;
    f.resources.revoke = id => {
      if (id !== 'share' || !armed) return;
      if (++attempts === 1) throw Error('transient revoke failure');
      retried.resolve();
    };
    f.resources.refreshFailed = error => { failures.push(error); retried.reject(error); };
    try {
      const active = await f.start();
      const peer = sharedTaskGuestPeer('share', 'm', 'phone');
      assert.ok(captureSharedTaskPeer(peer)?.isCurrent());
      armed = true;
      await assert.rejects(active.withSessionDeletion(f.doc, 'session', async check => {
        check();
        await f.resources.db.tx('sessions.setStatus', {
          sessionIds: ['session'], status: 'archived', closeSharedTasks: true,
        });
      }), /transient revoke failure/);
      assert.equal(captureSharedTaskPeer(peer), null);
      assert.equal(f.sql.prepare("SELECT status FROM sessions WHERE id='session'").pluck().get(), 'archived');
      let follow = 0;
      const retry = () => active.withSessionDeletion(f.doc, 'session', async check => { check(); follow++; });
      await assert.rejects(retry(), /already pending/);
      // real-wait: Keep the process alive until the unref'ed production reconciliation timer retries.
      const deadline = setTimeout(() => retried.reject(Error('missing archive retry')), 20000);
      try { await retried.promise; } finally { clearTimeout(deadline); }
      await new Promise<void>(resolve => setImmediate(resolve));
      await retry();
      assert.equal(follow, 1);
      assert.deepEqual(failures, []);
      assert.equal(attempts, 2);
      assert.equal(captureSharedTaskPeer(peer), null);
      assert.deepEqual(f.sql.prepare("SELECT terminal FROM shared_task_events WHERE kind='local-close'").pluck().all(), [1]);
    } finally {
      armed = false;
      await f.close();
    }
  });

test('paused archive recovery keeps the original connection and waits out a hold', async t => {
  const f = fixture();
  let held = false;
  const lease = f.resources.admission;
  f.resources.admission = { ...lease, assertCurrent() {
    lease.assertCurrent();
    if (held) throw Error('profile held');
  } };
  let attempts = 0;
  const errors: unknown[] = [];
  f.resources.refreshFailed = error => { errors.push(error); };
  f.resources.revoke = id => {
    if (id === 'share' && ++attempts === 1) throw Error('blocked revoke');
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const active = await f.start();
    const peer = sharedTaskGuestPeer('share', 'm', 'phone');
    const original = captureSharedTaskPeer(peer);
    assert.ok(original && original.isCurrent());
    await assert.rejects(active.withSessionDeletion(f.doc, 'session', async check => {
      check();
      f.sql.exec("UPDATE sessions SET status='archived'");
    }), /blocked revoke/);
    const tick = async () => {
      t.mock.timers.tick(5000);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    held = true;
    await tick();
    assert.equal(errors.length, 1);
    assert.equal(attempts, 1);
    assert.equal(original.isCurrent(), false);
    held = false;
    await tick();
    assert.equal(attempts, 2);
    assert.equal(errors.length, 1);
    assert.equal(captureSharedTaskPeer(peer), null);
    f.state.generation++;
    await assert.rejects(active.withSessionDeletion(f.doc, 'session', async () => assert.fail('old generation')));
  } finally {
    held = false;
    await f.close();
  }
});
