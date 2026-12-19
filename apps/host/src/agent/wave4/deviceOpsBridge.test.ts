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
import { createSharedTaskClientHandoff } from '../../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { execFileSync, spawn } from 'node:child_process';
import { getTableColumns, getTableName } from 'drizzle-orm';
import type { IPty } from 'node-pty';
import { createOrcaCatalogAuthority } from '../../../../desktop/src/main/device-link/orcaCatalogAuthority.js';
import { captureReporterKey, createTrafficHourStore } from '../../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { createM10TerminalHandoff } from '../../../../desktop/src/main/host-window-adapters/m10TerminalHandoff.js';
import { sessions, schedules } from '../../../../desktop/src/main/localDb/schema.js';
import { configurePreRunNodeScriptSpawner } from '../../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { createHostSshPool } from '../../ssh/pool.js';
import { admitHostProfile } from '../handover-admission.js';
import { createWave4DeviceOpsBridge, type DeviceOpsPorts } from './deviceOpsBridge.js';

const choice = { kind: 'remember', role: 'author', permission: 'auto', modelGroup: 'group', choice: { agent: 'pi', modelGroup: 'group' } };
type Policy = 'split' | 'old' | 'minimal' | 'missing';

configurePreRunNodeScriptSpawner((script, cwd, env) => spawn(process.execPath, [script], {
  cwd, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true, detached: process.platform !== 'win32',
}));

async function setup(t: TestContext, policy: Policy = 'split') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-bridge-')));
  const profileDir = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'import');
  await fs.promises.mkdir(profileDir, { recursive: true });
  await fs.promises.mkdir(importSource);
  const env = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = {
    epoch: 1, service: 1, paired: true, writable: true, mirrors: 0, reply: () => false,
    after: () => {}, staged: () => {}, held: false, valid: true, document: new AbortController(),
  };
  const occupancy = await admitHostProfile(profileDir, path.join(profileDir, 'migrations'), {
    target: profileDir, importSource, assertCurrent() { assert.ok(state.valid); },
    verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed',
    }),
  }, () => state.held);
  const lease = occupancy.admission!;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'A', true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const sql = new Database(path.join(ownerDir, 'orca.sqlite'));
  for (const table of [sessions, schedules]) {
    const fields = Object.values(getTableColumns(table)).map(c => c.name + ' ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    sql.exec('CREATE TABLE ' + getTableName(table) + '(' + fields.join(',') + ')');
  }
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
  await orca.initialize();
  const reply = (check: () => boolean) => { state.reply = check; };
  const controller = new AbortController();
  const request: HostIpcHandlerContext = {
    caller: 'local', owner, callerDocument: 'doc', nativeHostInstance: 'native',
    signal: controller.signal, registerReplyCheck: reply, assertCallerAuthorized() { state.document.signal.throwIfAborted(); },
  };
  const link = {
    getConnectionEpoch: () => 1, onFrame() {}, onPresenceChanged() {}, onPeerRouteStateChanged() {},
    isOutboundExplicitlyClosed: () => false, connectionFor: () => link, getPeerLinkGeneration: () => state.epoch,
  };
  const catalog = createOrcaCatalogAuthority({ readClient: () => link as never, targetAllowed: () => state.paired });
  const hold = () => { state.held = true; input.holdForDesktop('hold'); };
  const resume = async () => { state.held = false; assert.equal(await input.releaseDesktopHold(), true); };
  const ports: DeviceOpsPorts = {
    profileDir, readOwnerStamp: getActiveDataOwnerPushStamp, heldReason: () => state.held ? 'paused' : null,
    profileHoldGeneration: input.profileHoldGeneration, assertWritable: input.assertOrcaDispatchAllowed,
    isOwnerBoundaryPending: () => false, orca: () => orca, admission: () => lease,
    maker: () => null, hostSsh: () => null, captureMaintenance: () => null,
    captureDocument: ctx => ctx === request ? {
      registration: { document: 'doc' }, signal: state.document.signal, assertCurrent: () => state.document.signal.throwIfAborted(),
    } : null,
    captureDeviceAuthority(peer, _access, authorize) {
      if (peer !== 'phone') return null;
      const service = state.service;
      const target = catalog.capture()(peer);
      const verify = () => { authorize(); assert.ok(target?.()); };
      const deliver = () => { verify(); assert.equal(state.service, service); };
      const check = () => { deliver(); assert.ok(state.writable); lease.assertCurrent(); };
      if (policy === 'missing') return { check } as never;
      return { check, assertDeliveryCurrent: policy === 'old' ? check : policy === 'minimal' ? verify : deliver };
    },
    mirror(snapshot, stamp) { assert.deepEqual(stamp, owner); assert.equal(snapshot.roles[0]?.role, 'author'); ++state.mirrors; },
  };
  const file = path.join(ownerDir, 'orca-worker-creation.json');
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    original(from, to);
    if (to === file) state.after();
  });
  const worktree = { getForSession: async () => null };
  ports.git = { getWorktree: () => worktree, isTurnRunning: () => false };
  const bridge = createWave4DeviceOpsBridge(ports);
  t.after(async () => {
    await bridge.close();
    await orca.close();
    clearCurrentDbClient(db);
    sql.close();
    occupancy.release();
    if (env === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const phone = (channel: string = apply) => runDeviceLinkInvokeContext({
    controllerDeviceId: 'phone', channel, assertWorkerPreferenceAccess() { assert.ok(state.paired); },
  }, () => bridge.deviceRoles(channel === apply ? [choice] : [], reply));
  return { state, hold, resume, phone, file, request, owner, ports, bridge, sql, db, profileDir, controller, lease, ownerDir };
}

for (const policy of ['split', 'old', 'minimal'] as const) {
  for (const mode of ['control', 'hold', 'retire', 'reconnect'] as const) {
    test('phone publication ' + policy + ' ' + mode, async t => {
      const f = await setup(t, policy);
      f.state.after = () => {
        if (mode !== 'control') f.hold();
        if (mode === 'retire') f.state.service++;
        if (mode === 'reconnect') f.state.epoch++;
      };
      const allowed = mode === 'control' || mode === 'hold' && policy !== 'old' || mode === 'retire' && policy === 'minimal';
      if (allowed) assert.deepEqual(await f.phone(), { ok: true });
      else await assert.rejects(f.phone());
      assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).permissionMode, 'auto');
      assert.equal(f.state.mirrors, Number(allowed));
      assert.equal(f.state.reply(), allowed);
    });
  }
}

