import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { configureUserDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createOwnerBoundaryStop, runOwnerBoundary } from '../agent/owner-boundary.ts';
import { finishHostShutdown } from '../finish-host-shutdown.ts';
import { installDevRenumbering } from '../test-support/renumber-dev.ts';
import { createHostLocalMode, readHostStartupMode } from './local-mode.ts';

const noop = () => {};
type Mode = 'signed-out' | 'local' | 'cloud';
async function fixture(t: TestContext) {
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-local-mode-')));
  let authorized = true;
  let occupancy = await acquireHostAdmission(profile, { verifyRetirement: async () => {}, fenceDatabases: async () => {},
    assertWritable: () => { if (!authorized) throw Error('Lease revoked'); } }, true);
  let lease = occupancy.admission!;
  const session = path.join(profile, 'app-session.json');
  const intent = path.join(profile, '.host-local-mode-transition.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', extra: 'preserve me' }));
  const rows = (id: string) => {
    const db = new DatabaseSync(ownerDatabasePath(profile, id), { readOnly: true });
    try { return db.prepare('SELECT value FROM history ORDER BY rowid').all().map(row => row.value); } finally { db.close(); }
  };
  for (const id of ['local-v1', 'A', 'B']) {
    const db = new DatabaseSync(ownerDatabasePath(profile, id));
    try { db.exec('CREATE TABLE history(value TEXT)'); db.prepare('INSERT INTO history VALUES (?)').run(id); }
    finally { db.close(); }
  }
  let active = { mode: 'local' as Mode, owner: 'local-v1' as string | null, generation: 1, dbEpoch: 1 };
  let connection: DatabaseSync | null = new DatabaseSync(ownerDatabasePath(profile, 'local-v1'));
  let frozen = false;
  const boundary = createOwnerBoundaryStop({ beginStop: noop });
  let fault = '';
  let drain = async () => {};
  let devices: Awaited<ReturnType<typeof installDevRenumbering>> | undefined;
  const prepared: string[] = [];
  const retired: string[] = [];
  const make = () => createHostLocalMode({
    profile, admission: () => lease, snapshot: () => active, boundary,
    async beginHostOwnerHandoff() {
      if (fault === 'handoff') throw Error('handoff unavailable');
      assert.equal(frozen, false); frozen = true; return () => { frozen = false; };
    },
    async drain(check) { await drain(); check(); },
    async closeRuntime(check) {
      check();
      if (fault === 'pending') throw Error('crash before closing');
      connection?.close(); connection = null;
    },
    async prepare(target, physical, check) {
      check();
      assert.equal(connection, null);
      if (target.owner) {
        // On macOS the reboot mock translates the simulated /.vol device in fs, but native SQLite bypasses fs.
        const directory = devices?.nativePath(physical) ?? physical;
        connection = new DatabaseSync(ownerDatabasePath(directory, target.owner), { readOnly: false });
      }
      prepared.push(target.mode);
    },
    verifyCloudOwner(owner) { assert.ok(['A', 'B'].includes(owner)); },
    async retireCloudSession(owner, check) { check(); retired.push(owner); },
    confirmNewLocalProfile: () => false,
    publish(target) {
      if (fault === 'committed') throw Error('crash before notifying');
      active = { ...target, generation: active.generation + 1, dbEpoch: active.dbEpoch + 1 };
    },
    state: () => active,
  });
  const capturedWrite = () => {
    const stamp = active.generation;
    return (value: string) => {
      if (frozen || stamp !== active.generation || !connection) throw Error('Retired');
      connection.prepare('INSERT INTO history VALUES (?)').run(value);
    };
  };
  t.after(() => { connection?.close(); occupancy.release(); fs.rmSync(profile, { recursive: true, force: true }); });
  function login(owner: string) {
    return runOwnerBoundary(boundary, {
      dispose: async () => { connection?.close(); connection = null; },
      afterDispose: async () => {
        connection = new DatabaseSync(ownerDatabasePath(profile, owner));
        fs.writeFileSync(session, JSON.stringify({ activeMode: 'cloud' }));
        active = { mode: 'cloud', owner, generation: active.generation + 1, dbEpoch: active.dbEpoch + 1 };
      },
    });
  }
  return { core: make(), login, retired, get lease() { return lease; }, session, intent, profile, rows, prepared, capturedWrite, boundary,
    setDrain: (next: typeof drain) => { drain = next; }, revoke: () => { authorized = false; },
    setFault: (next: string) => { fault = next; }, frozen: () => frozen,
    closeDatabase() { connection?.close(); connection = null; },
    async simulateRebootDevices() {
      devices = await installDevRenumbering(t, profile);
      return devices;
    },
    async readmitAfterReboot() {
      occupancy.release();
      occupancy = await acquireHostAdmission(profile, { verifyRetirement: async () => {}, fenceDatabases: async () => {},
        assertWritable: () => { if (!authorized) throw Error('Lease revoked'); } }, true);
      lease = occupancy.admission!;
    },
    restart() {
      connection?.close(); connection = null; frozen = false; fault = '';
      active = { mode: 'signed-out', owner: null, generation: 0, dbEpoch: 0 };
      return make();
    } };
}

