import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { bindTaskRestoreRetention } from '../task-restore.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources, type BatchTwoPorts } from './runtimeOwners.js';
import { completeProductionOwnerStartup } from '../../assembly/production-owner-startup.js';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import Database from 'better-sqlite3';
import { SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { isSessionSharedTaskActive } from '../../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { createSharedTaskClientHandoff } from '../../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { acquireSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { captureSharedTaskDeletion, createWave4DeviceOpsBridge } from './deviceOpsBridge.js';

const ids = ['unused', 'patch', 'project'];
const actions = ['discard-unused', 'patch-meta', 'project-archive'];
function unexpected(): never { throw new Error('Unexpected operation'); }
let migrated: Buffer | undefined;

async function fixture(context: TestContext, start: boolean | 'different-lease' = true) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shared-records-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const ownerId = 'record-owner';
  const state = { held: false, generation: 0, link: 1, transferred: false, disconnected: false, afterCommit: undefined as (() => void) | undefined };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'),
    assertCurrent: () => assert.ok(fs.existsSync(profile)), async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const file = ownerDatabasePath(profile, ownerId);
  if (migrated) fs.writeFileSync(file, migrated);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const raw = opened.db;
  migrated ??= raw.serialize();
  const client = createDbClientForHandle(opened);
  const member = client.withMemberDatabase!;
  client.withMemberDatabase = work => {
    const result = member(work);
    state.afterCommit?.();
    return result;
  };
  setCurrentDbClient(client, ownerId);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); raw.close(); });
  t.after(bindTaskRestoreRetention());

  const insert = raw.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active','desktop','project','cc',1,1)");
  for (const id of ids) insert.run(id, id, root, root);
  fs.writeFileSync(path.join(profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId, transitionId: 'shared-record', updatedAt: Date.now(),
  }));
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const database = getCurrentDbClientSnapshot()!;
  const owner = getActiveDataOwnerPushStamp();
  const queue = { profileHoldGeneration: () => state.generation };
  const originalLease = gate.admission;
  const live = { owner, queue, graph: {}, realm: 'global', database, originalLease };
  const authority = { profileDir: profile, admission: () => live.originalLease, ...queue,
    heldReason: () => state.held ? 'held' : null, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false, assertWritable: () => live.originalLease.assertCurrent(),
    maker: () => null, orca: () => null };
  const lock = createSqliteExclusiveFileLock(path.join(profile, 'device-link-ownership-' + ownerId + '.lock.db'),
    file => new Database(file, { timeout: 0 }));
  assert.ok(lock.tryAcquire());
  t.after(() => lock.release());
  const identity = { profile, owner: ownerId, ownerGeneration: owner.ownerGeneration,
    deviceId: 'device', dbEpoch: database.clientEpoch, realm: 'global' } as const;
  const handoff = createSharedTaskClientHandoff({
    identity: () => identity, assertCurrent: authority.assertWritable, holdsWriter: () => lock.isHeld(),
    captureRuntime: () => ({
      async stopAndDrain() { state.transferred = true; },
      assertStopped() { assert.ok(state.transferred); },
    }),
    async disconnect(check) { check(); state.disconnected = true; },
    disconnected: () => state.disconnected,
    releaseWriter(check) { check(); lock.release(); },
    async resume(check) { check(); assert.ok(lock.tryAcquire()); state.transferred = state.disconnected = false; },
  });
  const snapshots = ids.map(sessionId => ({ sharedTaskId: 'share-' + sessionId, sessionId,
    ownerAccountId: ownerId, hostDeviceId: 'device', status: 'active', revision: 1, title: sessionId, guests: [] }));
  const closed: string[] = [], changes: string[] = [];
  const bridge = createWave4DeviceOpsBridge({
    ...authority, captureDocument: unexpected, hostSsh: unexpected, captureMaintenance: unexpected, captureDeviceAuthority: unexpected,
    sharedTasks: () => ({
      client: handoff, profile, owner: ownerId, deviceId: 'device', db: client,
      settings: createDeviceLinkSettingsStore({ getUserDataDir: () => profile, preserveUnreadable: true,
        withAvailabilityPolicyMutation: async (_scope, run) => run() }),
      credentials: { encrypt: unexpected, decrypt: unexpected }, invitations: () => [],
      ownerGeneration: () => owner.ownerGeneration, dbEpoch: () => database.clientEpoch,
      holdGeneration: queue.profileHoldGeneration, assertTransfer: authority.assertWritable,
      assertOwner() { assert.equal(getCurrentDbClientSnapshot(), database); },
      async acquire(check) { check(); assert.ok(!lock.isHeld() && state.disconnected); return start === 'different-lease' ? { ...originalLease } : originalLease; },
      network: { realm: 'global', serverRoot: 'https://fixture.invalid', member: () => null, service: () => null,
        allowLegacy: () => true, encryptedActive: () => false, app: 'cindy', displayName: () => 'Test',
        identityCard: unexpected, createWebSocket: unexpected, fetch: unexpected, async legacyRequest(url, options) {
          assert.ok(options.isCurrent());
          if (url.endsWith('/shared-tasks')) return { sharedTasks: snapshots };
          for (const row of snapshots) {
            if (url.endsWith('/' + row.sharedTaskId)) return row;
            if (url.endsWith('/' + row.sharedTaskId + '/close')) return { sharedTaskId: row.sharedTaskId, status: 'closed' };
          }
          return unexpected();
        } },
      connection: { owner: ownerId, realm: 'global', deviceId: () => 'device', generation: () => state.link,
        hasCapability: name => name === SHARED_TASK_CAPABILITY, async close() { state.link++; },
        scoped: { open: unexpected, session: unexpected, close: unexpected } },
      queue: () => undefined, interaction: () => undefined, changed: id => changes.push(id),
      revoke: id => closed.push(id), refreshFailed: unexpected,
    }),
  });
  t.after(bridge.close);
  if (start) await bridge.startSharing();
  const documents = createRequestDocumentRegistry();
  const owners = createWave4RuntimeOwners({ ...authority, instanceId: 'host',
    captureDocument: (req, lease) => documents.capture(req, getActiveDataOwnerPushStamp, lease) });
  t.after(owners.retire);
  const effects: string[] = [];
  const second: Pick<BatchTwoPorts, 'records' | 'publish' | 'captureDeviceAuthority'> = {
    records: { busy: () => false }, publish: event => effects.push(String(event.type)), captureDeviceAuthority: unexpected,
  };
  const sources: Wave4OwnerSources = { current: () => originalLease === live.originalLease, rotate: unexpected,
    im: { official: () => null }, batch: { realm: () => live.realm }, second: second as BatchTwoPorts };
  const registration = completeProductionOwnerStartup(await owners.beginStartup(), sources, {
    ...live, current: () => live, registerWave4OwnerPorts: owners.registerOwnerPorts, captureWave4: owners.capture,
    captureSharedTasks: () => captureSharedTaskDeletion(live),
    worktrees: createHostWorktreeLifecycle(profile), assertWritable: authority.assertWritable,
    finalization: {
      orca: { endTeam: unexpected }, closeRuntime: unexpected,
      markManuallyRenamed: id => effects.push('title:' + id), pinned: id => effects.push('pinned:' + id),
      async drainHistories() { effects.push('drain'); }, async clearAttention(id) { effects.push('attention:' + id); },
      async softDelete(id, check) { check(); effects.push('deleted:' + id); },
    },
  });
  const checks: Array<() => boolean> = [];
  function dispatch(action: string) {
    const controller = new AbortController();
    const req: HostIpcHandlerContext = {
      caller: 'local', owner, signal: controller.signal, callerDocument: 'doc', nativeHostInstance: 'host',
      assertCallerAuthorized: () => controller.signal.throwIfAborted(), registerReplyCheck: check => checks.push(check),
      onReplyFinished: done => t.after(done),
    };
    documents.bindAuthenticatedRequest(req, { document: 'doc', owner, connection: Symbol(), signal: controller.signal });
    const args = action === 'patch-meta' ? ['patch', { status: 'archived', title: 'new' }]
      : action === 'discard-unused' ? ['unused']
      : [{ directory: root, operation: 'apply', action: 'archiveOnRemoval', sessionId: 'project' }];
    const op = owners.capture(req)!.operation('records', 'local-db:sessions:' + action)!;
    return () => op(args);
  }
  const status = () => ids.map(id => raw.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(id));
  const journal = () => raw.prepare("SELECT session_id, terminal FROM shared_task_events WHERE kind='local-close' ORDER BY session_id").all();
  return { live, profile, state, bridge, registration, effects, closed, checks, dispatch, status, journal,
    hold() { state.held = true; state.generation++; } };
}