test('incomplete E1 and missing runtime are rejected before any publication', async t => {
  const f = await setup(t, 'missing');
  await assert.rejects(f.phone());
  assert.equal(fs.existsSync(f.file), false);
  assert.throws(() => f.bridge.workers(f.request));
  assert.throws(() => f.bridge.terminal({}, 'phone'));
  await assert.rejects(f.bridge.startSharing());
});

for (const change of ['hold', 'write', 'device', 'release', 'owner', 'document'] as const) {
  test('staged permission cannot publish after ' + change, async t => {
    const f = await setup(t);
    const write = fs.writeFile;
    t.mock.method(fs, 'writeFile', (fd: number, bytes: Buffer, cb: (error?: Error | null) => void) =>
      write(fd, bytes, error => { f.state.staged(); cb(error); }));
    let staged = false;
    f.state.staged = () => {
      staged = true;
      if (change === 'hold') f.hold();
      if (change === 'write') f.state.writable = false;
      if (change === 'device') f.state.epoch++;
      if (change === 'release') f.lease.release();
      if (change === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'document') f.state.document.abort();
    };
    await assert.rejects(change === 'document' ? f.bridge.nativeRoles(f.request, apply, [choice]) : f.phone());
    assert.ok(staged);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(f.state.mirrors, 0);
  });
}