test('drains the final offline write before changing owner and preserves separate account histories', async t => {
  const f = await fixture(t);
  const write = f.capturedWrite();
  assert.equal((await f.core.enterLocal(noop)).generation, 1);
  const started = Promise.withResolvers<void>();
  const lastWrite = Promise.withResolvers<void>();
  f.setDrain(async () => {
    started.resolve();
    await lastWrite.promise;
    const db = new DatabaseSync(ownerDatabasePath(f.profile, 'local-v1'));
    try { db.prepare('INSERT INTO history VALUES (?)').run('last admitted'); } finally { db.close(); }
  });
  const exit = f.core.exitLocal(noop);
  await Promise.race([started.promise, exit.then(() => { throw Error('published before drain'); })]);
  try {
    assert.throws(() => write('late'));
    assert.deepEqual(f.prepared, []);
    assert.equal(JSON.parse(fs.readFileSync(f.session, 'utf8')).activeMode, 'local');
  } finally { lastWrite.resolve(); }
  const cloudOrder: string[] = [];
  const cloud = runOwnerBoundary(f.boundary, { dispose: async () => { cloudOrder.push(...f.prepared); } });
  assert.equal((await exit).mode, 'signed-out');
  await cloud;
  assert.deepEqual(cloudOrder, ['signed-out']);
  await assert.rejects(f.core.exitLocal(noop), { code: 'PRECONDITION_FAILED' });
  f.setDrain(async () => {});
  assert.equal((await f.core.enterLocal(noop)).owner, 'local-v1');
  assert.throws(() => write('stale same-owner write'));
  assert.deepEqual(f.rows('local-v1'), ['local-v1', 'last admitted']);
  assert.deepEqual([f.rows('A'), f.rows('B')], [['A'], ['B']]);
  assert.equal(JSON.parse(fs.readFileSync(f.session, 'utf8')).extra, 'preserve me');
});

test('explicit local entry retires only the outgoing account across A, B and A again', async t => {
  const f = await fixture(t);
  await f.core.exitLocal(noop);
  await f.login('A');
  const fromFirstA = f.capturedWrite();
  fromFirstA('only A');
  await f.core.enterLocal(noop);
  await f.core.exitLocal(noop);
  await f.login('B');
  f.capturedWrite()('only B');
  await f.core.enterLocal(noop);
  await f.core.exitLocal(noop);
  await f.login('A');
  assert.throws(() => fromFirstA('late A'));
  assert.deepEqual(f.rows('local-v1'), ['local-v1']);
  assert.deepEqual([f.rows('A'), f.rows('B')], [['A', 'only A'], ['B', 'only B']]);
  assert.deepEqual(f.retired, ['A', 'B']);
});

test('revocation at drain rejects exit before any change to the session or databases', async t => {
  const f = await fixture(t);
  const before = fs.readFileSync(f.session);
  f.setDrain(async () => { f.revoke(); });
  await assert.rejects(f.core.exitLocal(noop), /Lease revoked/);
  assert.deepEqual(fs.readFileSync(f.session), before);
  assert.equal(fs.existsSync(f.intent), false);
  assert.deepEqual(f.prepared, []);
  assert.deepEqual([f.rows('local-v1'), f.rows('A'), f.rows('B')], [['local-v1'], ['A'], ['B']]);
});

