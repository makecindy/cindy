import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildAgentNetSharingInvitation } from '@cindy/agent-net';
import { createDelegation, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { buildSharedTaskInvitationLink, sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { acquireHostAdmission, AdmissionError, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { SharedTaskHost } from '../../../desktop/src/main/device-link/sharedTaskHost.js';
import { PREPARE_SHARED_TASKS_FOR_SESSION_SQL } from '../../../desktop/src/main/localDb/sharedTaskClosureSql.js';
import { createSharedTaskJournal } from '../../../desktop/src/main/localDb/sharedTasks.js';
import { createSharedTaskClientHandoff } from '../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { createHostSharedTaskApi } from '../shared-tasks.js';
import { cutoverSharedTasks, type SharedTaskCutover } from './shared-task-cutover.js';

function fixture(t: TestContext, legacy = false) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sharing-transfer-')));
  const owner = 'alice', deviceId = 'desktop', realm = 'global', serverRoot = 'https://fixture.invalid';
  const sql = new Database(path.join(profile, 'owner.sqlite'));
  sql.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT); INSERT INTO sessions VALUES('session','Task','active',NULL)");
  sql.exec(fs.readFileSync(new URL('../../../desktop/drizzle/0114_shared_task_events.sql', import.meta.url), 'utf8'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql, { schema }) });
  const writer = createSqliteExclusiveFileLock(path.join(profile, 'device-link-ownership-alice.lock.db'),
    name => new Database(name, { timeout: 0 }));
  assert.ok(writer.tryAcquire());
  let active: Awaited<ReturnType<typeof cutoverSharedTasks>> | undefined;
  let lease: AdmissionLease | undefined;
  t.after(async () => {
    try { await active?.stop(); }
    finally { lease?.release(); writer.release(); await db.dispose(); sql.close(); fs.rmSync(profile, { recursive: true, force: true }); }
  });
  const identity = { profile, owner, deviceId, realm, ownerGeneration: 1, dbEpoch: 1 } as const;
  const state = { cutoverLost: false, held: false, holdRevision: 1, valid: true, owner, epoch: 1, document: true, stopped: false, disconnected: false,
    closing: true, failStartup: false, events: [] as string[], peers: [] as string[], calls: [] as string[],
    drain: async () => {}, afterPublish: () => {} };
  const client = createSharedTaskClientHandoff({
    identity: () => ({ ...identity, owner: state.owner }),
    assertCurrent() { assert.ok(state.valid); },
    holdsWriter: () => writer.isHeld(),
    captureRuntime: () => ({
      async stopAndDrain() { state.events.push('stop'); state.stopped = true; await state.drain(); state.events.push('drained'); },
      assertStopped() { assert.ok(state.stopped); },
    }),
    async disconnect(check) { check(); state.events.push('disconnect'); state.disconnected = state.closing; },
    disconnected: () => state.disconnected,
    releaseWriter(check) { check(); state.events.push('release'); writer.release(); },
    async resume(check) {
      check();
      assert.ok(writer.tryAcquire());
      state.events.push('resume');
      state.stopped = state.disconnected = false;
    },
  });
  const key = randomBytes(32);
  const credentials = {
    encrypt(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
    },
    decrypt(value: string) {
      const bytes = Buffer.from(value, 'base64'), decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
    },
  };
  const file = ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', 'sharing-v3.enc');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, credentials.encrypt(JSON.stringify({ version: 3, seed: randomBytes(32).toString('base64url'), routes: [] })));
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run() });
  settings.onDeviceLinkSettingChanged(() => state.afterPublish());
  const own = { sharedTaskId: 'share', sessionId: 'session', ownerAccountId: owner, hostDeviceId: deviceId, revision: 1,
    title: 'Task', status: 'active', guests: [{ memberId: 'm', accountId: 'bob', version: 2, deviceIds: ['phone'], displayName: 'Bob', joinedAt: 1 }] };
  const other = { ...own, sharedTaskId: 'joined', sessionId: 'remote', ownerAccountId: 'bob', hostDeviceId: 'phone',
    guests: [{ memberId: 'visitor', accountId: owner, version: 1, deviceIds: [deviceId], displayName: 'Alice', joinedAt: 1 }] };
  const unexpected = (): never => { throw Error('Unexpected external operation'); };
  const invites = [buildSharedTaskInvitationLink('A'.repeat(43), serverRoot)];
  const input: SharedTaskCutover = {
    client, profile, owner, deviceId, db, credentials, settings, invitations: () => invites,
    ownerGeneration: () => state.epoch, dbEpoch: () => 1,
    assertOwner() { if (state.owner !== owner || !state.valid) throw Error('owner changed'); },
    holdGeneration: () => state.holdRevision,
    assertTransfer() { if (state.held) throw Error('held'); },
    async acquire(check) {
      check();
      state.events.push('lease');
      const occupancy = await acquireHostAdmission(profile, {
        assertWritable() { if (state.cutoverLost) throw new AdmissionError('WRITER_STILL_RUNNING'); },
        async verifyRetirement() { check(); assert.ok(state.disconnected && !writer.isHeld()); },
        async fenceDatabases() { check(); },
      }, true);
      assert.ok(occupancy.admission);
      const inner = occupancy.admission;
      lease = inner;
      return {
        ...inner,
        assertDeliveryCurrent: legacy ? undefined : inner.assertCurrent,
        assertCurrent() {
          inner.assertCurrent();
          if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
        },
      };
    },
    network: {
      realm, serverRoot, app: 'cindy', allowLegacy: () => true, encryptedActive: () => false, service: () => null,
      member: () => null, displayName: () => 'Alice', identityCard: unexpected, fetch: unexpected, createWebSocket: unexpected,
      async legacyRequest(url, options) {
        assert.ok(options.isCurrent());
        state.calls.push(url);
        if (state.failStartup) throw Error('offline');
        if (url.endsWith('/shared-tasks')) return { sharedTasks: [own, other] };
        if (url.endsWith('/share')) return own;
        if (url.endsWith('/joined')) return other;
        if (url.endsWith('/join')) return { sharedTaskId: 'joined', memberId: 'visitor', status: 'joined', created: false };
        return unexpected();
      },
    },
    connection: {
      owner, realm, deviceId: () => deviceId, generation: () => 1, hasCapability: () => true,
      async close() { state.events.push('host-close'); },
      scoped: {
        async open(peer, client, check) { check(); assert.equal(client, null); state.peers.push(peer); },
        async session(peer, id, check) { check(); assert.equal(peer, state.peers.at(-1)); return { id }; },
        close: unexpected,
      },
    },
    queue: () => undefined, interaction: () => undefined, changed() {}, revoke() {}, refreshFailed: unexpected,
  };
  const doc = { kind: 'document' as const, owner, assertCurrent() { if (!state.document) throw Error('navigation'); } };
  return { state, doc, file, input, writer, settings, invites, release: () => lease!.release(),
    rows: () => sql.prepare('SELECT * FROM shared_task_events').all().length,
    start: async () => active = await cutoverSharedTasks(input) };
}