for (const change of ['legacy', 'owner', 'release', 'abort', 'document', 'cutover', 'ledger'] as const) {
  test('committed permissions refuse delivery on ' + change, async t => {
    const f = await setup(t);
    if (change === 'legacy') {
      const old = { profile: f.profileDir, assertCurrent: () => f.lease.assertCurrent() };
      f.ports.admission = () => old;
    }
    f.state.after = () => {
      if (change === 'legacy') f.hold();
      if (change === 'owner') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'release') f.lease.release();
      if (change === 'abort') f.controller.abort();
      if (change === 'document') f.state.document.abort();
      if (change === 'cutover') f.state.valid = false;
      if (change === 'ledger') f.ports.admission = () => ({ ...f.lease });
    };
    await assert.rejects(f.bridge.nativeRoles(f.request, apply, [choice]));
    assert.ok(fs.existsSync(f.file));
    assert.equal(f.state.mirrors, 0);
    assert.equal(f.state.reply(), false);
  });
}

test('remote read reply stays with the same connection after dispatch', async t => {
  const f = await setup(t);
  await f.phone();
  assert.partialDeepStrictEqual(await f.phone(get), { roles: [{ role: 'author' }] });
  assert.ok(f.state.reply());
  f.state.epoch++;
  assert.equal(f.state.reply(), false);
});

test('worker role read replies keep write-level hold and writability checks on phone and window entries', async t => {
  const f = await setup(t);
  await f.phone();
  assert.partialDeepStrictEqual(await f.phone(get), { roles: [{ role: 'author' }] });
  assert.equal(f.state.reply(), true);
  f.hold();
  assert.equal(f.state.reply(), false);
  await f.resume();
  assert.equal(f.state.reply(), false);
  assert.partialDeepStrictEqual(await f.phone(get), { roles: [{ role: 'author' }] });
  assert.equal(f.state.reply(), true);
  f.state.writable = false;
  assert.equal(f.state.reply(), false);
  f.state.writable = true;
  assert.partialDeepStrictEqual(await f.bridge.nativeRoles(f.request, get, []), { roles: [{ role: 'author' }] });
  assert.equal(f.state.reply(), true);
  f.hold();
  assert.equal(f.state.reply(), false);
  await f.resume();
  assert.equal(f.state.reply(), false);
  assert.partialDeepStrictEqual(await f.bridge.nativeRoles(f.request, get, []), { roles: [{ role: 'author' }] });
  assert.equal(f.state.reply(), true);
  f.state.document.abort();
  assert.equal(f.state.reply(), false);
  assert.equal(f.state.mirrors, 1);
});

async function terminalFixture(t: TestContext) {
  const f = await setup(t);
  const { state, ports, bridge, profileDir, owner } = f;
  const user = path.join(profileDir, 'config');
  await fs.promises.writeFile(user, 'Host studio\n  HostName fixture.invalid\n  User fixture\n');
  const pool = createHostSshPool({
    profileDir, configFiles: { user, managed: path.join(profileDir, 'managed') },
    db: getCurrentDbClientSnapshot, owner: getActiveDataOwnerPushStamp,
    profileHold: ports.heldReason, holdGeneration: ports.profileHoldGeneration,
    isOwnerBoundaryPending: ports.isOwnerBoundaryPending,
    requestWindow: async () => assert.fail('unexpected dial'),
    logger: { debug() {}, error() {}, info() {}, warn() {} },
  });
  ports.hostSsh = () => pool;
  t.after(() => pool.close());
  const opener = {}, target = {}, other = {};
  const origin = { owner: 'A', ownerGeneration: owner.ownerGeneration, signal: state.document.signal,
    assertCurrent() { state.document.signal.throwIfAborted(); } };
  const output: unknown[] = [];
  const events: string[] = [];
  const registration = new AbortController();
  const windows = createM10TerminalHandoff({
    select: async () => ({ ...origin, document: target, deliver: e => output.push(e) }),
    async present(doc, ticket) {
      assert.equal(windows.claim(other, ticket), false);
      assert.ok(windows.claim(doc, ticket));
    },
  });
  const effects = { spawned: 0, killed: 0, spawn() {}, refresh() {}, emit: (_data: string) => {} };
  ports.terminal = {
    windows, opener: doc => doc === opener ? { ...origin, document: doc, self: 'self' } : null,
    registration: deviceId => ({ deviceId, alias: 'studio', hostId: 'studio', state: 'ready',
      signal: registration.signal, assertCurrent() { registration.signal.throwIfAborted(); } }),
    async refresh() { effects.refresh(); },
    spawn(_cmd, args) {
      assert.deepEqual(args, ['studio']);
      effects.spawned++;
      effects.spawn();
      return {
        pid: 10, write(data: string) { events.push(data); }, resize(w: number, h: number) { events.push(w + 'x' + h); },
        kill() { effects.killed++; },
        onData(fn: (data: string) => void) { effects.emit = fn; return { dispose() {} }; },
        onExit() { return { dispose() {} }; },
      } as unknown as IPty;
    },
  };
  const open = async () => {
    const term = bridge.terminal(opener, 'phone');
    const generation = await term.open('Studio');
    const start = () => term.start(target, generation, 80, 24);
    return { term, generation, start };
  };
  return { ...f, open, target, other, output, events, effects, registration };
}

