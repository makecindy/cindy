import { strict as assert } from 'node:assert';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import {
  beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { captureSessionControlLease } from '../agent/session-control-admission.js';
import { createHostSessionDirectories } from './session-control.js';
import { hostAssemblySources } from './wiring/index.js';
import { createSessionControlAdmission } from './wiring/services.js';

const roots: string[] = [];
after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });

async function occupyProfile(t: { after(fn: () => void): void }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'm0b-services-'));
  roots.push(dir);
  const occupancy = await acquireHostAdmission(dir, {
    async verifyRetirement() {},
    async fenceDatabases() {},
  }, true);
  t.after(() => occupancy.release());
  assert.ok(occupancy.admission);
  return { occupancy, lease: occupancy.admission, root: await realpath(dir) };
}

function ownerClock() {
  const state = { dataOwnerId: 'alice' as string | null, ownerGeneration: 1, boundary: false, reads: 0 };
  return {
    state,
    read: () => { state.reads++; return state.boundary ? null : { dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration }; },
    switchTo(owner: string | null) { state.dataOwnerId = owner; state.ownerGeneration++; },
  };
}

const noSignal = () => () => {};
const changed = /Session writer admission changed/;
const retired = /Session writer lease retired/;

test('session writer lease stays stable for one owner generation and refuses every later owner', async t => {
  const { lease, root } = await occupyProfile(t);
  const owner = ownerClock();
  const admission = createSessionControlAdmission(lease, owner.read, noSignal);
  assert.ok(admission);
  assert.equal(admission.profile, root);
  const first = admission.current();
  assert.ok(first);
  assert.equal(admission.current(), first);
  const checkFirst = captureSessionControlLease(admission, first);
  checkFirst();

  owner.switchTo('bob');
  assert.throws(checkFirst, changed);
  assert.throws(() => first.assertCurrent(), retired);
  const second = admission.current();
  assert.ok(second && second !== first);
  captureSessionControlLease(admission, second)();

  owner.switchTo('alice');
  const third = admission.current();
  assert.ok(third && third !== first && third !== second);
  assert.throws(checkFirst, changed);
  assert.throws(() => first.assertCurrent(), retired);
  assert.throws(() => second.assertCurrent(), retired);
  captureSessionControlLease(admission, third)();
});

test('a pending account boundary or signed-out owner withholds the lease and retires the old one', async t => {
  const { lease } = await occupyProfile(t);
  const owner = ownerClock();
  const admission = createSessionControlAdmission(lease, owner.read, noSignal)!;
  const before = admission.current()!;
  const check = captureSessionControlLease(admission, before);

  owner.state.boundary = true;
  assert.equal(admission.current(), null);
  assert.throws(() => captureSessionControlLease(admission), changed);
  owner.state.boundary = false;
  const after = admission.current();
  assert.ok(after && after !== before);
  assert.throws(check, changed);
  assert.throws(() => before.assertCurrent(), retired);

  owner.switchTo(null);
  assert.equal(admission.current(), null);
  assert.throws(() => after.assertCurrent(), retired);
});

