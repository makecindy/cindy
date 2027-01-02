import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync, type FSWatcher } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { settleLocalProfileMigrationLock, withLocalProfileMigrationStartupBarrier } from '../../../desktop/src/main/localProfileDataMigration.js';
import { admitHostProfile } from './handover-admission.js';
import { settleHostStop } from './hostStopCore.js';
import { acquireDesktopStartupBarrier } from './platform-startup-barrier.js';
import { captureCutoverStartup, monitorOriginalRegistration, openProductionCutover } from './production-cutover.js';
import { createCoexistenceMonitor } from './profile-coexistence.js';
import { observeProfileLoss } from './profile-loss.js';

type Loss = Parameters<Parameters<typeof observeProfileLoss>[1]>[0];
const registrationName = 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite';
const onMac = { skip: process.platform !== 'darwin', timeout: 20_000 };
const quick = { checkMs: 5, reopenMs: 40, giveUpMs: 60_000 };

async function until(done: () => boolean) {
  // real-wait: timers and child processes under test run on the real clock
  for (const deadline = performance.now() + 5_000; !done(); await delay(5)) assert.ok(performance.now() < deadline, 'timed out');
}

function profileDirectory(t: TestContext) {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'profile-loss-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  return profile;
}

function watchService(t: TestContext) {
  const original = fs.watch;
  const open = new Set<FSWatcher>();
  const service = { down: false, opened: 0, open, stop() { service.down = true; for (const watcher of [...open]) fail(watcher); } };
  const fail = (watcher: FSWatcher) => {
    if (!open.delete(watcher)) return;
    watcher.emit('error', Object.assign(new Error("EMFILE: too many open files, watch '/private/profile'"), { code: 'EMFILE' }));
  };
  fs.watch = ((...args: Parameters<typeof original>) => {
    const watcher = original(...args);
    service.opened++;
    open.add(watcher);
    watcher.once('close', () => open.delete(watcher));
    if (service.down) setImmediate(fail, watcher);
    return watcher;
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => { fs.watch = original; syncBuiltinESMExports(); });
  return service;
}

function losing(signal: AbortSignal) {
  const losses: Loss[] = [];
  observeProfileLoss(signal, loss => { losses.push(loss); });
  const lost = async () => {
    const alive = setInterval(() => {}, 1_000);
    try { if (!signal.aborted) await once(signal, 'abort', { signal: AbortSignal.timeout(5000) }); }
    finally { clearInterval(alive); }
  };
  return { losses, lost };
}

async function placeholder(t: TestContext, profile = profileDirectory(t)) {
  let child!: ChildProcess;
  const lock = join(profile, 'SingletonLock');
  const barrier = await acquireDesktopStartupBarrier(profile, () => {
    child = spawn(process.execPath, ['-e', `process.once('disconnect',()=>{try{require('fs').unlinkSync(${JSON.stringify(lock)})}catch{}process.exit(0)});process.send('acquired');setInterval(()=>{},10000)`],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    symlinkSync('fixture-' + child.pid, lock);
    return child;
  });
  t.after(async () => { child.kill('SIGKILL'); await barrier.release(); });
  return { profile, lock, child, barrier, ...losing(barrier.signal) };
}

function registration(t: TestContext, recovery = quick) {
  const profile = profileDirectory(t);
  const file = join(profile, registrationName);
  writeFileSync(file, '');
  const service = watchService(t);
  const monitor = monitorOriginalRegistration(profile, recovery);
  t.after(() => monitor.close());
  const emit = (name: string | null) => { [...service.open][name === registrationName ? 1 : 0].emit('change', 'change', name); };
  return { file, service, monitor, emit, ...losing(monitor.signal) };
}

test('a broken watch keeps the profile while the placeholder still holds it, and a dead placeholder still loses it', onMac, async t => {
  const service = watchService(t);
  const { barrier, child, losses, lost } = await placeholder(t);
  service.stop();
  barrier.assertCurrent();
  // real-wait: the placeholder is re-checked on a real 250 ms timer
  await delay(600);
  barrier.assertCurrent();
  assert.equal(losses.length, 0);
  child.kill('SIGKILL');
  await lost();
  assert.equal(losses.length, 1);
  assert.match(losses[0].place, /^singleton-(disconnect|exit|lock)$/);
  assert.throws(barrier.assertCurrent, { code: 'HANDOVER_UNVERIFIED' });
});

test('a lock that is already gone when the watch breaks loses the profile at once', onMac, async t => {
  const service = watchService(t);
  const { barrier, lock, losses } = await placeholder(t);
  unlinkSync(lock);
  service.stop();
  assert.equal(barrier.signal.aborted, true);
  assert.deepEqual(losses, [{ place: 'singleton-lock' }]);
});

test('letting the placeholder go on purpose is not reported as a loss', onMac, async t => {
  const { barrier, losses } = await placeholder(t);
  await barrier.release();
  assert.equal(barrier.signal.aborted, true);
  assert.deepEqual(losses, []);
});

test('registration watches are rebuilt after the watch service returns and notice the next change', { timeout: 15_000 }, async t => {
  const { service, monitor, emit, losses } = registration(t);
  const before = service.open.size;
  const first = service.opened;
  service.stop();
  await until(() => service.opened > first && service.open.size === 0);
  monitor.assertCurrent();
  service.down = false;
  await until(() => service.open.size === before);
  const opened = service.opened;
  // real-wait: proves no further watch is opened after recovery
  await delay(200);
  assert.equal(service.opened, opened, 'a recovered watch is not opened again');
  assert.equal(losses.length, 0);
  emit(registrationName);
  monitor.assertCurrent();
  emit(registrationName + '-journal');
  assert.deepEqual(losses, [{ place: 'registration-change', detail: registrationName + '-journal' }]);
});

for (const lock of ['missing', 'left by a desktop'] as const) {
  test(`the Host takes the local data lock without losing the profile, and a desktop taking it still does (lock file ${lock})`, { timeout: 15_000 }, async t => {
    const profile = profileDirectory(t);
    const desktopTakesTheLock = () => withLocalProfileMigrationStartupBarrier(profile, 'cindy', () => {});
    if (lock !== 'missing') {
      await desktopTakesTheLock();
      // real-wait: the system can still report this desktop to a watch that starts right after it.
      await delay(1_500);
    }
    const monitor = monitorOriginalRegistration(profile);
    t.after(() => monitor.close());
    const { losses, lost } = losing(monitor.signal);
    const before = monitor.initial;
    monitor.settleLock();
    assert.equal(before.startsWith('-|'), lock === 'missing');
    assert.match(monitor.initial, /^\d/);
    for (let take = 0; take < 3; take++) {
      assert.equal(settleLocalProfileMigrationLock(profile, 'cindy'), 'acquired');
      // real-wait: the system can report a change in the folder several hundred milliseconds late.
      await delay(400);
      monitor.assertCurrent();
    }
    assert.equal(losses.length, 0);
    await desktopTakesTheLock();
    await lost();
    assert.deepEqual(losses.map(loss => loss.place), ['registration-change']);
    assert.throws(monitor.assertCurrent, { code: 'WRITER_STILL_RUNNING' });
  });
}

test('a desktop holding the local data lock stops the Host from taking it', { timeout: 15_000 }, async t => {
  const profile = profileDirectory(t);
  const db = new DatabaseSync(join(profile, registrationName));
  t.after(() => db.close());
  const monitor = monitorOriginalRegistration(profile);
  t.after(() => monitor.close());
  const { lost } = losing(monitor.signal);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(monitor.settleLock, { code: 'WRITER_STILL_RUNNING' });
  await lost();
  db.exec('ROLLBACK');
});

test('a registration changed while the watches are down loses the profile', { timeout: 15_000 }, async t => {
  const { file, service, monitor, losses, lost } = registration(t);
  service.stop();
  writeFileSync(file, 'changed');
  await lost();
  assert.deepEqual(losses, [{ place: 'registration-stamp' }]);
  assert.throws(monitor.assertCurrent, { code: 'WRITER_STILL_RUNNING' });
});

test('watches that cannot be rebuilt in time lose the profile with the error code only', { timeout: 15_000 }, async t => {
  const { service, losses, lost } = registration(t, { ...quick, giveUpMs: 200 });
  service.stop();
  await lost();
  assert.deepEqual(losses, [{ place: 'registration-watch', detail: 'EMFILE' }]);
});

test('closing the registration monitor ends the rebuilding', { timeout: 15_000 }, async t => {
  const { service, monitor, losses } = registration(t);
  service.stop();
  monitor.close();
  const opened = service.opened;
  // real-wait: proves nothing is reopened after close
  await delay(300);
  assert.equal(service.opened, opened);
  assert.deepEqual(losses, []);
});

test('an unnamed change is only checked against the files while the watches are being rebuilt', { timeout: 15_000 }, async t => {
  const { service, monitor, emit, losses } = registration(t, { ...quick, reopenMs: 400 });
  service.stop();
  service.down = false;
  await until(() => service.open.size > 0);
  emit(null);
  monitor.assertCurrent();
  await until(() => {
    if (!monitor.signal.aborted) emit(null);
    return monitor.signal.aborted;
  });
  assert.deepEqual(losses, [{ place: 'registration-change', detail: 'unnamed' }]);
});

test('a broken coexistence watch raises nothing and is reopened by the next scan', { timeout: 15_000 }, async t => {
  const service = watchService(t);
  const monitor = createCoexistenceMonitor({ scan: async () => [], registryDir: profileDirectory(t), onScan() {}, log: { warn() {} } });
  t.after(() => monitor.stop());
  monitor.start();
  assert.equal(service.open.size, 1);
  service.stop();
  service.down = false;
  assert.equal(service.open.size, 0);
  await monitor.scanNow();
  assert.equal(service.open.size, 1);
});

for (const placeholderDies of [false, true]) {
  test(placeholderDies
    ? 'a stop that loses its placeholder along with the watches records no clean exit'
    : 'a stop during which every watch breaks still records the clean exit', onMac, async t => {
    const root = profileDirectory(t);
    const profile = join(root, 'profile');
    const drizzle = join(root, 'drizzle');
    mkdirSync(profile);
    mkdirSync(drizzle);
    writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
    await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
    const snapshot = await captureCutoverStartup(profile, true);
    assert.ok(snapshot && !('linux' in snapshot) && !('windows' in snapshot));
    const inventory = new Map([[process.pid, snapshot.before.get(process.pid)!]]);
    const service = watchService(t);
    let child!: ChildProcess;
    const open = async (startup: typeof snapshot) => (await openProductionCutover(profile, startup, async () => {
      const held = await placeholder(t, profile);
      child = held.child;
      return held.barrier;
    }, async () => inventory))!;
    const prior = await open(snapshot);
    try { await assert.rejects(admitHostProfile(profile, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
    finally { await prior.release(); }
    const boot = { ...snapshot.boot, boot: 'darwin:' + randomUUID() };
    const live = await open({ ...snapshot, boot, quietSinceBoot: true, revision: String(lstatSync(profile, { bigint: true }).ctimeNs) });
    const occupancy = await admitHostProfile(profile, drizzle, live.cutover);
    const { losses } = losing(live.signal);
    const outcome = await settleHostStop({ source: 'sigterm', intent: null, handoff: true }, {
      async shutdown() {
        assert.ok(service.open.size > 1);
        service.stop();
        if (placeholderDies) {
          child.kill('SIGKILL');
          await once(child, 'exit');
        }
        // real-wait: the placeholder is re-checked on a real 250 ms timer
        await delay(300);
      },
      ownershipLost: () => live.signal.aborted,
      async finishClean() {
        await live.checkpoint();
        await live.finishClean(() => occupancy.release());
      },
      async closeAfter() { await live.release(); occupancy.release(); },
    });
    assert.deepEqual(outcome.errors, []);
    assert.equal(outcome.status, placeholderDies ? 'aborted' : 'completed');
    assert.equal(losses.length, placeholderDies ? 1 : 0);
    const db = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
    try { assert.equal(typeof db.prepare('SELECT revision FROM clean_exit WHERE id=1').get()?.revision, placeholderDies ? 'undefined' : 'string'); }
    finally { db.close(); }
  });
}

test('one loss seen through two signals is reported once, including one that happened before anyone listened', () => {
  const lifetime = new AbortController();
  lifetime.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
  const losses: Loss[] = [];
  const report = observeProfileLoss(AbortSignal.any([lifetime.signal]), loss => { losses.push(loss); });
  report(lifetime.signal.reason);
  assert.deepEqual(losses, [{ place: 'other', detail: 'HANDOVER_UNVERIFIED' }]);
});