for (const stage of ['vault', 'legacy', 'encrypted'] as const) {
  test('preflight preserves the live client on invalid ' + stage, async t => {
    const f = fixture(t);
    if (stage === 'vault') fs.writeFileSync(f.file, 'unreadable');
    if (stage === 'legacy') f.invites.push(buildSharedTaskInvitationLink('B'.repeat(43), 'https://other.invalid'));
    if (stage === 'encrypted') f.invites.push(buildAgentNetSharingInvitation({
      v: 3, kind: 'shared-task', hostDeviceId: 'desktop', resourceId: 'missing', region: 'global',
      networkId: 'private:test', rootPublicKey: generateIdentity('network').signingKey, invitation: 'B'.repeat(43),
    }, f.input.network.serverRoot));
    await assert.rejects(f.start(), /VAULT|invitation unavailable/);
    assert.deepEqual(f.state.events, []);
    assert.equal(f.rows(), 0);
    assert.equal(await f.input.client.run(async () => f.writer.isHeld()), true);
  });
}

test('old drain and actual disconnection precede surrender and the only Host lease', async t => {
  const f = fixture(t);
  const { profile, owner, deviceId, credentials, network, db } = f.input;
  const old = new SharedTaskHost({
    api: createHostSharedTaskApi(profile, owner, deviceId, credentials, network, () => assert.ok(f.writer.isHeld())).tasks,
    ownerAccountId: owner, hostDeviceId: deviceId, journal: createSharedTaskJournal(db), isCurrent: () => f.writer.isHeld(),
    async readSession(id) { return { id, status: 'active', title: 'Task' }; }, changed() {}, revoke() {},
  });
  await old.restore();
  assert.ok(old.detail('share'));
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>();
  f.state.drain = async () => { await old.dispose(); await old.drainForHandoff(); entered.resolve(); await permit.promise; };
  const start = f.start();
  await entered.promise;
  assert.deepEqual(f.state.events, ['stop']);
  assert.ok(f.writer.isHeld());
  await assert.rejects(f.input.client.run(async () => true));
  permit.resolve();
  await start;
  assert.deepEqual(f.state.events, ['stop', 'drained', 'disconnect', 'release', 'lease']);
  assert.equal(f.writer.tryAcquire(), false);
  assert.equal(f.rows(), 1);
  assert.ok(f.state.calls.every(url => !url.includes('close')));
});