test('releasing the profile lease stops the session writer without issuing a substitute', async t => {
  const { occupancy, lease } = await occupyProfile(t);
  const admission = createSessionControlAdmission(lease, ownerClock().read, noSignal)!;
  const current = admission.current()!;
  const check = captureSessionControlLease(admission, current);
  occupancy.release();
  assert.throws(check, (error: unknown) => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');
  assert.equal(admission.current(), current);
  assert.throws(() => captureSessionControlLease(admission), AdmissionError);
});

test('without a profile lease the session writer stays closed', () => {
  const owner = ownerClock();
  assert.equal(createSessionControlAdmission(null, owner.read, noSignal), undefined);
  assert.equal(createSessionControlAdmission(undefined, owner.read, noSignal), undefined);
  assert.throws(() => captureSessionControlLease(undefined), /Session writer admission is required/);
  assert.equal(owner.state.reads, 0);
});

test('the owner is read when a lease is requested, not when the admission is built', async t => {
  const { lease } = await occupyProfile(t);
  const owner = ownerClock();
  const admission = createSessionControlAdmission(lease, owner.read, noSignal)!;
  assert.equal(owner.state.reads, 0);
  owner.switchTo('bob');
  const issued = admission.current()!;
  owner.switchTo('alice');
  assert.throws(() => issued.assertCurrent(), retired);
  assert.notEqual(admission.current(), issued);
});

test('an owner switch while a write awaits is caught at the final write point', async t => {
  const { lease } = await occupyProfile(t);
  const owner = ownerClock();
  const admission = createSessionControlAdmission(lease, owner.read, noSignal)!;
  let committed = 0;
  const write = async (pause: Promise<void>) => {
    const check = captureSessionControlLease(admission);
    await pause;
    check();
    committed++;
  };
  let release!: () => void;
  const pending = write(new Promise<void>(resolve => { release = resolve; }));
  owner.switchTo('bob');
  owner.switchTo('alice');
  release();
  await assert.rejects(pending, changed);
  await write(Promise.resolve());
  assert.equal(committed, 1);
});

test('an account boundary that opens and closes between lease reads still retires a pending directory write', async t => {
  const { lease, root } = await occupyProfile(t);
  configureUserDataDir(root);
  commitVolatileAppSession('local');
  const db = new Database(path.join(root, 'sessions.sqlite'));
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, extra_dirs TEXT, writable_dirs TEXT)');
  db.prepare("INSERT INTO sessions VALUES ('task', NULL, '[]', '[]')").run();
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'directory-owner');
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  const admission = createSessionControlAdmission(lease,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated)!;
  t.after(() => admission.dispose());
  let reads = 0;
  const { setExtraDirs } = createHostSessionDirectories({
    admission: { profile: admission.profile, current: () => { reads++; return admission.current(); } },
    getMaker: () => null, profileHoldReason: () => null, profileHoldGeneration: () => 0,
    persistSessionFields: (id, patch, beforeDirectoryCommit) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
      broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
    }, id, patch, { beforeDirectoryCommit }),
  });
  const extraDirs = () => db.prepare('SELECT extra_dirs FROM sessions').pluck().get();
  await setExtraDirs('task', [root]);
  const granted = extraDirs();
  assert.notEqual(granted, '[]');

  const before = admission.current()!;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blocking = withSendToSessionLock('task', async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const pending = setExtraDirs('task', []);
  const owner = getActiveDataOwnerPushStamp();
  const readsBeforeBoundary = reads;
  beginAppSessionBoundary()();
  assert.equal(reads, readsBeforeBoundary);
  assert.deepEqual(getActiveDataOwnerPushStamp(), owner);
  assert.equal(isAppSessionBoundaryPending(), false);
  release.resolve();
  await blocking;
  await assert.rejects(pending, changed);
  assert.equal(extraDirs(), granted);
  assert.throws(() => before.assertCurrent(), retired);
  const after = admission.current();
  assert.ok(after && after !== before);
  await setExtraDirs('task', []);
  assert.equal(extraDirs(), '[]');
});

test('disposing the admission withdraws its invalidation listener and issues no further lease', async t => {
  const { lease } = await occupyProfile(t);
  const listeners = new Set<() => void>();
  const admission = createSessionControlAdmission(lease, ownerClock().read, listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  })!;
  assert.equal(listeners.size, 1);
  const issued = admission.current()!;
  for (const listener of listeners) listener();
  assert.throws(() => issued.assertCurrent(), retired);
  assert.notEqual(admission.current(), issued);
  admission.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(admission.current(), null);
});

const retirableInstances = [
  'account', 'accountUser', 'agentGraph', 'byokProjection', 'claudeStartupProbe', 'companionAssembly',
  'currentDeviceId', 'currentSessionToken', 'documentScope', 'groupEntry', 'hostSsh', 'orca',
  'platformClient', 'plugins', 'providerConfig', 'recoverSkillInstalls', 'telegram',
];

test('assembly reads retirable account, database and provider instances only when a request needs them', () => {
  const reads = new Set<string>();
  const live: Record<string, unknown> = {
    account: { authenticated: true, realm: 'cn' },
    accountUser: { id: 'alice' },
    runtime: { owner: 'alice', state: 'ready' },
    currentSessionToken: 'token-a',
    currentDeviceId: 'device-a',
  };
  const stub = (): unknown => new Proxy(function stubbed() {}, {
    get: (_target, key) => key === 'then' ? undefined : stub(),
    apply: () => stub(),
  });
  const ports = new Proxy({}, {
    get(_target, key) {
      reads.add(String(key));
      return key in live ? live[key as string] : stub();
    },
  });
  const sources = hostAssemblySources(ports as never);
  assert.deepEqual(retirableInstances.filter(key => reads.has(key)), []);

  live.account = { authenticated: false, realm: 'global' };
  live.accountUser = null;
  live.currentSessionToken = null;
  live.currentDeviceId = 'device-b';
  assert.deepEqual(sources.readAccountSnapshot?.(), {
    authenticated: false, realm: 'global', accountOwner: null, runtimeOwner: 'alice', token: null, device: 'device-b',
  });
});
