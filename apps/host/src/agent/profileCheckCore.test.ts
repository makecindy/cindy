import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { recoveryStage, unavailableHost } from '../../../desktop/src/main/profileHandoverRecovery.js';
import { checkSharedProfile } from './profileCheckCore.js';

const posix = process.platform === 'win32' ? { skip: 'needs POSIX file types and permissions' } : {};

function newProfile(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'check-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'p');
  for (const file of ['settings.json', 'owners/a/settings.json', 'owners/a/bots/b/bot.json', 'owners/a/dialogues/d/notes.md'])
    writeAt(join(profile, file), '{}');
  return profile;
}

function writeAt(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function snapshot(profile: string) {
  return ['.', ...readdirSync(profile, { recursive: true }) as string[]].sort().map(name => {
    const { ino, mode, size, mtimeNs, ctimeNs, nlink } = lstatSync(join(profile, name), { bigint: true });
    return [name, ino, mode, size, mtimeNs, ctimeNs, nlink].map(String);
  });
}

test('a profile Cindy recognizes passes the check and is left exactly as it was', async t => {
  const profile = newProfile(t);
  const before = snapshot(profile);
  assert.deepEqual(await checkSharedProfile(profile, false), { ok: true });
  assert.deepEqual(await checkSharedProfile(profile, true), { ok: true });
  assert.deepEqual(snapshot(profile), before);
});

test('the check names the entry that would stop the switch and leaves it in place', posix, async t => {
  const profile = newProfile(t);
  const path = join(profile, 'owners', 'a', 'x');
  const refused = async (kind: string) => {
    const before = snapshot(profile);
    assert.deepEqual(await checkSharedProfile(profile, false),
      { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind, path });
    assert.deepEqual(snapshot(profile), before);
    rmSync(path);
  };
  symlinkSync('settings.json', path);
  await refused('link');
  execFileSync('mkfifo', [path]);
  await refused('pipe');
  const server = createServer();
  t.after(() => server.close());
  const cwd = process.cwd();
  process.chdir(dirname(path));
  try { server.listen('x'); } finally { process.chdir(cwd); }
  await once(server, 'listening');
  const before = snapshot(profile);
  assert.deepEqual(await checkSharedProfile(profile, false),
    { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'socket', path });
  assert.deepEqual(snapshot(profile), before);
  server.close();
  await once(server, 'close');
  rmSync(path, { force: true });
  assert.deepEqual(await checkSharedProfile(profile, false), { ok: true });

  const pending = join(profile, 'cindy-versions', 'pending.json');
  writeAt(pending, '{}');
  linkSync(pending, join(profile, 'copy.json'));
  assert.deepEqual(await checkSharedProfile(profile, false),
    { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'hard-link', path: pending });
});

test('the check says why an entry could not be read', { skip: posix.skip ?? (process.getuid?.() === 0 && 'root can read everything') }, async t => {
  const profile = newProfile(t);
  const closed = join(profile, 'owners', 'a', 'bots');
  chmodSync(closed, 0);
  try {
    assert.deepEqual(await checkSharedProfile(profile, false),
      { ok: false, operation: 'scan-profile', stage: 'read', code: 'EACCES', kind: 'directory', path: closed });
  } finally { chmodSync(closed, 0o700); }
  const skill = join(profile, 'owners', 'a', 'ghost-install-state', 'agent-skills', 'skills', 's');
  const snapshots = join(profile, 'owners', 'a', 'ghost-install-state', 'skill-snapshots');
  const installed = join(snapshots, 'plugin', 'skill');
  mkdirSync(installed, { recursive: true });
  mkdirSync(dirname(skill), { recursive: true });
  symlinkSync(installed, skill);
  assert.deepEqual(await checkSharedProfile(profile, false), { ok: true });
  rmSync(join(snapshots, 'plugin'), { recursive: true });
  symlinkSync('plugin', join(snapshots, 'plugin'));
  assert.deepEqual(await checkSharedProfile(profile, false),
    { ok: false, operation: 'read-profile-link', stage: 'plugin-target-realpath', code: 'ELOOP', kind: 'link', path: skill });
});

test('an entry that is gone a moment later does not stop the switch', posix, async t => {
  const profile = newProfile(t);
  const path = join(profile, 'owners', 'a', 'x');
  symlinkSync('settings.json', path);
  const lstat = fs.lstatSync;
  const looked = t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof lstat>) => {
    const stat = lstat(...args);
    if (args[0] === path && stat) unlinkSync(path);
    return stat;
  }) as typeof lstat);
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await checkSharedProfile(profile, false), { ok: true });
  } finally {
    looked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(looked.mock.calls.some(({ arguments: [file] }) => file === path));
});