for (const stage of ['drain', 'disconnect', 'hold', 'hold-resume', 'switch', 'revoke', 'epoch', 'startup'] as const) {
  test('cutover aborts safely on ' + stage, async t => {
    const f = fixture(t);
    f.state.closing = stage !== 'disconnect';
    f.state.failStartup = stage === 'startup';
    f.state.drain = async () => {
      if (stage === 'hold-resume') f.state.holdRevision++;
      if (stage === 'drain') throw Error('drain failed');
      if (stage === 'hold') f.state.held = true;
      if (stage === 'switch') f.state.owner = 'bob';
      if (stage === 'revoke') f.state.valid = false;
      if (stage === 'epoch') f.state.epoch++;
    };
    await assert.rejects(f.start());
    assert.equal(f.rows(), 0);
    if (stage === 'startup') assert.deepEqual(f.state.events.slice(-3), ['lease', 'host-close', 'resume']);
    else {
      assert.deepEqual(f.state.calls, []);
      assert.ok(!f.state.events.includes('lease') && !f.state.events.includes('release'));
    }
    assert.ok(f.writer.isHeld());
    if (['switch', 'revoke', 'epoch'].includes(stage)) assert.ok(!f.state.events.includes('resume'));
    else assert.equal(f.state.stopped, false);
  });
}

for (const stage of ['hold', 'switch', 'release', 'document', 'cutover', 'legacy-hold'] as const) {
  test('after durable delegation disable revalidates ' + stage, async t => {
    const f = fixture(t, stage === 'legacy-hold');
    const runtime = await f.start();
    const settings = (guestDelegation: boolean) => runtime['shared-task:account'](f.doc, { action: 'settings', guestDelegation });
    await settings(true);
    f.state.afterPublish = () => {
      if (stage === 'hold' || stage === 'legacy-hold') f.state.held = true;
      if (stage === 'cutover') f.state.cutoverLost = true;
      if (stage === 'switch') f.state.owner = 'bob';
      if (stage === 'release') f.release();
      if (stage === 'document') f.state.document = false;
    };
    if (stage === 'hold') {
      assert.deepEqual(await settings(false), { guestDelegation: false });
      await assert.rejects(settings(true), /WRITER_STILL_RUNNING/);
    } else if (stage === 'cutover' || stage === 'legacy-hold') {
      await assert.rejects(settings(false), { code: 'WRITER_STILL_RUNNING' });
    } else await assert.rejects(settings(false), /owner changed|HANDOVER_UNVERIFIED|navigation/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.input.profile, 'device-link-settings.json'), 'utf8')).sharedTaskGuestDelegation, false);
  });
}

