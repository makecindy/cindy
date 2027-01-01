import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { DeviceLinkClient, ORCA_WORKER_ROLES_APPLY as apply, ORCA_WORKER_ROLES_GET as get, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import { normalizeSafeDirectorySpelling } from '../../desktop/src/main/worktree/gitExec.js';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { admitHostProfile } from './agent/handover-admission.js';
import { createInputQueue } from './agent/input-queue.mjs';
import { createWorkerRolesIdentity } from './agent/m10/workerRolesIdentity.js';
import { createHostOrca } from './agent/orca.js';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { createHostDeviceLink } from './device-link.js';
import { createEventHub } from './events.mjs';
import { resolveHostRegion } from './profile-path.mjs';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

const choice = { kind: 'remember', role: 'author', permission: 'auto', modelGroup: 'group', choice: { agent: 'pi', modelGroup: 'group' } };
const HOLD_REASON = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';

async function until(condition: () => boolean) {
  for (let turn = 0; turn < 200_000; turn++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not reached');
}

type Phone = { client: DeviceLinkClient; linked(): Promise<void> };

async function setup(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e1-delivery-')));
  const profileDir = path.join(base, 'CindyHost', resolveHostRegion());
  const importSource = path.join(base, 'retired');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(importSource);
  const appData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = base;
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'A' });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const sql = new Database(path.join(ownerDir, 'orca.sqlite'));
  sql.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'A');
  const owner = getActiveDataOwnerPushStamp();
  const hub = createEventHub();
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const held = () => input.isHeldForDesktop();
  const occupancy = await admitHostProfile(profileDir, path.join(profileDir, 'migrations'), {
    target: profileDir, importSource, assertCurrent() {},
    verifyRetirement: async (profile: string) => ({ profile, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  } as never, held);
  const admission = occupancy.admission!;
  const orca = createHostOrca({
    profileDir, ownerDir, input, current: () => getActiveDataOwnerPushStamp().dataOwnerId === 'A',
    getMaker: () => undefined, selection: { pendingSwitches: new Map() },
    selfDeviceId: () => 'host', publish: hub.publish, t: (key: string) => key,
  } as never);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  const host = createHostDeviceLink({
    profileDir, worktree: createHostWorktreeLifecycle(profileDir), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => input.isHeldForDesktop() ? input.profileHoldReason() : null,
    profileHoldGeneration: input.profileHoldGeneration,
    deviceDirectory: async () => ['host', 'phone'],
  } as never);
  const phones: DeviceLinkClient[] = [];
  const connectPhone = async (): Promise<Phone> => {
    const client = new DeviceLinkClient({ getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
      getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) } as never);
    phones.push(client);
    client.start();
    await until(() => client.getStatus() === 'online');
    return { client, async linked() {
      await client.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
    } };
  };
  t.after(async () => {
    for (const phone of phones) phone.stop();
    await host.stop();
    await relay.close();
    await orca.close();
    occupancy.release();
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    if (process.platform === 'linux') {
      if (appData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = appData;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  await orca.initialize();
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  const phone = await connectPhone();
  await phone.linked();
  await until(() => host.state().status === 'online');

  const state = {
    after: async () => {}, staged: () => {}, reply: () => false, mirrors: 0,
    legacySource: false, legacyAdmission: false, paired: true,
  };
  const view = {
    workerRolesOwnerId: orca.workerRolesOwnerId,
    workerRoles: {
      read: orca.workerRoles.read,
      async apply(...args: Parameters<typeof orca.workerRoles.apply>) {
        const result = await orca.workerRoles.apply(...args);
        await state.after();
        return result;
      },
    },
  };
  let source: { connection: object; assertCurrent(): void; assertDeliveryCurrent?(): void } | null = null;
  const roles = createWorkerRolesIdentity({
    profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, held,
    profileHoldGeneration: input.profileHoldGeneration, assertWritable: input.assertOrcaDispatchAllowed,
    isOwnerBoundaryPending: () => false, getOrca: () => view as never,
    admission: () => state.legacyAdmission
      ? { profile: admission.profile, assertCurrent: admission.assertCurrent }
      : admission,
    document: () => null,
    controller: peer => peer === 'phone' ? source : null,
    mirror(snapshot, stamp) { assert.deepEqual(stamp, owner); assert.equal(snapshot.roles[0]?.role, 'author'); ++state.mirrors; },
  });
  const file = path.join(ownerDir, 'orca-worker-creation.json');
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', (fd: number, bytes: Buffer, cb: (error?: Error | null) => void) =>
    write(fd, bytes, error => { state.staged(); cb(error); }));
  const send = (channel: typeof apply | typeof get = apply) => {
    const guard = host.captureRemoteAgentAccess('phone');
    const connection = {};
    source = state.legacySource
      ? { connection, assertCurrent: guard }
      : { connection, assertCurrent: guard, assertDeliveryCurrent: guard.assertDeliveryCurrent };
    return runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone', channel,
      assertWorkerPreferenceAccess() { if (!state.paired) throw new Error('[PERMISSION_DENIED] Worker preference access changed'); },
    }, () => roles.device(channel === apply ? [choice] : [], check => { state.reply = check; }));
  };
  const durable = () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).permissionMode === 'auto';
  return { host, input, occupancy, state, send, durable, connectPhone, relay, phones };
}

test('the delivery guard keeps every write check and tolerates only a same-account hold after commit', async t => {
  const f = await setup(t);
  const guard = f.host.captureRemoteAgentAccess('phone');
  guard();
  guard.assertDeliveryCurrent();
  f.input.holdForDesktop(HOLD_REASON);
  assert.throws(() => guard(), /HOST_PROFILE_IN_USE_BY_DESKTOP/);
  guard.assertDeliveryCurrent();
  assert.throws(() => f.host.captureRemoteAgentAccess('phone'), /HOST_PROFILE_IN_USE_BY_DESKTOP/);
});

