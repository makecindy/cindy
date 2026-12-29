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
import {
  getWorkerPermissionOverrideMirror, getWorkerRolesMirror, setWorkerCreationPrefsCache,
} from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { createHostOrca } from '../orca.js';
import { createInputQueue } from '../input-queue.mjs';
import { createEventHub } from '../../events.mjs';
import { admitHostProfile } from '../handover-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createWorkerRoleRuntime, type WorkerRoleRuntimePorts } from './workerRoleRuntime.js';

const author = { kind: 'remember', role: 'author', permission: 'auto', modelGroup: 'group', choice: { agent: 'pi', modelGroup: 'group' } };
const editor = { kind: 'remember', role: 'editor', modelGroup: 'group' };

async function setup(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-role-runtime-')));
  const profileDir = path.join(root, 'CindyHost', 'global');
  const importSource = path.join(root, 'import');
  await fs.promises.mkdir(profileDir, { recursive: true });
  await fs.promises.mkdir(importSource);
  const env = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = {
    held: false, valid: true, paired: true, pending: false, connection: {}, document: {} as object,
    staged: () => {}, after: () => {}, reply: () => false, pushes: [] as string[],
  };
  const occupancy = await admitHostProfile(profileDir, path.join(profileDir, 'migrations'), {
    target: profileDir, importSource, assertCurrent() { assert.ok(state.valid); },
    verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed',
    }),
  }, () => state.held);
  const lease = occupancy.admission!;
  configureAppDataDir(root);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'A', true);
  setWorkerCreationPrefsCache({ roles: null, selection: null, workerPermissionMode: undefined, ownerStamp: undefined });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const sql = new Database(path.join(ownerDir, 'orca.sqlite'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  const owner = getActiveDataOwnerPushStamp();
  const hub = createEventHub();
  hub.subscribe((event: { type: string; channel?: string }) => { state.pushes.push(event.channel ?? event.type); });
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const build = () => createHostOrca({
    profileDir, ownerDir, input, current: () => getActiveDataOwnerPushStamp().dataOwnerId === 'A',
    getMaker: () => undefined, selection: { pendingSwitches: new Map() },
    selfDeviceId: () => 'host', publish: hub.publish, t: (key: string) => key,
  } as never);
  const orca = build();
  await orca.initialize();
  let liveOrca: ReturnType<typeof build> | null = orca;
  const controller = new AbortController();
  const window: HostIpcHandlerContext = {
    caller: 'local', owner, callerDocument: 'doc', nativeHostInstance: 'native', signal: controller.signal,
    registerReplyCheck: check => { state.reply = check; }, assertCallerAuthorized() { assert.ok(state.valid); },
  };
  const ports: WorkerRoleRuntimePorts = {
    profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => state.pending,
    profileHoldGeneration: input.profileHoldGeneration, assertWritable: input.assertOrcaDispatchAllowed,
    held: input.isHeldForDesktop, admission: () => lease, orca: () => liveOrca,
    document: request => request === window ? {
      connection: state.document, assertCurrent() { assert.equal(this.connection, state.document); },
    } : null,
    controller: peer => peer === 'phone' ? {
      connection: state.connection, assertCurrent() { assert.ok(state.paired); },
    } : null,
  };
  const runtime = createWorkerRoleRuntime(ports);
  const file = path.join(ownerDir, 'orca-worker-creation.json');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === file) state.after();
  });
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', (fd: number, bytes: Buffer, cb: (error?: Error | null) => void) =>
    write(fd, bytes, error => { state.staged(); cb(error); }));
  t.after(async () => {
    await orca.close();
    clearCurrentDbClient(db);
    sql.close();
    occupancy.release();
    if (env === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const reply = (check: () => boolean) => { state.reply = check; };
  const phone = (channel: string, args: unknown[] = channel === apply ? [author] : [], origin: Record<string, unknown> = {}) =>
    runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone', channel, assertWorkerPreferenceAccess() { assert.ok(state.paired); }, ...origin,
    } as never, () => runtime.device(args, reply));
  const replaceOrca = () => { liveOrca = build(); };
  const hold = () => { state.held = true; input.holdForDesktop('hold'); };
  return { state, runtime, ports, window, phone, file, owner, hold, replaceOrca, controller, lease, input, orca };
}