test('queued guest delegation is rejected at dispatch even after re-enable', async t => {
  const f = fixture(t);
  const runtime = await f.start();
  const toggle = (guestDelegation: boolean) => runtime['shared-task:account'](f.doc, { action: 'settings', guestDelegation });
  await toggle(true);
  const peer = sharedTaskGuestPeer('share', 'm', 'phone');
  const dispatch = runtime.captureGuestDelegation(peer);
  await toggle(false);
  await toggle(true);
  assert.throws(dispatch, /PERMISSION_DENIED/);
  runtime.captureGuestDelegation(peer)();
});

test('legacy invitation opens a scoped peer and guest cannot administer the account', async t => {
  const f = fixture(t);
  const runtime = await f.start();
  await runtime['shared-task:account'](f.doc, { action: 'join', invitation: f.invites[0], displayName: 'Alice' });
  const result = await runtime.openJoined(f.doc, 'joined');
  assert.equal(result.session.id, 'remote');
  assert.deepEqual(f.state.peers, [sharedTaskHostPeer('joined', 'phone')]);
  await assert.rejects(runtime['shared-task:account']({ ...f.doc, kind: 'guest' }, { action: 'owned' }), /PERMISSION_DENIED/);
});

test('a previously joined encrypted invitation retains the scoped guest identity across transfer', async t => {
  const f = fixture(t);
  const { profile, owner, deviceId, network, credentials, connection } = f.input;
  const root = generateIdentity('root'), host = generateIdentity('issuer');
  const networkId = 'private:test', resourceId = 'shared', rootPublicKey = root.signingKey;
  const certificate = issueCertificate(root.signingPrivateKey, { networkId, identity: host, role: 'owner', subject: 'issuer' });
  const link = buildAgentNetSharingInvitation({ v: 3, kind: 'shared-task', hostDeviceId: host.deviceId, region: 'global',
    networkId, rootPublicKey, resourceId, invitation: 'B'.repeat(43) }, network.serverRoot);
  const subjects = new Set<string>();
  let joins = 0;
  network.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const payload = headers.get('authorization')!.split(' ')[1]!;
    const guestSubject = 'guest:' + JSON.parse(Buffer.from(payload, 'base64url').toString()).signingKey;
    subjects.add(guestSubject);
    const detail = { sharedTaskId: resourceId, sessionId: 'encrypted', title: 'Remote', status: 'active', revision: 1,
      ownerAccountId: 'issuer', hostDeviceId: host.deviceId, guests: [
        { accountId: guestSubject, memberId: 'member', version: 2, deviceIds: [guestSubject], displayName: 'Guest', joinedAt: 1 }] };
    if (String(url).endsWith('/join')) {
      joins++;
      return Response.json({ status: 'joined', created: true, sharedTaskId: resourceId, memberId: 'member' });
    }
    if (String(url).endsWith('/shared-tasks')) return Response.json({ sharedTasks: [detail] });
    if (String(url).endsWith('/shared-tasks/shared')) return Response.json(detail);
    const body = JSON.parse(String(init?.body));
    const delegation = createDelegation(host, certificate, { kind: 'shared-task', resourceId,
      guest: { signingKey: body.signingKey, transportKey: body.transportKey, deviceId: guestSubject },
      scope: { guestSubject, memberId: 'member', memberVersion: 2 } });
    return Response.json({ id: delegation.id, status: 'ready', networkId, rootPublicKey, certificate, delegation });
  };
  const old = createHostSharedTaskApi(profile, owner, deviceId, credentials, network, () => assert.ok(f.writer.isHeld()));
  await old.tasks.join(link, 'Alice');
  f.invites.push(link);
  const before = fs.readFileSync(f.file);
  connection.scoped.open = async (peer, client, check) => {
    check();
    assert.equal(client?.delegation?.scope?.memberId, 'member');
    f.state.peers.push(peer);
  };
  const runtime = await f.start();
  assert.equal((await runtime.openJoined(f.doc, resourceId)).session.id, 'encrypted');
  assert.deepEqual(f.state.peers, [sharedTaskHostPeer(resourceId, host.deviceId)]);
  assert.equal(joins, 1);
  assert.equal(subjects.size, 1);
  assert.deepEqual(fs.readFileSync(f.file), before);
});