for (const at of ['pending', 'committed']) {
  test('recovers a single writer after a crash at ' + at, async t => {
    const f = await fixture(t);
    f.setFault(at);
    await assert.rejects(f.core.exitLocal(noop), /crash/);
    assert.equal(f.frozen(), true);
    assert.throws(() => readHostStartupMode(f.profile, f.lease));
    const recovered = f.restart();
    const target = at === 'pending' ? 'local' : 'signed-out';
    assert.equal((await recovered.recover()).mode, target);
    assert.equal((await recovered.recover()).mode, target);
    assert.equal(f.frozen(), false);
    assert.equal(fs.existsSync(f.intent), false);
    assert.deepEqual(f.rows('local-v1'), ['local-v1']);
    assert.equal(readHostStartupMode(f.profile, f.lease), target);
  });
}

test('retains ambiguous intent and withholds write admission until the original mode is restored', async t => {
  const f = await fixture(t);
  f.setFault('pending');
  await assert.rejects(f.core.exitLocal(noop), /crash/);
  const recovered = f.restart();
  const previous = fs.readFileSync(f.session);
  fs.writeFileSync(f.session, '{"activeMode":"cloud"}');
  await assert.rejects(recovered.recover(), { code: 'PRECONDITION_FAILED' });
  assert.ok(f.frozen());
  await assert.rejects(f.login('B'), { code: 'PRECONDITION_FAILED' });
  assert.ok(fs.existsSync(f.intent));
  assert.deepEqual(f.prepared, []);
  fs.writeFileSync(f.session, previous);
  assert.equal((await recovered.recover()).mode, 'local');
});