const persisted = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const pushedPreferences = (pushes: string[]) => pushes.filter(name => name.startsWith('maker:worker-'));

test('apply publishes once, mirrors once and a cold read returns the persisted roles on both entries', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.phone(apply), { ok: true });
  assert.equal(persisted(f.file).permissionMode, 'auto');
  const mirrored = getWorkerRolesMirror(f.owner);
  assert.equal(mirrored?.roles[0]?.role, 'author');
  assert.equal(f.state.reply(), true);
  assert.deepEqual(await f.runtime.native(f.window, apply, [editor]), { ok: true });
  assert.deepEqual(persisted(f.file).roles.map((entry: { role: string }) => entry.role).slice(0, 2), ['editor', 'author']);
  const fromWindow = await f.runtime.native(f.window, get, []);
  const fromPhone = await f.phone(get);
  assert.deepEqual(fromPhone, fromWindow);
  assert.deepEqual(getWorkerRolesMirror(f.owner), fromWindow);
  const cold = createWorkerRoleRuntime(f.ports);
  assert.deepEqual(await cold.native(f.window, get, []), fromWindow);
  assert.equal(persisted(f.file).defaults.permission, 'auto');
  assert.deepEqual(pushedPreferences(f.state.pushes), []);
});

test('a cold read creates no writer, no file and no mirror, and its reply refuses a new connection under the same id', async t => {
  const f = await setup(t);
  const roles = await f.phone(get) as { roles: Array<{ role: string }> };
  assert.ok(roles.roles.length > 0);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(getWorkerRolesMirror(f.owner), null);
  assert.equal(f.state.reply(), true);
  f.state.connection = {};
  assert.equal(f.state.reply(), false);
  await f.runtime.native(f.window, get, []);
  const earlier = f.state.reply;
  assert.equal(earlier(), true);
  f.state.document = {};
  assert.equal(earlier(), false);
  await f.runtime.native(f.window, get, []);
  assert.equal(f.state.reply(), true);
  assert.equal(earlier(), false);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(getWorkerRolesMirror(f.owner), null);
  assert.deepEqual(pushedPreferences(f.state.pushes), []);
});

for (const change of ['lease', 'account', 'orca', 'hold', 'boundary', 'retire'] as const) {
  test(`${change} before the atomic rename writes nothing and refuses the caller`, async t => {
    const f = await setup(t);
    let staged = false;
    f.state.staged = () => {
      staged = true;
      if (change === 'lease') f.lease.release();
      if (change === 'account') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'orca') f.replaceOrca();
      if (change === 'hold') f.hold();
      if (change === 'boundary') f.state.pending = true;
      if (change === 'retire') f.runtime.retire();
    };
    await assert.rejects(f.phone(apply));
    assert.ok(staged);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(getWorkerRolesMirror(f.owner), null);
    assert.equal(f.state.reply(), change === 'hold');
  });
}

for (const change of ['hold', 'account', 'disconnect', 'retire', 'abort'] as const) {
  test(`after the atomic rename ${change} ${change === 'hold' ? 'still delivers' : 'refuses delivery'}`, async t => {
    const f = await setup(t);
    f.state.after = () => {
      if (change === 'hold') f.hold();
      if (change === 'account') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'disconnect') f.state.document = {};
      if (change === 'retire') f.runtime.retire();
      if (change === 'abort') f.controller.abort();
    };
    const delivered = change === 'hold';
    if (delivered) assert.deepEqual(await f.runtime.native(f.window, apply, [author]), { ok: true });
    else await assert.rejects(f.runtime.native(f.window, apply, [author]));
    assert.equal(persisted(f.file).permissionMode, 'auto');
    assert.equal(f.state.reply(), delivered);
    assert.equal(getWorkerRolesMirror(f.owner)?.roles[0]?.role, delivered ? 'author' : undefined);
  });
}