test('startup rollback waits for a confirmed Host disconnect on close retry', async t => {
  const f = fixture(t);
  f.state.failStartup = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failedClose = Promise.withResolvers<void>();
  let attempts = 0;
  f.input.connection.close = async () => {
    assert.ok(!f.writer.tryAcquire());
    if (++attempts === 1) { failedClose.resolve(); throw Error('disconnect incomplete'); }
    f.state.events.push('confirmed');
  };
  const failure = assert.rejects(f.start(), /offline/);
  await failedClose.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.events.includes('resume'), false);
  t.mock.timers.tick(100);
  await failure;
  assert.equal(attempts, 2);
  assert.deepEqual(f.state.events.slice(-2), ['confirmed', 'resume']);
  assert.ok(f.writer.isHeld());
});

test('final hold check retains the lease and retries disconnect before client recovery', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checking = false;
  f.input.holdGeneration = () => {
    if (!checking) {
      checking = true;
      if (isSessionSharedTaskActive('session')) f.state.holdRevision++;
      checking = false;
    }
    return f.state.holdRevision;
  };
  const acquire = f.input.acquire;
  f.input.acquire = async check => {
    const lease = await acquire(check);
    return { ...lease, release() {
      assert.ok(f.writer.tryAcquire());
      f.writer.release();
      lease.release();
      f.state.events.push('lease-released');
    } };
  };
  const firstClose = Promise.withResolvers<void>();
  let attempts = 0;
  f.input.connection.close = async () => {
    assert.ok(!f.writer.tryAcquire());
    if (++attempts === 1) { firstClose.resolve(); throw Error('disconnect incomplete'); }
    f.state.events.push('confirmed');
  };
  const outcome = f.start().then(() => 'unexpected success', error => String(error));
  await Promise.race([firstClose.promise, outcome.then(message => assert.fail(message))]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.events.at(-1), 'lease');
  t.mock.timers.tick(100);
  const result = await outcome;
  assert.deepEqual({ attempts, stopped: f.state.stopped, held: f.writer.isHeld(), order: f.state.events.slice(-3) },
    { attempts: 2, stopped: false, held: true, order: ['confirmed', 'lease-released', 'resume'] });
  assert.match(result, /transfer interrupted/);
});

test('stop releases the Host lease after a confirmed disconnect even when dispose fails', async t => {
  const f = fixture(t);
  const acquire = f.input.acquire;
  f.input.acquire = async check => {
    const lease = await acquire(check);
    return { ...lease, release() { lease.release(); f.state.events.push('lease-released'); } };
  };
  const runtime = await cutoverSharedTasks(f.input);
  t.mock.method(SharedTaskHost.prototype, 'dispose', async () => { throw Error('journal write failed'); });
  await assert.rejects(runtime.stop(), /journal write failed/);
  assert.deepEqual(f.state.events.slice(-2), ['host-close', 'lease-released']);
  assert.ok(f.writer.tryAcquire());
});