test('a committed worker role is mirrored once', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.send(), { ok: true });
  assert.ok(f.durable());
  assert.equal(f.state.mirrors, 1);
  assert.equal(f.state.reply(), true);
});

test('a hold before the write leaves nothing on disk, mirrors nothing and answers only the same phone', async t => {
  const f = await setup(t);
  f.state.staged = () => f.input.holdForDesktop(HOLD_REASON);
  await assert.rejects(f.send(), /Profile held/);
  assert.equal(f.durable(), false);
  assert.equal(f.state.mirrors, 0);
  assert.equal(f.state.reply(), true);
  f.state.paired = false;
  assert.equal(f.state.reply(), false);
});

test('a same-account hold after the role is saved still delivers the receipt and mirrors once', async t => {
  const f = await setup(t);
  f.state.after = async () => { f.input.holdForDesktop(HOLD_REASON); };
  assert.deepEqual(await f.send(), { ok: true });
  assert.ok(f.durable());
  assert.equal(f.state.mirrors, 1);
  assert.equal(f.state.reply(), true);
  f.state.paired = false;
  assert.equal(f.state.reply(), false);
});

test('a worker role read keeps the original write-level reply check', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.send(), { ok: true });
  assert.partialDeepStrictEqual(await f.send(get), { roles: [{ role: 'author' }] });
  assert.equal(f.state.reply(), true);
  f.input.holdForDesktop(HOLD_REASON);
  assert.equal(f.state.reply(), false);
  await assert.rejects(async () => f.send(get), /HOST_PROFILE_IN_USE_BY_DESKTOP/);
  assert.equal(f.state.mirrors, 1);
});

const DELIVERY_REVOKED = /\[PERMISSION_DENIED\] Execution computer delivery is no longer authorized/;
const LINK_RETIRED = /\[NOT_FOUND\] Host account changed/;
const refusals: Record<string, [RegExp, (f: Awaited<ReturnType<typeof setup>>) => Promise<void>]> = {
  'the device link retires': [LINK_RETIRED, async f => { f.input.holdForDesktop(HOLD_REASON); await f.host.stop(); }],
  'the phone reconnects with the same device id': [DELIVERY_REVOKED, async f => {
    f.input.holdForDesktop(HOLD_REASON);
    const previous = f.phones.at(-1)!;
    f.relay.sockets.get('phone')!.terminate();
    previous.stop();
    const phone = await f.connectPhone();
    await phone.linked();
  }],
  'the account switches': [LINK_RETIRED, async f => { f.input.holdForDesktop(HOLD_REASON); commitVolatileAppSession('cloud', 'B', true); }],
  'the same account starts a new generation': [LINK_RETIRED, async f => { f.input.holdForDesktop(HOLD_REASON); commitVolatileAppSession('cloud', 'A', true); }],
  'the admission lease is released': [/HANDOVER_UNVERIFIED/, async f => { f.input.holdForDesktop(HOLD_REASON); f.occupancy.release(); }],
  'the phone authorization is revoked': [DELIVERY_REVOKED, async f => { await f.host.revoke('phone'); f.input.holdForDesktop(HOLD_REASON); }],
  'the controller source has no delivery port': [/HOST_PROFILE_IN_USE_BY_DESKTOP/, async f => { f.input.holdForDesktop(HOLD_REASON); }],
  'the admission lease has no delivery port': [/WRITER_STILL_RUNNING/, async f => { f.input.holdForDesktop(HOLD_REASON); }],
};

for (const [change, [reason, perturb]] of Object.entries(refusals)) {
  test(`a saved role is not delivered when ${change}`, async t => {
    const f = await setup(t);
    if (change === 'the controller source has no delivery port') f.state.legacySource = true;
    if (change === 'the admission lease has no delivery port') f.state.legacyAdmission = true;
    f.state.after = () => perturb(f);
    await assert.rejects(f.send(), reason);
    assert.ok(f.durable());
    assert.equal(f.state.mirrors, 0);
    assert.equal(f.state.reply(), false);
  });
}

test('device-link worktree probes never auto-trust an untrusted managed worktree when only its main repo is trusted', { timeout: 30_000 }, async t => {
  const f = await setup(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dl-trust-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const worktree = path.join(repo, '.cindy-worktrees', 'declined');
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-m', 'one');
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(repo, 'worktree', 'add', '-b', 'declined', worktree);

  const globalConfig = path.join(root, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '');
  const overrides = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  for (const [name, value] of Object.entries(overrides)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const repoEntry = normalizeSafeDirectorySpelling(repo);
  git(root, 'config', '--global', '--add', 'safe.directory', repoEntry);

  const phone = await f.connectPhone();
  await phone.linked();
  const detected = await phone.client.invoke('host', { channel: 'worktree:detect-cwd', args: [{ cwd: worktree }] });
  assert.equal(detected.ok, true, JSON.stringify(detected));
  assert.equal((detected.result as { isGitRepo?: boolean }).isGitRepo, false);
  const branches = await phone.client.invoke('host', { channel: 'worktree:list-branches', args: [{ baseRepo: worktree }] });
  assert.equal(branches.ok, false);
  const suggested = await phone.client.invoke('host', { channel: 'worktree:suggest-name', args: [{ baseRepo: worktree }] });
  assert.equal(suggested.ok, true, JSON.stringify(suggested));

  const trusted = git(root, 'config', '--global', '--get-all', 'safe.directory').split('\n');
  assert.deepEqual(trusted, [repoEntry]);
});