test('a recovery that fails before reading the journal keeps account and local switches closed until recovery settles', async t => {
  const f = await fixture(t);
  f.setFault('pending');
  await assert.rejects(f.core.exitLocal(noop), /crash/);
  const recovered = f.restart();
  f.setFault('handoff');
  await assert.rejects(recovered.recover(), /handoff unavailable/);
  assert.equal(f.frozen(), false);
  await assert.rejects(f.login('B'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(recovered.enterLocal(noop), { code: 'PRECONDITION_FAILED' });
  assert.ok(fs.existsSync(f.intent));
  assert.deepEqual(f.prepared, []);
  f.setFault('');
  assert.equal((await recovered.recover()).mode, 'local');
  assert.equal(f.frozen(), false);
  assert.equal(fs.existsSync(f.intent), false);
  assert.equal((await f.login('B')).errors.length, 0);
});

test('rejects redirected metadata, local DB and a changed physical profile at drain', async t => {
  const f = await fixture(t);
  f.closeDatabase();
  const localDb = ownerDatabasePath(f.profile, 'local-v1');
  const otherDb = ownerDatabasePath(f.profile, 'A');
  for (const file of [localDb, f.session]) {
    fs.renameSync(file, file + '.saved');
    try {
      fs.symlinkSync(otherDb, file);
      assert.throws(() => readHostStartupMode(f.profile, f.lease));
    } finally { fs.rmSync(file, { force: true }); fs.renameSync(file + '.saved', file); }
  }
  const saved = f.profile + '-saved';
  f.setDrain(async () => { fs.renameSync(f.profile, saved); fs.mkdirSync(f.profile); });
  try {
    await assert.rejects(f.core.exitLocal(noop));
    if (fs.existsSync(saved)) assert.deepEqual(fs.readdirSync(f.profile), []);
  } finally {
    if (fs.existsSync(saved)) { fs.rmdirSync(f.profile); fs.renameSync(saved, f.profile); }
  }
  assert.deepEqual(f.rows('A'), ['A']);
});

test('account switch can await nested invalidation and finish shutdown without admitting a local switch', async t => {
  const f = await fixture(t);
  const order: string[] = [];
  const finishSwitch = Promise.withResolvers<void>();
  const outer = runOwnerBoundary(f.boundary, {
    async beforeDispose() {
      const inner = await runOwnerBoundary(f.boundary, { dispose: async () => { order.push('invalidate'); } });
      assert.deepEqual(inner.errors, []);
      await finishSwitch.promise;
    },
    dispose: async () => { order.push('switch'); },
  });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['invalidate']);
    await assert.rejects(f.core.exitLocal(noop), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(f.prepared, []);
  } finally { finishSwitch.resolve(); }
  assert.deepEqual((await outer).errors, []);
  await finishHostShutdown(f.boundary, { stopAccepting: async handoff => { await handoff; return { drained: true }; }, closeAllConnections: noop }, {
    handoff: async () => {}, prepare: async () => {}, dispose: async () => { order.push('shutdown'); },
    stopProxy: async () => {}, closeResources: noop, releaseService: noop,
  });
  assert.deepEqual(order, ['invalidate', 'switch', 'shutdown']);
});

test('overlapping local enter and exit prepare only a single writer and reject the stale generation', async t => {
  const f = await fixture(t);
  const draining = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.setDrain(async () => { draining.resolve(); await resume.promise; });
  const exit = f.core.exitLocal(noop);
  await draining.promise;
  const late = assert.rejects(f.core.enterLocal(noop), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.prepared, []);
  resume.resolve();
  assert.equal((await exit).mode, 'signed-out');
  await late;
  assert.deepEqual(f.prepared, ['signed-out']);
  await f.core.enterLocal(noop);
  assert.deepEqual(f.prepared, ['signed-out', 'local']);
});

test('recovery rejects a cloud account id in the local source of a pending intent', async t => {
  const f = await fixture(t);
  f.setFault('pending');
  await assert.rejects(f.core.exitLocal(noop), /crash/);
  const intent = JSON.parse(fs.readFileSync(f.intent, 'utf8'));
  intent.from.owner = 'A';
  fs.writeFileSync(f.intent, JSON.stringify(intent));
  const recovered = f.restart();
  await assert.rejects(recovered.recover(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.prepared, []);
  assert.deepEqual(f.rows('A'), ['A']);
  assert.deepEqual(f.rows('local-v1'), ['local-v1']);
  assert.ok(f.frozen());
});

test('invalidation queued during cloud-to-local drain skips stale teardown after cutover and still runs on drain abort', async t => {
  const f = await fixture(t);
  await f.login('A');
  let stopCount = 0;
  t.after(f.boundary.onStop(() => { stopCount += 1; }));

  let authClosed = false;
  let authEpoch = 1;
  const abortedDisposals: string[] = [];
  const queuedAbortInvalidations: Array<Promise<{ result: undefined; errors: unknown[] }>> = [];
  f.setDrain(async () => {
    const targetEpoch = authEpoch;
    queuedAbortInvalidations.push(runOwnerBoundary(f.boundary, {
      shouldRun: () => !authClosed && authEpoch === targetEpoch,
      beforeDispose: () => { authClosed = true; authEpoch += 1; },
      dispose: async () => { abortedDisposals.push('aborted-drain-invalidated'); },
    }));
    throw Error('drain aborted before closeRuntime');
  });
  await assert.rejects(f.core.enterLocal(noop), /drain aborted before closeRuntime/);
  assert.equal(queuedAbortInvalidations.length, 1);
  assert.deepEqual((await queuedAbortInvalidations[0]!).errors, []);
  assert.deepEqual(abortedDisposals, ['aborted-drain-invalidated']);
  assert.equal(stopCount, 1);

  authClosed = false;
  authEpoch += 1;
  const staleDisposals: string[] = [];
  const queuedStaleInvalidations: Array<Promise<{ result: undefined; errors: unknown[] }>> = [];
  const stopsBeforeCutover = stopCount;
  f.setDrain(async () => {
    const targetEpoch = authEpoch;
    queuedStaleInvalidations.push(runOwnerBoundary(f.boundary, {
      shouldRun: () => !authClosed && authEpoch === targetEpoch,
      beforeDispose: () => { staleDisposals.push('stale-before-dispose'); },
      dispose: async () => { staleDisposals.push('stale-dispose'); },
    }));
    authClosed = true;
    authEpoch += 1;
  });
  const entered = await f.core.enterLocal(noop);
  assert.equal(entered.mode, 'local');
  assert.equal(queuedStaleInvalidations.length, 1);
  assert.deepEqual((await queuedStaleInvalidations[0]!).errors, []);
  assert.deepEqual(staleDisposals, []);
  assert.equal(stopCount, stopsBeforeCutover + 1);
  assert.equal(readHostStartupMode(f.profile, f.lease), 'local');
});

test('supports local-mode profile operations under a startup-approved linked or ancestor-linked userData root and rejects unapproved or retargeted links', async t => {
  let previousUserDataDir: string | undefined;
  try {
    previousUserDataDir = getUserDataDir();
  } catch {
    previousUserDataDir = undefined;
  }
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-local-mode-link-')));
  const releases: Array<() => void> = [];
  t.after(() => {
    for (const release of releases.splice(0)) release();
    if (previousUserDataDir) configureUserDataDir(previousUserDataDir);
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const setupLinkedProfile = async (kind: 'root' | 'ancestor') => {
    const physicalBase = path.join(scratch, `${kind}-physical`);
    const alternateBase = path.join(scratch, `${kind}-alternate`);
    let configuredProfile: string;
    let physicalProfile: string;
    let linkToRetarget: string;
    let alternateTarget: string;
    if (kind === 'root') {
      fs.mkdirSync(physicalBase, { recursive: true });
      fs.mkdirSync(alternateBase, { recursive: true });
      configuredProfile = path.join(scratch, `${kind}-linked-profile`);
      physicalProfile = physicalBase;
      linkToRetarget = configuredProfile;
      alternateTarget = alternateBase;
      fs.symlinkSync(physicalBase, configuredProfile, dirLinkType);
    } else {
      const appData = path.join(scratch, `${kind}-appdata`);
      const roaming = path.join(appData, 'Roaming');
      fs.mkdirSync(appData, { recursive: true });
      fs.mkdirSync(path.join(physicalBase, 'Cindy'), { recursive: true });
      fs.mkdirSync(path.join(alternateBase, 'Cindy'), { recursive: true });
      fs.symlinkSync(physicalBase, roaming, dirLinkType);
      configuredProfile = path.join(roaming, 'Cindy');
      physicalProfile = path.join(physicalBase, 'Cindy');
      linkToRetarget = roaming;
      alternateTarget = alternateBase;
    }
    const db = new DatabaseSync(ownerDatabasePath(physicalProfile, 'local-v1'));
    try {
      db.exec('CREATE TABLE history(value TEXT)');
      db.prepare('INSERT INTO history VALUES (?)').run(kind);
    } finally {
      db.close();
    }
    fs.writeFileSync(path.join(physicalProfile, 'app-session.json'), JSON.stringify({ activeMode: 'local' }));
    configureUserDataDir(configuredProfile);
    const occupancy = await acquireHostAdmission(configuredProfile, {
      verifyRetirement: async () => {},
      fenceDatabases: async () => {},
      assertWritable: noop,
    }, true);
    releases.push(() => occupancy.release());
    return { configuredProfile, physicalProfile, linkToRetarget, alternateTarget, lease: occupancy.admission! };
  };

  for (const kind of ['root', 'ancestor'] as const) {
    const { configuredProfile, physicalProfile, linkToRetarget, alternateTarget, lease } = await setupLinkedProfile(kind);
    assert.equal(readHostStartupMode(configuredProfile, lease), 'local');

    let active = { mode: 'local' as Mode, owner: 'local-v1' as string | null, generation: 1, dbEpoch: 1 };
    const boundary = createOwnerBoundaryStop({ beginStop: noop });
    const core = createHostLocalMode({
      profile: configuredProfile,
      admission: () => lease,
      snapshot: () => active,
      boundary,
      async beginHostOwnerHandoff() { return noop; },
      async drain(check) { check(); },
      async closeRuntime(check) { check(); },
      async prepare(_target, _physical, check) { check(); },
      verifyCloudOwner: noop,
      async retireCloudSession(_owner, check) { check(); },
      confirmNewLocalProfile: () => false,
      publish(target) { active = { ...target, generation: active.generation + 1, dbEpoch: active.dbEpoch + 1 }; },
      state: () => active,
    });
    assert.equal((await core.exitLocal(noop)).mode, 'signed-out');
    assert.equal(JSON.parse(fs.readFileSync(path.join(physicalProfile, 'app-session.json'), 'utf8')).activeMode, 'signed-out');
    assert.equal(readHostStartupMode(configuredProfile, lease), 'signed-out');

    const unapproved = path.join(scratch, `${kind}-unapproved`);
    fs.symlinkSync(physicalProfile, unapproved, dirLinkType);
    assert.throws(() => readHostStartupMode(unapproved, lease), /Local profile transition requires recovery|Directory is redirected|Directory changed/);

    configureUserDataDir(path.join(scratch, `${kind}-other-profile`));
    assert.throws(() => readHostStartupMode(configuredProfile, lease), /Local profile transition requires recovery|Directory is redirected|Directory changed/);

    configureUserDataDir(configuredProfile);
    fs.unlinkSync(linkToRetarget);
    fs.symlinkSync(alternateTarget, linkToRetarget, dirLinkType);
    assert.throws(() => readHostStartupMode(configuredProfile, lease), /Local profile transition requires recovery|Directory is redirected|Directory changed|HANDOVER_UNVERIFIED/);
  }
});

test('recovers a pending local-mode transition after a reboot changes st_dev while still rejecting a replaced database or same-run dev drift',
  { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const dev = await f.simulateRebootDevices();
    f.setFault('pending');
    await assert.rejects(f.core.exitLocal(noop), /crash/);
    assert.equal(fs.existsSync(f.intent), true);

    const localDb = ownerDatabasePath(f.profile, 'local-v1');
    dev.bump([f.profile, localDb]);
    await f.readmitAfterReboot();

    const dbBytes = fs.readFileSync(localDb);
    fs.renameSync(localDb, localDb + '.orig');
    fs.writeFileSync(localDb, dbBytes);
    const withReplacedDb = f.restart();
    await assert.rejects(withReplacedDb.recover(), { code: 'PRECONDITION_FAILED' });
    fs.rmSync(localDb, { force: true });
    fs.renameSync(localDb + '.orig', localDb);

    const savedProfile = f.profile + '.orig';
    const savedSession = fs.readFileSync(f.session);
    const savedIntent = fs.readFileSync(f.intent);
    fs.renameSync(f.profile, savedProfile);
    fs.mkdirSync(f.profile, { mode: 0o700 });
    fs.writeFileSync(f.session, savedSession);
    fs.writeFileSync(f.intent, savedIntent);
    await f.readmitAfterReboot();
    await assert.rejects(f.restart().recover(), { code: 'PRECONDITION_FAILED' });
    fs.rmSync(f.profile, { recursive: true, force: true });
    fs.renameSync(savedProfile, f.profile);
    await f.readmitAfterReboot();

    const recovered = f.restart();
    assert.equal((await recovered.recover()).mode, 'local');
    assert.equal(fs.existsSync(f.intent), false);
    assert.equal(readHostStartupMode(f.profile, f.lease), 'local');

    f.setDrain(async () => { dev.bump([f.profile, localDb]); });
    await assert.rejects(recovered.exitLocal(noop), /PRECONDITION_FAILED|HANDOVER_UNVERIFIED/);
  });

test('recovers a legacy dev:ino local-mode transition file on the same dev',
  { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const profileStat = fs.lstatSync(f.profile, { bigint: true });
    const dbStat = fs.lstatSync(ownerDatabasePath(f.profile, 'local-v1'), { bigint: true });
    fs.writeFileSync(f.intent, JSON.stringify({
      version: 1,
      sequence: 2,
      phase: 'pending',
      from: { mode: 'local', owner: 'local-v1' },
      to: { mode: 'signed-out', owner: null },
      profile: `${profileStat.dev}:${profileStat.ino}`,
      localDatabase: `${dbStat.dev}:${dbStat.ino}`,
    }), { mode: 0o600 });

    const recovered = f.restart();
    assert.equal((await recovered.recover()).mode, 'local');
    assert.equal(fs.existsSync(f.intent), false);
    assert.equal(readHostStartupMode(f.profile, f.lease), 'local');
  });