test('stop retains the Host lease while the disconnect is unconfirmed', async t => {
  const f = fixture(t);
  const acquire = f.input.acquire;
  f.input.acquire = async check => {
    const lease = await acquire(check);
    return { ...lease, release() { lease.release(); f.state.events.push('lease-released'); } };
  };
  let attempts = 0;
  f.input.connection.close = async () => {
    if (++attempts === 1) throw Error('disconnect incomplete');
    f.state.events.push('confirmed');
  };
  const runtime = await cutoverSharedTasks(f.input);
  await assert.rejects(runtime.stop(), /disconnect incomplete/);
  assert.equal(f.state.events.includes('lease-released'), false);
  await runtime.stop();
  assert.deepEqual(f.state.events.slice(-2), ['confirmed', 'lease-released']);
});

for (const status of ['active', 'archived'] as const) {
  test('cutover reconciles a pending local-close with its own authority when session is ' + status, async t => {
    const f = fixture(t);
    const { profile, owner, deviceId, db, network } = f.input;
    const baseRequest = network.legacyRequest;
    network.legacyRequest = async (url, options) => {
      if (url.endsWith('/share/close')) {
        f.state.calls.push(url);
        return { sharedTaskId: 'share', status: 'closed' };
      }
      return baseRequest(url, options);
    };
    const journal = createSharedTaskJournal(db);
    await journal.recordAuthority({
      sharedTaskId: 'share', sessionId: 'session', ownerAccountId: owner, hostDeviceId: deviceId,
      revision: 1, status: 'active',
      guests: [{ memberId: 'm', accountId: 'bob', version: 2, deviceIds: ['phone'] }],
    });
    const sql = new Database(path.join(profile, 'owner.sqlite'));
    try {
      sql.prepare(PREPARE_SHARED_TASKS_FOR_SESSION_SQL).run(7, 'session');
      if (status !== 'active') sql.prepare('UPDATE sessions SET status=? WHERE id=?').run(status, 'session');
      const [latest] = await journal.latest();
      assert.deepEqual([latest.terminal, latest.snapshot], [false, null]);

      await f.start();

      const markers = sql.prepare("SELECT terminal FROM shared_task_events WHERE kind='local-close'").pluck().all();
      assert.deepEqual(markers, status === 'active' ? [] : [1]);
      assert.equal(isSessionSharedTaskActive('session'), status === 'active');
      assert.equal(f.state.calls.some(url => url.endsWith('/share/close')), status === 'archived');
    } finally {
      sql.close();
    }
  });
}

for (const [name, rows] of [
  ['an orphan pending local-close', [['orphan', 'session', 0, 'local-close', null]]],
  ['a pending local-close for another account', [['foreign', 'session', 1, 'authority', 'eve'], ['foreign', 'session', 0, 'local-close', null]]],
  ['a pending local-close for another device', [['foreign', 'session', 1, 'authority', 'laptop'], ['foreign', 'session', 0, 'local-close', null]]],
  ['a non-terminal authority row without a snapshot', [['share', 'session', 9, 'authority', null]]],
] as const) {
  test('cutover refuses ' + name, async t => {
    const f = fixture(t);
    const sql = new Database(path.join(f.input.profile, 'owner.sqlite'));
    try {
      const insert = sql.prepare(
        'INSERT INTO shared_task_events (shared_task_id, session_id, revision, kind, terminal, snapshot, recorded_at) VALUES (?,?,?,?,0,?,1)',
      );
      for (const [task, session, revision, kind, who] of rows) {
        const snapshot = who && JSON.stringify({
          sharedTaskId: task, sessionId: session, revision, status: 'active', guests: [],
          ownerAccountId: who === 'eve' ? who : f.input.owner,
          hostDeviceId: who === 'laptop' ? who : f.input.deviceId,
        });
        insert.run(task, session, revision, kind, snapshot);
      }
      await assert.rejects(f.start(), /journal cannot be transferred/);
      assert.deepEqual(f.state.events, []);
      assert.ok(f.writer.isHeld());
    } finally {
      sql.close();
    }
  });
}