test('after takeover the check leaves the user\'s own files alone, as the takeover does', posix, async t => {
  const profile = newProfile(t);
  const path = join(profile, 'owners', 'a', 'dialogues', 'd', 'x');
  execFileSync('mkfifo', [path]);
  assert.equal((await checkSharedProfile(profile, false)).ok, false);
  assert.deepEqual(await checkSharedProfile(profile, true), { ok: true });
});

test('linux import pre-check allows user hard links and singletons while refusing protected hard links, daemon symlinks, unreadable files and orphan db companions', posix, async t => {
  const profile = newProfile(t);
  const dialogueFile = join(profile, 'owners', 'a', 'dialogues', 'd', 'notes.md');
  const outside = join(dirname(profile), 'outside-shared.md');
  linkSync(dialogueFile, outside);
  symlinkSync('host-12345', join(profile, 'SingletonLock'));
  symlinkSync('9876543210', join(profile, 'SingletonCookie'));
  symlinkSync('/tmp/cindy-gone/SingletonSocket', join(profile, 'SingletonSocket'));
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), { ok: true });

  const protectedFile = join(profile, 'owners', 'a', 'settings.json');
  const protectedAlias = join(dirname(profile), 'protected-alias.json');
  linkSync(protectedFile, protectedAlias);
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), {
    ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'hard-link', path: protectedFile,
  });
  rmSync(protectedAlias);
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), { ok: true });

  const daemonRelease = join(profile, 'remote-daemon', 'versions', '1.0.0');
  mkdirSync(daemonRelease, { recursive: true });
  const daemonLink = join(profile, 'remote-daemon', 'current');
  symlinkSync(daemonRelease, daemonLink);
  assert.deepEqual(await checkSharedProfile(profile, false), { ok: true });
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), {
    ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'link', path: daemonLink,
  });
  rmSync(daemonLink);

  const orphanWal = join(profile, 'cindy-global.db-wal');
  writeAt(orphanWal, 'wal');
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), {
    ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'file', path: orphanWal,
  });
  rmSync(orphanWal);

  for (const transientSidecar of [
    'writer-admission.sqlite-wal',
    'writer-admission.sqlite-shm',
    'handover-reboot.sqlite-wal',
    'cindy-host-service.lock.db-wal',
    'cindy-host-other.lock.db-shm',
  ]) {
    writeAt(join(profile, transientSidecar), 'sidecar');
  }
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), { ok: true });
  for (const transientSidecar of [
    'writer-admission.sqlite-wal',
    'writer-admission.sqlite-shm',
    'handover-reboot.sqlite-wal',
    'cindy-host-service.lock.db-wal',
    'cindy-host-other.lock.db-shm',
  ]) {
    rmSync(join(profile, transientSidecar));
  }

  if (process.getuid?.() !== 0) {
    const secret = join(profile, 'owners', 'a', 'dialogues', 'd', 'secret.txt');
    writeAt(secret, 'hidden');
    chmodSync(secret, 0);
    try {
      assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), {
        ok: false, operation: 'scan-profile', stage: 'read', code: 'EACCES', kind: 'file', path: secret,
      });
    } finally {
      chmodSync(secret, 0o600);
    }
  }
  assert.deepEqual(await checkSharedProfile(profile, false, { linuxImport: true }), { ok: true });
});

test('a Host that still holds the profile in another process is told apart from one that is gone', async t => {
  const profile = newProfile(t);
  assert.equal(recoveryStage(unavailableHost(profile)), 'OFFLINE');
  const lock = JSON.stringify(new URL('../runtime-lock.ts', import.meta.url).href);
  const host = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `
const { acquireHostServiceLease } = await import(${lock});
globalThis.lease = acquireHostServiceLease(process.argv[1]);
process.stdout.write(String(globalThis.lease.held));
process.stdin.resume();
`, profile], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => host.kill());
  const [answer] = await once(host.stdout, 'data');
  assert.equal(String(answer), 'true');
  assert.equal(recoveryStage(unavailableHost(profile)), 'BUSY');
  const closed = once(host, 'close');
  host.kill('SIGKILL');
  await closed;
  assert.equal(recoveryStage(unavailableHost(profile)), 'OFFLINE');
});