test('a mirror for this account never stamps preferences that belong to another account', async t => {
  const f = await setup(t);
  setWorkerCreationPrefsCache({ ownerStamp: { dataOwnerId: 'B', ownerGeneration: f.owner.ownerGeneration }, workerPermissionMode: 'auto' });
  assert.deepEqual(await f.phone(apply), { ok: true });
  assert.equal(getWorkerPermissionOverrideMirror(f.owner), undefined);
  assert.equal(getWorkerRolesMirror(f.owner)?.roles[0]?.role, 'author');
  setWorkerCreationPrefsCache({ workerPermissionMode: 'bypassPermissions' });
  assert.deepEqual(await f.runtime.native(f.window, apply, [editor]), { ok: true });
  assert.equal(getWorkerPermissionOverrideMirror(f.owner), 'bypassPermissions');
  const before = getWorkerRolesMirror(f.owner);
  assert.throws(() => f.runtime.mirror({ roles: [] }, { dataOwnerId: 'B', ownerGeneration: f.owner.ownerGeneration }), /CONFLICT/);
  assert.throws(() => f.runtime.mirror({ roles: [] }, { ...f.owner, ownerGeneration: f.owner.ownerGeneration + 1 }), /CONFLICT/);
  assert.equal(getWorkerRolesMirror(f.owner), before);
});

test('unauthorised sources, other accounts and shared task devices never reach the writer', async t => {
  const f = await setup(t);
  await assert.rejects(f.runtime.native({ ...f.window }, apply, [author]));
  await assert.rejects(f.runtime.native({ ...f.window, nativeHostInstance: undefined }, apply, [author]));
  await assert.rejects(f.runtime.native(f.window, 'maker:worker-roles:forget' as never, [author]), /PRECONDITION_FAILED/);
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: apply } as never,
    () => f.runtime.native(f.window, apply, [author])));
  await assert.rejects(f.phone(apply, [author], { sharedTask: {} }));
  await assert.rejects(f.phone(apply, [author], { assertWorkerPreferenceAccess: undefined }));
  await assert.rejects(f.phone(apply, [author], { controllerDeviceId: 'tablet' }));
  await assert.rejects(f.phone(get, [], { channel: 'desktop-cmd:run' }));
  await assert.rejects(f.runtime.native({ ...f.window, owner: { dataOwnerId: 'B', ownerGeneration: f.owner.ownerGeneration } }, apply, [author]));
  f.state.paired = false;
  await assert.rejects(f.phone(apply));
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(getWorkerRolesMirror(f.owner), null);
});

test('a new generation of the same account is refused by a runtime bound to the earlier one', async t => {
  const f = await setup(t);
  commitVolatileAppSession('cloud', 'A', true);
  assert.notEqual(getActiveDataOwnerPushStamp().ownerGeneration, f.owner.ownerGeneration);
  Object.assign(f.window, { owner: getActiveDataOwnerPushStamp() });
  await assert.rejects(f.runtime.native(f.window, get, []), /OWNER_CHANGED/);
  await assert.rejects(f.phone(get), /OWNER_CHANGED/);
  await assert.rejects(f.phone(apply));
  assert.throws(() => f.runtime.mirror({ roles: [] }, f.owner), /OWNER_CHANGED/);
  assert.equal(getWorkerRolesMirror(f.owner), null);
  assert.equal(fs.existsSync(f.file), false);
});

test('a runtime without the original account database or Orca refuses to start', async t => {
  const f = await setup(t);
  assert.throws(() => createWorkerRoleRuntime({ ...f.ports, orca: () => null }), /PRECONDITION_FAILED/);
  assert.throws(() => createWorkerRoleRuntime({ ...f.ports, orca: () => ({ ...f.orca, workerRolesOwnerId: 'B' }) }), /PRECONDITION_FAILED/);
  assert.throws(() => createWorkerRoleRuntime({ ...f.ports, isOwnerBoundaryPending: () => true }), /PRECONDITION_FAILED/);
  const snapshot = getCurrentDbClientSnapshot()!;
  clearCurrentDbClient(snapshot.client);
  assert.throws(() => createWorkerRoleRuntime(f.ports), /PRECONDITION_FAILED/);
  await assert.rejects(f.runtime.native(f.window, get, []));
  setCurrentDbClient(snapshot.client, 'A');
  await assert.rejects(f.runtime.native(f.window, get, []));
  await assert.rejects(f.phone(get));
  await assert.rejects(f.runtime.native(f.window, apply, [author]));
  assert.equal(fs.existsSync(f.file), false);
});