test('same alias and terminal document reopened rejects the old instance, generation and foreign window', async t => {
  const f = await terminalFixture(t);
  const first = await f.open();
  const id = await first.start();
  const next = await f.open();
  const active = await next.start();
  first.term.write(f.target, first.generation, id, 'retired');
  next.term.write(f.target, next.generation, id, 'old');
  next.term.resize(f.target, first.generation, active, 90, 26);
  next.term.write(f.other, next.generation, active, 'foreign');
  next.term.write(f.target, next.generation, active, '1');
  await Promise.resolve();
  next.term.resize(f.target, next.generation, active, 88, 26);
  next.term.write(f.target, next.generation, active, '2');
  await Promise.resolve();
  next.term.write(f.target, next.generation, active, 'queued');
  f.state.epoch++;
  await Promise.resolve();
  next.term.write(f.target, next.generation, active, 'reconnected');
  next.term.resize(f.target, next.generation, active, 99, 33);
  assert.deepEqual(f.events, ['1', '88x26', '2']);
  assert.equal(f.effects.spawned, 2);
});

for (const mode of ['reconnect', 'hold', 'released', 'registration', 'document'] as const) {
  test('terminal refresh invalidated before spawn by ' + mode, async t => {
    const f = await terminalFixture(t);
    const { start } = await f.open();
    f.effects.refresh = () => {
      if (mode === 'reconnect') f.state.epoch++;
      if (mode === 'hold') f.hold();
      if (mode === 'released') f.lease.release();
      if (mode === 'registration') f.registration.abort();
      if (mode === 'document') f.state.document.abort();
    };
    await assert.rejects(start());
    assert.equal(f.effects.spawned, 0);
  });
}

test('terminal held at spawn delivers the committed instance but rejects the next input', async t => {
  const f = await terminalFixture(t);
  const { term, start, generation } = await f.open();
  f.effects.spawn = f.hold;
  const id = await start();
  assert.ok(id);
  term.write(f.target, generation, id, 'late');
  assert.deepEqual(f.events, []);
});

test('traffic settles on disk only for the original reporter and owner', async t => {
  const f = await setup(t);
  const sender = {};
  const reporter = { owner: 'A', ownerGeneration: f.owner.ownerGeneration, reporter: 'window',
    generation: 1, stream: 'rtc', transport: 'direct-link' as const };
  const log = { warn: (message: string) => assert.fail(message) };
  f.ports.log = log;
  f.ports.captureReporter = s => s === sender ? reporter : null;
  const store = createTrafficHourStore(path.join(f.ownerDir, 'device-link', 'traffic-v1'), log);
  const endpoint = f.bridge.traffic(sender);
  const frame = { source: captureReporterKey(reporter), time: Date.now(), sequence: 1, sent: 3, received: 5 };
  await endpoint.report(frame);
  reporter.generation++;
  await assert.rejects(endpoint.report({ ...frame, sequence: 2, sent: 14 }));
  const next = f.bridge.traffic(sender);
  f.hold();
  await assert.rejects(next.report({ ...frame, source: captureReporterKey(reporter) }));
  assert.deepEqual((await store.read()).map(row => row.slice(1)), [[3, 5, 0, 0]]);
});