test('one cutover and registration finalize all three terminal writes in the original database', async t => {
  const f = await fixture(t);
  const handle = captureSharedTaskDeletion(f.live)!;
  assert.deepEqual(Object.keys(handle), ['withSessionDeletion']);
  assert.ok(Object.isFrozen(handle));
  assert.ok(ids.every(isSessionSharedTaskActive));
  for (const action of actions) await f.dispatch(action)();
  assert.ok(!ids.some(isSessionSharedTaskActive));
  assert.deepEqual(f.status(), ['deleted', 'archived', 'archived']);
  assert.deepEqual(f.journal(), [...ids].sort().map(session_id => ({ session_id, terminal: 1 })));
  assert.deepEqual(f.closed.sort(), ids.map(id => 'share-' + id).sort());
  assert.ok(f.effects.includes('deleted:unused') && f.effects.includes('title:patch'));
  assert.ok(f.checks.length && f.checks.every(check => check()));
  await f.registration.dispose();
  assert.ok(f.checks.every(check => !check()));
});

test('missing handoff denies destructive writes even when sharing starts later', async t => {
  const f = await fixture(t, false);
  assert.equal(captureSharedTaskDeletion(f.live), undefined);
  await f.bridge.startSharing();
  for (const action of actions) await assert.rejects(f.dispatch(action)(), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(f.status(), ['active', 'active', 'active']);
  assert.deepEqual(f.journal(), []);
});

test('only matching owner, epoch, realm, lease and database can claim the projection', async t => {
  const f = await fixture(t);
  const { owner, database, originalLease } = f.live;
  const resolve = (patch: Partial<typeof f.live>) => captureSharedTaskDeletion({ ...f.live, ...patch });
  assert.ok(resolve({}));
  assert.equal(resolve({ owner: { ...owner, dataOwnerId: 'other' } }), undefined);
  assert.equal(resolve({ owner: { ...owner, ownerGeneration: owner.ownerGeneration + 1 } }), undefined);
  assert.equal(resolve({ realm: 'cn' }), undefined);
  assert.equal(resolve({ database: { ...database } }), undefined);
  assert.equal(resolve({ originalLease: { ...originalLease } }), undefined);
  const handle = resolve({})!;
  const caller = { kind: 'document', owner: database.userId, assertCurrent: originalLease.assertCurrent } as const;
  for (const invalid of [{ ...caller, owner: 'other' }, { ...caller, kind: 'paired' as const }])
    await assert.rejects(async () => handle.withSessionDeletion(invalid, 'patch', unexpected), /PRECONDITION_FAILED/);
  const closing = f.bridge.close();
  assert.equal(resolve({}), undefined);
  await assert.rejects(async () => handle.withSessionDeletion(caller, 'patch', unexpected));
  await closing;
  assert.deepEqual(f.journal(), []);
});

for (const reason of ['hold', 'owner', 'generation', 'link', 'database', 'lease', 'retire'] as const) {
  test('queued record cannot delete or close after ' + reason, async t => {
    const f = await fixture(t);
    const release = await acquireSendToSessionLock('unused');
    const op = f.dispatch('discard-unused');
    const work = op();
    const rejected = assert.rejects(work);
    try {
      switch (reason) {
        case 'hold': f.hold(); break;
        case 'owner': configureHostOwner({ userDataDir: f.profile, ownerId: 'other' }); break;
        case 'generation': configureHostOwner({ userDataDir: f.profile, ownerId: f.live.database.userId }); break;
        case 'link': f.state.link++; break;
        case 'database': setCurrentDbClient(f.live.database.client, f.live.database.userId); break;
        case 'lease': f.live.originalLease.release(); break;
        case 'retire': void f.registration.dispose(); break;
      }
    } finally { release(); }
    await rejected;
    assert.deepEqual(f.status(), ['active', 'active', 'active']);
    assert.deepEqual(f.journal(), []);
    assert.deepEqual(f.closed, []);
    if (reason !== 'hold' && reason !== 'retire') assert.equal(captureSharedTaskDeletion(f.live), undefined);
  });
}

test('hold after the session commit keeps the receipt and prevents further writes', async t => {
  const f = await fixture(t);
  const terminal = [{ session_id: 'patch', terminal: 1 }];
  f.state.afterCommit = () => {
    if (f.status()[1] !== 'archived') return;
    assert.deepEqual(f.journal(), terminal);
    f.hold();
  };
  await f.dispatch('patch-meta')();
  assert.equal(f.state.held, true);
  assert.equal(f.status()[1], 'archived');
  assert.ok(f.checks.length && f.checks.every(check => check()));
  assert.deepEqual(f.journal(), terminal);
  assert.deepEqual(f.closed, []);
  for (const action of actions) await assert.rejects(async () => f.dispatch(action)());
  assert.deepEqual(f.status(), ['active', 'archived', 'active']);
});

test('a different admission from the transfer cannot authorize record finalization', async t => {
  const f = await fixture(t, 'different-lease');
  assert.ok(ids.every(isSessionSharedTaskActive));
  assert.equal(captureSharedTaskDeletion(f.live), undefined);
  await assert.rejects(f.dispatch('discard-unused')(), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual(f.status(), ['active', 'active', 'active']);
  assert.deepEqual(f.journal(), []);
});
