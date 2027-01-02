import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync, type FSWatcher } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { settleLocalProfileMigrationLock, withLocalProfileMigrationStartupBarrier } from '../../../desktop/src/main/localProfileDataMigration.js';
import { admitHostProfile } from './handover-admission.js';
import { settleHostStop } from './hostStopCore.js';
import { acquireDesktopStartupBarrier } from './platform-startup-barrier.js';
import { captureCutoverStartup, listenForCutoverClient, monitorOriginalRegistration, openProductionCutover } from './production-cutover.js';
import { createCoexistenceMonitor } from './profile-coexistence.js';
import { observeProfileLoss } from './profile-loss.js';
import { registerDesktop } from '../test-support/register-desktop.js';

type Loss = Parameters<Parameters<typeof observeProfileLoss>[1]>[0];
const registrationName = 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite';
const onMac = { skip: process.platform !== 'darwin', timeout: 20_000 };
const onWindows = { skip: process.platform !== 'win32', timeout: 40_000 };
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

for (const change of ['a desktop taking the lock', 'the lock file itself changing'] as const) test(`registration watches are rebuilt after the watch service returns and notice ${change}`, { timeout: 15_000 }, async t => {
  const { file, service, monitor, emit, losses } = registration(t);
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
  if (change === 'the lock file itself changing') {
    writeFileSync(file, 'changed');
    emit(registrationName);
    assert.deepEqual(losses, [{ place: 'registration-stamp' }]);
  } else {
    emit(registrationName + '-journal');
    assert.deepEqual(losses, [{ place: 'registration-change', detail: registrationName + '-journal' }]);
  }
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

for (const when of ['before', 'after'] as const) test(`a desktop that took the local data lock ${when} the watch started stops the Host from taking it`, { timeout: 15_000 }, t => {
  const profile = profileDirectory(t);
  const db = new DatabaseSync(join(profile, registrationName));
  let monitor: ReturnType<typeof monitorOriginalRegistration> | undefined;
  try {
    if (when === 'before') db.exec('BEGIN IMMEDIATE');
    monitor = monitorOriginalRegistration(profile);
    if (when === 'after') db.exec('BEGIN IMMEDIATE');
    assert.equal(existsSync(join(profile, registrationName + '-journal')), true);
    assert.throws(monitor.settleLock, { code: 'WRITER_STILL_RUNNING' });
  } finally {
    monitor?.close();
    db.close();
  }
});

function listenAt(profile: string, release: { version?: string } = {}) {
  const held = { barriers: 0 };
  const barrier = { signal: new AbortController().signal, assertCurrent() {}, async release() { held.barriers--; } };
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:18080', pid: process.pid, ...release };
  const listening = listenForCutoverClient({ profile, assertCurrent() {} } as Parameters<typeof listenForCutoverClient>[0], endpoint, 'token',
    async () => { held.barriers++; return barrier; });
  return { held, listening };
}

async function refusesToListen(profile: string, code: string, release?: { version?: string }) {
  const { held, listening } = listenAt(profile, release);
  await assert.rejects(listening.then(close => close()), { code });
  assert.equal(held.barriers, 0, 'the placeholder is let go');
}

function runAsLinux(t: TestContext) {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  t.after(() => { Object.defineProperty(process, 'platform', { value: original, configurable: true }); });
}

function leaveKilledDesktopLock(profile: string) {
  writeFileSync(join(profile, registrationName), '');
  writeFileSync(join(profile, registrationName + '-journal'), Buffer.alloc(512));
}

function failLstat(t: TestContext, failure: (path: string) => string | false) {
  const original = fs.lstatSync;
  const failed: string[] = [];
  fs.lstatSync = ((path: Parameters<typeof original>[0], ...rest: unknown[]) => {
    const code = failure(String(path));
    if (code) { failed.push(code); throw Object.assign(new Error(`${code}: lstat`), { code }); }
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => { fs.lstatSync = original; syncBuiltinESMExports(); });
  return failed;
}

function settingsUnreadableWhileClearing(t: TestContext, profile: string, code: string) {
  const settings = join(profile, 'settings.json');
  const raised: unknown[] = [];
  const onRaised = (error: unknown) => { raised.push(error); };
  process.on('uncaughtException', onRaised);
  t.after(() => process.off('uncaughtException', onRaised));
  let clearing = false;
  const failed = failLstat(t, path => clearing && path === settings && code);
  const exec = Database.prototype.exec;
  t.mock.method(Database.prototype, 'exec', function (this: Database.Database, sql: string) {
    if (sql === 'BEGIN IMMEDIATE' && this.name.endsWith(registrationName) && !clearing) {
      clearing = true;
      writeFileSync(settings, '{"changed":true}');
    }
    return exec.call(this, sql);
  });
  return { raised, failed };
}

test('on Linux a local data lock that already exists but cannot be taken stops the Host from listening, with no leftover to clear', { timeout: 15_000 }, async t => {
  const profile = profileDirectory(t);
  writeFileSync(join(profile, registrationName), Buffer.alloc(4096, 'not a database'));
  runAsLinux(t);
  await refusesToListen(profile, 'HANDOVER_UNVERIFIED');
});

for (const kind of ['a symbolic link', 'a symbolic link to nothing', 'a hard link'] as const)
test(`a local data lock that is ${kind} stops the Host and leaves the file outside the profile alone`, { skip: process.platform === 'win32', timeout: 15_000 }, async t => {
  const profile = profileDirectory(t);
  const outside = join(profileDirectory(t), 'outside.sqlite');
  if (kind !== 'a symbolic link to nothing') {
    const db = new DatabaseSync(outside);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE kept(id INTEGER)');
    db.close();
    chmodSync(outside, 0o644);
  }
  (kind === 'a hard link' ? linkSync : symlinkSync)(outside, join(profile, registrationName));
  const state = () => existsSync(outside) && { mode: lstatSync(outside).mode & 0o777, content: readFileSync(outside, 'hex') };
  const before = state();
  await refusesToListen(profile, 'HANDOVER_UNVERIFIED');
  assert.deepEqual(state(), before);
  runAsLinux(t);
  await refusesToListen(profile, 'HANDOVER_UNVERIFIED');
  assert.deepEqual(state(), before);
});

for (const [step, code] of [['the check that it has started', 'EMFILE'], ['reading the folder time', 'EIO']] as const)
test(`the watch over clearing a killed desktop's lock is closed when ${step} fails with ${code}`, { timeout: 15_000 }, async t => {
  const profile = profileDirectory(t);
  leaveKilledDesktopLock(profile);
  const service = watchService(t);
  if (code === 'EIO') failLstat(t, path => service.opened === 2 && path === profile && code);
  else {
    const watch = fs.watch;
    fs.watch = ((...args: Parameters<typeof watch>) => {
      if (service.opened === 1) throw Object.assign(new Error(`${code}: watch`), { code });
      return watch(...args);
    }) as typeof watch;
    syncBuiltinESMExports();
  }
  await refusesToListen(profile, code);
  await new Promise(setImmediate);
  assert.equal(service.opened, code === 'EIO' ? 2 : 1);
  assert.equal(service.open.size, 0, 'no watch is left open');
});

test('an endpoint with only part of a release leaves no placeholder and no watch behind', { timeout: 15_000 }, async t => {
  const profile = profileDirectory(t);
  const service = watchService(t);
  await refusesToListen(profile, 'HANDOVER_UNVERIFIED', { version: '1.2.3' });
  await new Promise(setImmediate);
  assert.equal(service.open.size, 0, 'no watch is left open');
});

test("a file that cannot be read while a killed desktop's lock is cleared counts as a change and raises nothing", { timeout: 20_000 }, async t => {
  const profile = profileDirectory(t);
  writeFileSync(join(profile, 'settings.json'), '{}');
  leaveKilledDesktopLock(profile);
  const { raised, failed } = settingsUnreadableWhileClearing(t, profile, 'EACCES');
  const close = await listenAt(profile).listening;
  try {
    // real-wait: the watch callback runs on a later turn of the event loop
    await delay(300);
  } finally { await close(); }
  assert.ok(failed.length > 0, 'the unreadable file was looked at');
  assert.equal(existsSync(join(profile, registrationName + '-journal')), false);
  assert.deepEqual(raised, []);
});

for (const code of ['EACCES', 'EIO']) test(`a file that fails with ${code} while a killed desktop's lock is cleared keeps the folder time from before from being used again`, onMac, async t => {
  const profile = profileDirectory(t);
  writeFileSync(join(profile, 'settings.json'), '{}');
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  leaveKilledDesktopLock(profile);
  // real-wait: FSEvents may still be reporting the files this test just made
  await delay(1_500);
  const folderTime = () => String(lstatSync(profile, { bigint: true }).ctimeNs);
  const before = folderTime();
  const { raised, failed } = settingsUnreadableWhileClearing(t, profile, code);
  const startup = await captureCutoverStartup(profile, true);
  assert.ok(startup && 'revision' in startup);
  assert.ok(failed.length > 0, 'the unreadable file was looked at');
  assert.notEqual(startup.revision, before);
  assert.equal(startup.revision, folderTime());
  assert.deepEqual(raised, []);
});

const otherProcess = {
  nothing: '',
  'a new file': `fs.writeFileSync('new.json', '{}')`,
  'a file that comes and goes': `fs.writeFileSync('brief.json', '{}'); fs.unlinkSync('brief.json')`,
  'a replaced file': `fs.writeFileSync('next.json', '{}'); fs.renameSync('next.json', 'settings.json')`,
  'a removed file': `fs.unlinkSync('settings.json')`,
};
for (const [change, script] of Object.entries(otherProcess)) test(`clearing a killed desktop's lock hides only its own trace: another process changes ${change}`, onMac, async t => {
  const profile = profileDirectory(t);
  writeFileSync(join(profile, 'settings.json'), '{}');
  mkdirSync(join(profile, '.dev-instances'));
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  writeFileSync(join(profile, registrationName), '');
  writeFileSync(join(profile, registrationName + '-journal'), Buffer.alloc(512));
  // real-wait: FSEvents may still be reporting the files this test just made
  await delay(1_500);
  const before = lstatSync(profile, { bigint: true }).ctimeNs;
  let changes = 0;
  const exec = Database.prototype.exec;
  t.mock.method(Database.prototype, 'exec', function (this: Database.Database, sql: string) {
    if (script && sql === 'BEGIN IMMEDIATE' && this.name.endsWith(registrationName) && !changes++)
      assert.equal(spawnSync(process.execPath, ['-e', script], { cwd: profile }).status, 0);
    return exec.call(this, sql);
  });
  const startup = await captureCutoverStartup(profile, true);
  assert.ok(startup && 'revision' in startup);
  assert.equal(changes, script ? 1 : 0);
  assert.equal(existsSync(join(profile, registrationName + '-journal')), false);
  const after = lstatSync(profile, { bigint: true }).ctimeNs;
  assert.notEqual(after, before);
  assert.equal(startup.revision, String(script ? after : before));
});

for (const when of ['before the Host takes the lock', 'right after the Host lets go of the lock', 'while the Host waits for its own trace to settle'] as const)
test(`a desktop that registers and leaves ${when} is not hidden by clearing a killed desktop's lock`, { ...onMac, timeout: 60_000 }, async t => {
  const profile = profileDirectory(t);
  const [signals, warmUp] = [profileDirectory(t), profileDirectory(t)];
  const [ready, go, left] = ['ready', 'go', 'left'].map(name => join(signals, name));
  const desktop = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { existsSync, writeFileSync } from 'node:fs';
    import { registerDesktop } from './src/test-support/register-desktop.ts';
    (await registerDesktop(${JSON.stringify(warmUp)}))();
    writeFileSync(${JSON.stringify(ready)}, '');
    while (!existsSync(${JSON.stringify(go)})) await new Promise(resolve => setTimeout(resolve, 5));
    (await registerDesktop(${JSON.stringify(profile)}))();
    writeFileSync(${JSON.stringify(left)}, '');
  `], { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: ['ignore', 'inherit', 'inherit'] });
  t.after(() => desktop.kill('SIGKILL'));
  const exited = once(desktop, 'exit');
  mkdirSync(join(profile, '.dev-instances'));
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  writeFileSync(join(profile, registrationName), '');
  writeFileSync(join(profile, registrationName + '-journal'), Buffer.alloc(512));
  // real-wait: the desktop is a separate process that loads its code on its own clock
  while (!existsSync(ready)) { assert.equal(desktop.exitCode, null); await delay(20); }
  // real-wait: FSEvents may still be reporting the files this test just made
  await delay(1_500);
  const ctime = () => lstatSync(profile, { bigint: true }).ctimeNs;
  const before = ctime();
  let visits = 0;
  const visit = () => {
    visits++;
    writeFileSync(go, '');
    if (when === 'while the Host waits for its own trace to settle') return;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (const deadline = performance.now() + 20_000; !existsSync(left); Atomics.wait(pause, 0, 0, 5)) assert.ok(performance.now() < deadline);
  };
  const { exec, close } = Database.prototype;
  t.mock.method(Database.prototype, 'exec', function (this: Database.Database, sql: string) {
    if (when === 'before the Host takes the lock' && sql === 'BEGIN IMMEDIATE' && this.name.endsWith(registrationName) && !visits) visit();
    return exec.call(this, sql);
  });
  t.mock.method(Database.prototype, 'close', function (this: Database.Database) {
    close.call(this);
    if (when !== 'before the Host takes the lock' && this.name.endsWith(registrationName) && !visits)
      if (when === 'right after the Host lets go of the lock') visit();
      else setImmediate(visit);
    return this;
  });
  const startup = await captureCutoverStartup(profile, true);
  assert.ok(startup && 'revision' in startup);
  assert.equal(visits, 1);
  assert.equal(existsSync(left), true);
  assert.deepEqual(await exited, [0, null]);
  assert.notEqual(startup.revision, String(before));
  assert.equal(startup.revision, String(ctime()));
});

test("another process that keeps touching a killed desktop's lock neither holds up the start nor counts as its trace", onMac, async t => {
  const profile = profileDirectory(t);
  const journal = join(profile, registrationName + '-journal');
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  writeFileSync(join(profile, registrationName), '');
  writeFileSync(journal, Buffer.alloc(512));
  // real-wait: FSEvents may still be reporting the files this test just made
  await delay(1_500);
  const before = lstatSync(profile, { bigint: true }).ctimeNs;
  const exec = Database.prototype.exec;
  let other: ChildProcess | undefined;
  t.after(() => other?.kill('SIGKILL'));
  t.mock.method(Database.prototype, 'exec', function (this: Database.Database, sql: string) {
    if (sql === 'BEGIN IMMEDIATE' && this.name.endsWith(registrationName)) other ??= spawn(process.execPath, ['-e',
      `setInterval(() => { fs.writeFileSync(${JSON.stringify(journal)}, ''); fs.rmSync(${JSON.stringify(journal)}, { force: true }); }, 200)`]);
    return exec.call(this, sql);
  });
  const startup = await captureCutoverStartup(profile, true);
  assert.ok(other && startup && 'revision' in startup);
  assert.equal(other.exitCode, null);
  assert.notEqual(startup.revision, String(before));
});

for (const problem of ['is damaged', 'cannot be created'] as const) test(`the Host does not take over while the local data lock ${problem}`, {
  skip: problem === 'cannot be created' && (process.platform === 'win32' || process.getuid?.() === 0), timeout: 15_000,
}, t => {
  const profile = profileDirectory(t);
  const file = join(profile, registrationName);
  if (problem === 'is damaged') writeFileSync(file, 'not a database'.repeat(100));
  else chmodSync(profile, 0o500);
  const monitor = monitorOriginalRegistration(profile);
  try { assert.throws(monitor.settleLock, { code: 'HANDOVER_UNVERIFIED' }); }
  finally { monitor.close(); chmodSync(profile, 0o700); }
  assert.equal(existsSync(file), problem === 'is damaged');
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

test('an unnamed change is only checked against the files while the watches are being rebuilt', { skip: process.platform === 'win32', timeout: 15_000 }, async t => {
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

function unlistedChanges(t: TestContext) {
  const profile = profileDirectory(t);
  const service = watchService(t);
  let unlisted = 0;
  const watchProfile = () => {
    const monitor = monitorOriginalRegistration(profile);
    t.after(() => monitor.close());
    [...service.open][0].on('change', (_, name) => { if (name == null) unlisted++; });
    return { monitor, ...losing(monitor.signal) };
  };
  const write = (enough: () => boolean) => {
    const deadline = performance.now() + 30_000;
    for (let index = 0; index < 2_000 || !enough(); index++) {
      assert.ok(performance.now() < deadline, 'timed out');
      writeFileSync(join(profile, `copied-${index % 100}.tmp`), String(index));
    }
  };
  return { profile, service, watchProfile, write, unlisted: () => unlisted };
}

test('a burst of writes that Windows cannot list does not stop the Host', onWindows, async t => {
  const { watchProfile, write, unlisted } = unlistedChanges(t);
  const { monitor, losses } = watchProfile();
  write(() => true);
  await until(() => unlisted() > 0);
  // real-wait: the second check runs on a real one-second timer
  await delay(1_500);
  monitor.assertCurrent();
  assert.equal(losses.length, 0);
});

for (const registry of ['already there', 'made by it'] as const) test(`a desktop that registers and leaves during a burst Windows cannot list still stops the Host (registrations ${registry})`, {
  ...onWindows, timeout: 60_000,
}, async t => {
  const { profile, watchProfile, write, unlisted } = unlistedChanges(t);
  if (registry === 'already there') mkdirSync(join(profile, '.dev-instances'));
  const left = join(profileDirectory(t), 'left');
  const { monitor, losses, lost } = watchProfile();
  const desktop = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { writeFileSync } from 'node:fs';
    import { registerDesktop } from './src/test-support/register-desktop.ts';
    (await registerDesktop(${JSON.stringify(profile)}))();
    writeFileSync(${JSON.stringify(left)}, '');
  `], { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: ['ignore', 'inherit', 'inherit'] });
  const exited = once(desktop, 'exit');
  write(() => existsSync(left) || desktop.exitCode !== null);
  await lost();
  assert.deepEqual(await exited, [0, null]);
  await until(() => unlisted() > 0);
  assert.equal(losses.length, 1);
  assert.throws(monitor.assertCurrent, { code: 'WRITER_STILL_RUNNING' });
});

test('a change Windows cannot list is checked again a second later', onWindows, async t => {
  const { file, service, monitor, emit, losses, lost } = registration(t);
  emit(null);
  monitor.assertCurrent();
  for (const watcher of [...service.open]) watcher.close();
  writeFileSync(file, 'changed');
  assert.equal(losses.length, 0);
  await lost();
  assert.deepEqual(losses, [{ place: 'registration-stamp' }]);
});

test('registering a desktop and removing it at once changes the registry times every time', onWindows, async t => {
  const profile = profileDirectory(t);
  const registry = join(profile, '.dev-instances');
  mkdirSync(registry);
  const times = () => { const { mtimeNs, ctimeNs } = lstatSync(registry, { bigint: true }); return `${mtimeNs}/${ctimeNs}`; };
  for (let round = 1; round <= 20; round++) {
    const before = times();
    (await registerDesktop(profile))();
    assert.notEqual(times(), before, `round ${round}`);
  }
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