for (const mode of ['valid', 'revoked', 'hold'] as const) {
  test('hook for the bound session at spawn ' + mode, async t => {
    const f = await setup(t);
    const cwd = path.join(f.profileDir, 'session');
    const command = 'cindy-node-script "hook.cjs"';
    await fs.promises.mkdir(cwd);
    await fs.promises.writeFile(path.join(cwd, 'hook.cjs'), "process.stdin.resume(); require('node:fs').writeFileSync('ran', process.cwd());");
    f.sql.prepare("INSERT INTO sessions(id,working_dir,status,created_at) VALUES('local',?,'active',1)").run(cwd);
    f.sql.prepare("INSERT INTO schedules(id,target_session_id,working_dir,source,pre_run_hook_command) VALUES('task','local',?,'user',?)")
      .run(cwd, command);
    const marker = path.join(cwd, 'ran');
    const work = f.bridge.testHook(f.request, { command, targetSessionId: 'local', workingDir: cwd });
    if (mode === 'valid') {
      assert.equal((await work).exitCode, 0);
      assert.equal(fs.readFileSync(marker, 'utf8'), cwd);
    } else {
      if (mode === 'hold') f.hold();
      else f.state.document.abort();
      await assert.rejects(work);
      assert.equal(fs.existsSync(marker), false);
    }
  });
}

