import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ORCA_WORKER_ROLES_APPLY as apply, ORCA_WORKER_ROLES_GET as get } from '@cindy/device-link';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createHostOrca } from '../orca.js';
import { createInputQueue } from '../input-queue.mjs';
import { createEventHub } from '../../events.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createWorkerRolesIdentity } from './workerRolesIdentity.js';

const choice = { kind: 'remember', role: 'author', permission: 'auto', modelGroup: 'group', choice: { agent: 'pi', modelGroup: 'group' } };

async function setup(t: TestContext) {
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm10-roles-')));
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'A', true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const sql = new Database(path.join(ownerDir, 'orca.sqlite'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  const owner = getActiveDataOwnerPushStamp();
  const hub = createEventHub();
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const orca = createHostOrca({
    profileDir, ownerDir, input, current: () => getActiveDataOwnerPushStamp().dataOwnerId === 'A',
    getMaker: () => undefined, selection: { pendingSwitches: new Map() },
    selfDeviceId: () => 'host', publish: hub.publish, t: (key: string) => key,
  } as never);
  t.after(async () => {
    await orca.close();
    clearCurrentDbClient(db);
    sql.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  await orca.initialize();
  const state = {
    connection: {}, document: {}, lease: true, paired: true, mirrors: 0, pending: false,
    after: () => {}, staged: () => {}, reply: () => false,
  };
  const reply = (check: () => boolean) => { state.reply = check; };
  const window: HostIpcHandlerContext = {
    caller: 'local', owner, callerDocument: 'doc', nativeHostInstance: 'native',
    signal: new AbortController().signal, registerReplyCheck: reply,
  };
  const roles = createWorkerRolesIdentity({
    profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, held: input.isHeldForDesktop,
    profileHoldGeneration: input.profileHoldGeneration, assertWritable: input.assertOrcaDispatchAllowed,
    isOwnerBoundaryPending: () => state.pending, getOrca: () => orca,
    admission: () => ({ profile: profileDir, assertCurrent() { if (!state.lease) throw new Error('lease'); } }),
    document: handle => handle === window ? { connection: state.document, assertCurrent() { assert.equal(this.connection, state.document); } } : null,
    controller: peer => peer === 'phone' ? { connection: state.connection, assertCurrent() { assert.ok(state.paired); } } : null,
    mirror(snapshot, stamp) { assert.deepEqual(stamp, owner); assert.equal(snapshot.roles[0]?.role, 'author'); ++state.mirrors; },
  });
  const file = path.join(ownerDir, 'orca-worker-creation.json');
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    original(from, to);
    if (to === file) state.after();
  });
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', (fd: number, bytes: Buffer, cb: (error?: Error | null) => void) =>
    write(fd, bytes, error => { state.staged(); cb(error); }));
  const phone = (channel: string, shared = false, verified = true) =>
    runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone', channel,
      ...(shared ? { sharedTask: {} as never } : {}),
      ...(verified ? { assertWorkerPreferenceAccess() { if (!state.paired) throw new Error('retired'); } } : {}),
    }, () => roles.device(channel === apply ? [choice] : [], reply));
  return { file, phone, state, roles, window, input };
}

test('paired phone can write without a window and both readers see the same saved role', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.phone(apply), { ok: true });
  assert.partialDeepStrictEqual(await f.phone(get), { roles: [{ role: 'author' }] });
  assert.partialDeepStrictEqual(await f.roles.native(f.window, get, []), { roles: [{ role: 'author' }] });
  await assert.rejects(f.roles.native({ ...f.window }, get, []));
  assert.deepEqual(await f.roles.native(f.window, apply, [choice]), { ok: true });
  assert.equal(f.state.mirrors, 2);
  for (const channel of [get, apply]) {
    await assert.rejects(f.phone(channel, true));
    await assert.rejects(f.phone(channel, false, false));
  }
  assert.equal(f.state.mirrors, 2);
});

for (const failure of ['reconnect', 'hold', 'lease', 'navigation', 'owner', 'boundary']) {
  test(`worker role staging rejects ${failure} without publication`, async t => {
    const f = await setup(t);
    f.state.staged = () => {
      if (failure === 'reconnect') f.state.connection = {};
      if (failure === 'navigation') f.state.document = {};
      if (failure === 'lease') f.state.lease = false;
      if (failure === 'hold') f.input.holdForDesktop('hold');
      if (failure === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (failure === 'boundary') f.state.pending = true;
    };
    await assert.rejects(failure === 'navigation' ? f.roles.native(f.window, apply, [choice]) : f.phone(apply));
    assert.ok(!fs.existsSync(f.file));
    assert.equal(f.state.mirrors, 0);
  });
}

for (const change of ['hold', 'lease', 'owner', 'reconnect', 'generation']) {
  test(`permission persisted before ${change} uses delivery authority only`, async t => {
    const f = await setup(t);
    f.state.after = () => {
      if (change === 'hold') f.input.holdForDesktop('hold');
      if (change === 'lease') f.state.lease = false;
      if (change === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'generation') commitVolatileAppSession('cloud', 'A', true);
      if (change === 'reconnect') f.state.connection = {};
    };
    if (change === 'hold') assert.deepEqual(await f.phone(apply), { ok: true });
    else await assert.rejects(f.phone(apply));
    assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).permissionMode, 'auto');
    assert.equal(f.state.reply(), change === 'hold');
    assert.equal(f.state.mirrors, Number(change === 'hold'));
    f.state.paired = false;
    assert.equal(f.state.reply(), false);
  });
}

test('a role read captured for the phone cannot be delivered to a new phone connection', async t => {
  const f = await setup(t);
  await f.phone(apply);
  const answer = await f.phone(get);
  assert.partialDeepStrictEqual(answer, { roles: [{ role: 'author' }] });
  assert.equal(f.state.reply(), true);
  f.state.connection = {};
  assert.equal(f.state.reply(), false);
  assert.equal(f.state.mirrors, 1);
});
