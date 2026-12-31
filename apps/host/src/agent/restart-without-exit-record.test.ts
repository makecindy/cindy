import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { beginDesktopDevInstance } from '../../../desktop/src/main/devStartupStatus.js';
import { readManagedReceipt } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { grantPath } from '../../../remote-daemon/src/credentials/recovery.js';
import { bootNamed } from '../test-support/boot-identity.js';
import { admitHostProfile } from './handover-admission.js';
import { captureCutoverStartup, openProductionCutover, quietProfileBootTime } from './production-cutover.js';

const mac = { skip: process.platform !== 'darwin' && 'only a Mac opens this way', timeout: 60_000 };
const RESTART = { code: 'WRITER_RESTART_REQUIRED' };
const SECOND = 1_000_000_000n;
const nanoseconds = () => BigInt(Date.now()) * 1_000_000n;

function write(file: string, content = 'content') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function manyFiles(profile: string) {
  const all = Array.from({ length: 60 }, (_, folder) => join(profile, 'owners/local-v1/media', String(folder)));
  execFileSync('/bin/mkdir', ['-p', ...all]);
  execFileSync('/usr/bin/touch', all.flatMap(folder => Array.from({ length: 12 }, (_, file) => join(folder, file + '.json'))));
}

function killedWhileWriting(database: string) {
  const { signal } = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO messages VALUES('written just before the power went')");
    process.kill(process.pid, 'SIGKILL');
  `, database], { stdio: 'inherit' });
  assert.equal(signal, 'SIGKILL');
}

async function computer(t: TestContext, prepare?: (profile: string) => unknown) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'restart-without-record-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const drizzle = join(root, 'drizzle');
  const account = join(profile, 'cindy-owner.db');
  write(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  write(join(profile, 'settings.json'), '{}');
  write(join(profile, 'owners', 'local-v1', 'notes', 'one.json'), '{}');
  const db = new DatabaseSync(account);
  try {
    db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text)");
  } finally { db.close(); }
  prepareMigrationRuntimeManifest(account, drizzle, 0);
  await prepare?.(profile);
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});

  let boot = bootNamed('first');
  let bootStartedAt: bigint | undefined;
  type Startup = Exclude<Awaited<ReturnType<typeof captureCutoverStartup>>, undefined | { linux: unknown }>;
  const open = async (exit: 'saved' | 'killed', change: Partial<Startup> = {}, whileOpening?: () => void) => {
    const captured = await captureCutoverStartup(profile, true);
    assert.ok(captured && !('linux' in captured));
    const { bootStartedAt: _, ...startup } = captured;
    const cutover = (await openProductionCutover(profile, {
      ...startup, boot: { ...startup.boot, boot }, quietSinceBoot: true,
      ...(bootStartedAt === undefined ? {} : { bootStartedAt }), ...change,
    }, async () => {
      const lock = new AbortController();
      return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
    }, async () => new Map()))!;
    try {
      const { verifyRetirement } = cutover.cutover;
      const occupancy = await admitHostProfile(profile, drizzle, {
        ...cutover.cutover,
        async verifyRetirement(...input) {
          const evidence = await verifyRetirement(...input);
          whileOpening?.();
          whileOpening = undefined;
          return evidence;
        },
      });
      try {
        occupancy.admission!.assertCurrent();
        if (exit === 'saved') {
          await cutover.checkpoint();
          await cutover.finishClean(() => occupancy.release());
        }
      } finally { occupancy.release(); }
    } finally { await cutover.release(); }
  };
  const restart = async (startedAt: () => bigint | undefined = nanoseconds) => {
    await delay(5);
    boot = bootNamed(randomUUID());
    bootStartedAt = startedAt();
  };
  await assert.rejects(open('saved'), RESTART);
  await restart();
  await open('killed');
  return {
    profile, account, open, restart,
    record<T>(use: (db: DatabaseSync) => T) {
      const store = new DatabaseSync(join(profile, 'handover-reboot.sqlite'));
      try { return use(store); } finally { store.close(); }
    },
  };
}

for (const [size, prepare] of [['small', undefined], ['large', manyFiles]] as const) {
  test(`a ${size} profile whose Host was killed before it could save anything opens at once after a restart, with its last messages`, mac, async t => {
    const mine = await computer(t, prepare);
    killedWhileWriting(mine.account);
    assert.ok(lstatSync(mine.account + '-wal').size > 0);
    await mine.restart();

    await mine.open('killed');

    const db = new DatabaseSync(mine.account);
    try { assert.deepEqual(db.prepare('SELECT text FROM messages').all().map(row => row.text), ['written just before the power went']); }
    finally { db.close(); }
    await mine.restart();
    await mine.open('saved');
    await mine.restart();
    await mine.open('killed');
  });
}

for (const [what, file] of [
  ['the log of a task', 'logs/sessions/task-1/2026-12-31.ndjson'],
  ['the price list', 'cache/model-pricing.json'],
  ['the built-in browser', 'browser-runtime/browser/default/user-data/Default/Cookies'],
] as const) {
  test(`${what} written after the exit record was saved does not ask for another restart`, mac, async t => {
    const mine = await computer(t, profile => write(join(profile, file), 'before'));
    await mine.restart();
    await mine.open('saved');
    write(join(mine.profile, file), 'after the record');
    write(join(mine.profile, file + '.new'));
    await mine.restart();

    await mine.open('saved');
  });
}

for (const [what, change] of [
  ['changed a file', profile => write(join(profile, 'settings.json'), '{"changed":true}')],
  ['added a file', profile => write(join(profile, 'owners/local-v1/notes/two.json'))],
  ['added a folder', profile => mkdirSync(join(profile, 'owners/local-v1/notes/new'))],
  ['renamed a file', profile => renameSync(join(profile, 'owners/local-v1/notes/one.json'), join(profile, 'owners/local-v1/notes/1.json'))],
  ['added a link', profile => symlinkSync('Default', join(profile, 'browser-runtime/browser/default/user-data/SingletonLock'))],
] satisfies [string, (profile: string) => void][]) {
  test(`something that ${what} after the computer started still asks for a restart, and only one`, mac, async t => {
    const mine = await computer(t, profile => write(join(profile, 'browser-runtime/browser/default/user-data/Default/Cookies')));
    await mine.restart();
    change(mine.profile);

    await assert.rejects(mine.open('saved'), RESTART);
    await assert.rejects(mine.open('saved'), RESTART);

    await mine.restart(() => 1n);
    await mine.open('saved');
  });
}

test('something in a folder of many files that changed after the computer started still asks for a restart', mac, async t => {
  const mine = await computer(t, manyFiles);
  await mine.restart();
  write(join(mine.profile, 'owners/local-v1/media/41/7.json'), 'changed');

  await assert.rejects(mine.open('saved'), RESTART);
});

test('folders that Finder looked into, or that only lost a file, do not ask for a restart', mac, async t => {
  const mine = await computer(t);
  await mine.restart();
  write(join(mine.profile, 'owners/local-v1/notes/.DS_Store'));
  rmSync(join(mine.profile, 'owners/local-v1/notes/one.json'));

  await mine.open('saved');
});

test('opening again without restarting the computer still needs the exit record', mac, async t => {
  const mine = await computer(t);

  await assert.rejects(mine.open('saved'), RESTART);
  await assert.rejects(mine.open('saved', { bootStartedAt: nanoseconds() + SECOND }), RESTART, 'even when no file looks changed');

  await mine.restart();
  await mine.open('saved');
  write(join(mine.profile, 'settings.json'), '{"changed":true}');
  await assert.rejects(mine.open('saved'), RESTART);
});

test('an old Cindy that is still open is refused even when no file changed after the computer started', mac, async t => {
  const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120_000)'], { stdio: 'ignore' });
  const quit = once(old, 'exit');
  t.after(() => old.kill());
  const mine = await computer(t);
  await beginDesktopDevInstance({
    userDataDir: mine.profile, dbFilePrefix: 'cindy', rootDir: mine.profile, passive: false, isolated: false, pid: old.pid });
  const registered = join(mine.profile, '.dev-instances', old.pid + '.json');
  // real-wait: the process identity is added to the registration a moment later
  while (!readFileSync(registered, 'utf8').includes('processIdentity')) await delay(20);
  await mine.restart();
  await assert.rejects(mine.open('saved'), { code: 'WRITER_STILL_RUNNING' });
  old.kill();
  await quit;

  await mine.restart(() => 1n);
  await mine.open('saved');
});

test('an old Cindy that opened and quit while the profile was being checked asks for one restart', mac, async t => {
  const mine = await computer(t);
  await mine.restart();
  await assert.rejects(mine.open('saved', { registered: 'before it opened' }), RESTART);

  await mine.restart(() => 1n);
  await mine.open('saved');
});

test('a profile whose main folder changed after the computer started asks for a restart', mac, async t => {
  const mine = await computer(t);
  await mine.restart();
  await assert.rejects(mine.open('saved', { quietSinceBoot: false }), RESTART);

  await mine.restart(() => undefined);
  await mine.open('saved');
  await mine.restart(() => undefined);
  await mine.open('killed');
  await mine.restart(() => undefined);
  await assert.rejects(mine.open('saved'), RESTART, 'nor when it is unknown when the computer started');
});

test('something written while the profile is being checked is refused', mac, async t => {
  const mine = await computer(t);
  await mine.restart();

  await assert.rejects(mine.open('saved', {}, () => write(join(mine.profile, 'settings.json'), '{"late":true}')), RESTART);
});

test('a profile brought over from another Mac or another folder, or last opened by an older version, asks for one restart as before', mac, async t => {
  for (const change of [
    "UPDATE opened SET machine='another-computer'", "UPDATE opened SET scope='another-folder'",
    "UPDATE opened SET boot='damaged'", 'DROP TABLE opened',
  ]) {
    const mine = await computer(t);
    mine.record(db => db.exec(change));
    await mine.restart();
    await assert.rejects(mine.open('saved'), RESTART, change);

    await mine.restart();
    await mine.open('killed');
    await mine.restart();
    await mine.open('saved');
  }
});

test('the remote desktop service starting with the computer does not ask for a restart', mac, async t => {
  const id = randomUUID();
  const mine = await computer(t, profile => {
    const service = join(profile, 'remote-desktop-service');
    write(grantPath(service), JSON.stringify({ id, scope: 'a'.repeat(64), installDir: profile, serviceName: 'cindy' }));
    write(join(profile, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));
    write(join(profile, 'device-link-settings.json'),
      JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }));
    for (const name of ['daemon-api-token', 'recovery-' + id]) write(join(service, 'state', name), 'before');
  });
  await mine.restart();
  for (const name of ['daemon-api-token', 'recovery-' + id]) {
    const file = join(mine.profile, 'remote-desktop-service', 'state', name);
    write(file + '.tmp', 'after!');
    renameSync(file + '.tmp', file);
  }
  write(join(mine.profile, 'remote-desktop-service', 'state', 'daemon-endpoint.json'), '{}');

  await mine.open('saved');

  await mine.restart();
  write(join(mine.profile, 'remote-desktop-service', 'state', 'edge-revocation.json'), '{}');

  await mine.open('saved');

  await mine.restart();
  write(join(mine.profile, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: ['phone'] }));

  await assert.rejects(mine.open('saved'), RESTART);
});

test('the desktop app still reads the exit records', mac, async t => {
  const mine = await computer(t);
  await mine.restart();
  await mine.open('saved');
  const saved = readManagedReceipt(join(mine.profile, 'handover-reboot.sqlite'), false);

  assert.deepEqual([saved.transport.owner, saved.cleanExit], ['local-v1', true]);
  assert.match(saved.reboot!.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(mine.record(db => db.prepare('SELECT boot,machine FROM opened').all().map(row => ({ ...row }))),
    [{ boot: saved.reboot!.boot, machine: saved.reboot!.machine }]);
});

test('the computer counts as started at the earlier of the kernel and launchd times, on the startup disk only', async () => {
  const launchd = BigInt(Date.UTC(2026, 11, 30, 6, 10, 34)) * 1_000_000n;
  const started = (kernel: bigint, mac: { startupDisk?: () => bigint; launchdStarted?: () => Promise<string> } = {}, ctimeNs = 0n) =>
    quietProfileBootTime({ dev: 7n, ctimeNs }, kernel, { startupDisk: () => 7n, launchdStarted: async () => 'Wed Dec 30 06:10:34 2026    \n', ...mac });

  assert.equal(await started(launchd - 2n * SECOND), launchd - 2n * SECOND);
  assert.equal(await started(launchd + 300n * SECOND), launchd, 'the clock was set five minutes ahead after the computer started');
  assert.equal(await started(launchd - 3600n * SECOND), launchd - 3600n * SECOND, 'the clock was set back after the computer started');
  assert.equal(await started(launchd + SECOND, {}, launchd - 1n), launchd);
  assert.equal(await started(launchd + SECOND, {}, launchd), undefined, 'the main folder changed after the computer started');
  assert.equal(await started(launchd, { startupDisk: () => 8n }), undefined, 'an external or network disk');
  assert.equal(await started(launchd, { startupDisk() { throw Error('no such folder'); } }), undefined);
  assert.equal(await started(launchd, { launchdStarted: async () => '' }), undefined);
  assert.equal(await started(launchd, { launchdStarted: async () => { throw Error('ps failed'); } }), undefined);
});

test('a write made before the clock jumped ahead still asks for a restart', mac, async t => {
  const mine = await computer(t);
  const started = nanoseconds() / SECOND * SECOND + SECOND;
  // real-wait: launchd reports whole seconds, and the disk stamps files with the real clock
  while (nanoseconds() < started) await delay(20);
  await mine.restart(() => started);
  await delay(5);
  write(join(mine.profile, 'settings.json'), '{"changed":true}');
  const { dev } = lstatSync(mine.profile, { bigint: true });
  const bootStartedAt = await quietProfileBootTime({ dev, ctimeNs: 0n }, started + 300n * SECOND, {
    startupDisk: () => dev,
    launchdStarted: async () => new Date(Number(started / 1_000_000n)).toUTCString().replace(/ GMT$/, ''),
  });

  assert.equal(bootStartedAt, started);
  await assert.rejects(mine.open('saved', { bootStartedAt }), RESTART);
});

test('this Mac reports when it started, no later than the kernel says, unless the main folder changed since', mac, async t => {
  const mine = await computer(t);
  const { dev } = lstatSync(mine.profile, { bigint: true });
  const kernel = BigInt(/\bsec\s*=\s*(\d+)/.exec(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }))![1]) * SECOND;
  const started = await quietProfileBootTime({ dev, ctimeNs: 0n }, kernel);
  assert.ok(started !== undefined && started > 0n && started <= kernel);

  const startup = await captureCutoverStartup(mine.profile, true);
  assert.ok(startup && !('linux' in startup));
  assert.deepEqual([startup.quietSinceBoot, startup.bootStartedAt], [false, undefined]);
});