test('shared task cutover refuses commands during client drain and while the original link closes', async t => {
  const f = await setup(t);
  const profile = f.profileDir;
  const lock = createSqliteExclusiveFileLock(path.join(profile, 'device-link-ownership-A.lock.db'),
    name => new Database(name, { timeout: 0 }));
  assert.ok(lock.tryAcquire());
  t.after(() => lock.release());
  f.sql.exec(fs.readFileSync(new URL('../../../../desktop/drizzle/0114_shared_task_events.sql', import.meta.url), 'utf8'));
  const identity = { owner: 'A', ownerGeneration: f.owner.ownerGeneration, dbEpoch: 1, profile, deviceId: 'host', realm: 'global' } as const;
  const began = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let stopped = false, offline = false;
  const client = createSharedTaskClientHandoff({
    identity: () => identity, assertCurrent: () => assert.equal(f.state.valid, true),
    holdsWriter: () => lock.isHeld(),
    captureRuntime: () => ({
      async stopAndDrain() { began.resolve(); await drain.promise; stopped = true; },
      assertStopped() { assert.ok(stopped); },
    }),
    async disconnect(check) { check(); offline = true; }, disconnected: () => offline,
    releaseWriter(check) { check(); lock.release(); },
    async resume(check) { check(); assert.ok(lock.tryAcquire()); stopped = offline = false; },
  });
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => profile, preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run() });
  let onUpdateEntered: (() => void) | undefined;
  const wrappedSettings = {
    readDeviceLinkSettings: settings.readDeviceLinkSettings,
    updateDeviceLinkSetting: ((...args: Parameters<typeof settings.updateDeviceLinkSetting>) => {
      onUpdateEntered?.();
      return settings.updateDeviceLinkSetting(...args);
    }) as typeof settings.updateDeviceLinkSetting,
  };
  let holdAfterPublish = false;
  settings.onDeviceLinkSettingChanged(() => {
    if (holdAfterPublish) {
      holdAfterPublish = false;
      f.hold();
    }
  });
  const unexpected = (): never => assert.fail('unexpected external service');
  f.ports.sharedTasks = () => ({
    client, profile, owner: 'A', deviceId: 'host', db: f.db, settings: wrappedSettings,
    credentials: { encrypt: unexpected, decrypt: unexpected }, invitations: () => [],
    ownerGeneration: () => f.owner.ownerGeneration, dbEpoch: () => 1, holdGeneration: f.ports.profileHoldGeneration,
    assertOwner() { assert.equal(getActiveDataOwnerPushStamp().dataOwnerId, 'A'); },
    assertTransfer: f.ports.assertWritable,
    async acquire(check) { check(); assert.ok(!lock.isHeld() && offline); return f.lease; },
    network: {
      realm: 'global', serverRoot: 'https://fixture.invalid', app: 'cindy', allowLegacy: () => true,
      encryptedActive: () => false, service: () => null, member: () => null, displayName: () => 'A',
      identityCard: unexpected, fetch: unexpected, createWebSocket: unexpected,
      async legacyRequest(url, options) {
        assert.ok(options.isCurrent());
        assert.ok(url.endsWith('/shared-tasks'));
        return { sharedTasks: [] };
      },
    },
    connection: {
      owner: 'A', realm: 'global', deviceId: () => 'host', generation: () => f.state.epoch,
      hasCapability: () => true, async close() { closing.resolve(); await closed.promise; },
      scoped: { open: unexpected, session: unexpected, close: unexpected },
    },
    queue: () => undefined, interaction: () => undefined, changed: unexpected, revoke: unexpected, refreshFailed: unexpected,
  });
  const toggle = (guestDelegation: boolean) => f.bridge.sharedCommand(f.request, 'shared-task:account', { action: 'settings', guestDelegation });
  try {
    const ready = f.bridge.startSharing();
    await Promise.race([ready, began.promise]);
    await assert.rejects(toggle(true));
    await assert.rejects(f.bridge.startSharing());
    drain.resolve();
    await ready;
    await toggle(true);
    assert.equal(settings.readDeviceLinkSettings().sharedTaskGuestDelegation, true);
    const writeLock = path.join(profile, 'device-link-settings.json.lock');
    const entered = Promise.withResolvers<void>();
    onUpdateEntered = () => { onUpdateEntered = undefined; entered.resolve(); };
    fs.writeFileSync(writeLock, String(process.pid));
    const keepalive = setInterval(() => {}, 1000);
    try {
      const stale = toggle(false);
      await entered.promise;
      f.hold();
      await f.resume();
      fs.unlinkSync(writeLock);
      await assert.rejects(stale);
    } finally {
      clearInterval(keepalive);
      onUpdateEntered = undefined;
      fs.rmSync(writeLock, { force: true });
    }
    assert.equal(settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
    holdAfterPublish = true;
    assert.deepEqual(await toggle(false), { guestDelegation: false });
    assert.equal(settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);
    assert.equal(f.state.reply(), true);
    await assert.rejects(toggle(true));
    assert.equal(settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);
    await f.resume();
    assert.deepEqual(await toggle(true), { guestDelegation: true });
    assert.equal(settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
    const stop = f.bridge.close();
    await Promise.race([stop, closing.promise]);
    await assert.rejects(toggle(false));
    assert.equal(settings.readDeviceLinkSettings().sharedTaskGuestDelegation, true);
    closed.resolve();
    await stop;
  } finally { drain.resolve(); closed.resolve(); }
});

test('Git discard uses the active local session and refuses a replaced maker before the next write', async t => {
  const f = await setup(t);
  const repo = path.join(f.profileDir, 'repo');
  const scratch = path.join(repo, 'scratch.txt');
  await fs.promises.mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'initial');
  f.sql.prepare("INSERT INTO sessions(id,status,workspace_kind,working_dir,project_dir) VALUES ('task','idle','project',?,?)")
    .run(repo, repo);
  const maker = { getSession: () => null };
  f.ports.maker = () => maker;
  const discard = () => f.bridge.git(f.request, 'git-review:discard-file', {
    sessionId: 'task', targets: [{ path: 'scratch.txt', oldPath: null, source: 'unstaged' }],
  });
  await fs.promises.writeFile(scratch, 'first');
  await discard();
  assert.equal(fs.existsSync(scratch), false);
  await fs.promises.writeFile(scratch, 'next');
  const work = discard();
  f.ports.maker = () => ({ ...maker });
  await assert.rejects(work);
  assert.equal(fs.readFileSync(scratch, 'utf8'), 'next');
});
