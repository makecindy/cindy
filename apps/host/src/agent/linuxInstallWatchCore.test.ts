import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { linuxAutostartEntry } from '../../../desktop/src/main/linux-login-item.js';
import { linuxUserDesktopName } from '../../../desktop/src/main/linuxInstallation.js';
import { assembleHostStop, finishHostStop } from '../assembly/host-stop.js';
import {
  cleanupRemovedLinuxAutostart,
  isLinuxInstallMissing,
  resolveLinuxManagedInstall,
  resolveMacosManagedInstall,
  startLinuxInstallWatch,
  type LinuxInstallWatchFs,
} from './linuxInstallWatchCore.js';

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
}

function createFakeUserInstall(home: string, version: string) {
  const prefix = path.join(home, '.local', 'opt', 'cindy');
  const rel = `releases/${version}-deadbeef`;
  const releaseDir = path.join(prefix, rel);
  const exe = path.join(releaseDir, 'Cindy');
  const script = path.join(releaseDir, 'resources', 'cindy-host', 'bin', 'host.mjs');
  const marker = path.join(prefix, '.cindy-user-install');
  const launch = path.join(prefix, 'launch');
  writeFile(exe, '#!/bin/sh\n', 0o755);
  writeFile(script, 'export {};\n');
  writeFile(marker, 'cindy-user-install-v1:global\n');
  writeFile(launch, '#!/bin/sh\nexec current/Cindy "$@"\n', 0o755);
  fs.symlinkSync(rel, path.join(prefix, 'current'));
  return { prefix, releaseDir, exe, script, marker, launch };
}

test('startLinuxInstallWatch stays inactive outside managed packaged Linux installs', () => {
  const base = { packaged: true, managed: true, platform: 'linux' as const, scriptPath: '/usr/lib/cindy/resources/cindy-host/bin/host.mjs', onUninstall: () => {} };
  assert.equal(startLinuxInstallWatch({ ...base, platform: 'darwin' }).target, null);
  assert.equal(startLinuxInstallWatch({ ...base, platform: 'win32' }).target, null);
  assert.equal(startLinuxInstallWatch({ ...base, packaged: false }).target, null);
  assert.equal(startLinuxInstallWatch({ ...base, managed: false }).target, null);
  assert.equal(startLinuxInstallWatch({ ...base, scriptPath: undefined }).target, null);
  assert.equal(startLinuxInstallWatch({ ...base, scriptPath: '/tmp/not-host-layout/index.js', realpathSync: p => p }).target, null);
});

test('deb uninstall triggers clean Host stop via assembleHostStop after consecutive ENOENT misses, then removes only Cindy autostart', async (t) => {
  const root = makeTempDir(t, 'linux-watch-deb-');
  const home = path.join(root, 'home');
  const xdgConfig = path.join(home, '.config');
  const debAppDir = path.join(root, 'usr-lib-cindy');
  const scriptPath = path.join(debAppDir, 'resources', 'cindy-host', 'bin', 'host.mjs');
  const launcherBin = path.join(root, 'usr-bin-cindy');
  writeFile(path.join(debAppDir, 'Cindy'), '#!/bin/sh\n', 0o755);
  writeFile(scriptPath, 'export const v = 1;\n');
  writeFile(launcherBin, '#!/bin/sh\n', 0o755);

  const autoFile = path.join(xdgConfig, 'autostart', 'cindy.desktop');
  writeFile(autoFile, linuxAutostartEntry({ desktopName: 'cindy.desktop', exec: '/usr/bin/cindy', name: 'Cindy' }));
  const unrelatedAuto = path.join(xdgConfig, 'autostart', 'other.desktop');
  writeFile(unrelatedAuto, '[Desktop Entry]\nType=Application\nExec=/usr/bin/other\n');

  const events: string[] = [];
  let hostStopDone: Promise<unknown> | undefined;
  let watcher: ReturnType<typeof startLinuxInstallWatch> | undefined;
  const target = resolveLinuxManagedInstall(scriptPath, {
    home,
    uid: process.getuid?.() ?? -1,
    env: { XDG_CONFIG_HOME: xdgConfig },
    recognizeUser: () => null,
    recognizeDeb: () => 'cindy.desktop',
  });
  assert.ok(target);
  assert.equal(target.kind, 'deb');
  assert.equal(target.autostart?.file, autoFile);
  assert.equal(target.autostart?.exec, '/usr/bin/cindy');

  const customFs: LinuxInstallWatchFs = {
    lstat: targetPath => fsp.lstat(targetPath === '/usr/bin/cindy' ? launcherBin : targetPath),
    stat: targetPath => fsp.stat(targetPath),
    readFile: (targetPath, enc) => fsp.readFile(targetPath, enc),
    rm: (targetPath, opts) => fsp.rm(targetPath, opts),
  };

  const signalTarget = new EventEmitter();
  const hostStop = assembleHostStop((owner) => {
    events.push(`stop:${owner.source}`);
    watcher?.dispose();
    hostStopDone = finishHostStop(owner, {
      shutdown: async () => { events.push('shutdown'); },
      finishClean: async () => { events.push('finishClean'); },
      closeAfter: async () => { events.push('closeAfter'); },
      ownershipLost: () => false,
    }, { error: () => {}, fail: () => {} }).finally(async () => {
      const removed = await watcher?.cleanupAutostartIfUninstalled();
      events.push(`autostartRemoved:${String(removed)}`);
    });
  }, signalTarget as unknown as Parameters<typeof assembleHostStop>[1]);

  watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'linux',
    scriptPath,
    home,
    uid: process.getuid?.() ?? -1,
    env: { XDG_CONFIG_HOME: xdgConfig },
    intervalMs: 60_000,
    requiredMisses: 3,
    fs: customFs,
    recognizeUser: () => null,
    recognizeDeb: () => 'cindy.desktop',
    onUninstall: () => hostStop.stop(),
  });
  t.after(() => watcher?.dispose());

  const staged = `${scriptPath}.dpkg-new`;
  writeFile(staged, 'export const v = 2;\n');
  fs.renameSync(staged, scriptPath);
  for (let i = 0; i < 4; i++) assert.equal(await watcher.tick(), false);
  assert.deepEqual(events, []);

  fs.rmSync(debAppDir, { recursive: true, force: true });
  fs.rmSync(launcherBin, { force: true });

  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  assert.deepEqual(events, []);
  assert.equal(await watcher.tick(), true);
  await hostStopDone;

  assert.deepEqual(events, ['stop:internal', 'shutdown', 'finishClean', 'closeAfter', 'autostartRemoved:true']);
  assert.equal(fs.existsSync(autoFile), false);
  assert.equal(fs.existsSync(unrelatedAuto), true);
});

test('non-ENOENT errors (EACCES, EIO) and transient absences reset miss count and never false-stop', async (t) => {
  const root = makeTempDir(t, 'linux-watch-errors-');
  const scriptPath = path.join(root, 'app', 'resources', 'cindy-host', 'bin', 'host.mjs');
  writeFile(scriptPath, 'export {};\n');

  let mode: 'present' | 'enoent' | 'eacces' | 'eio' = 'enoent';
  let stopped = 0;
  const watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'linux',
    scriptPath,
    intervalMs: 60_000,
    requiredMisses: 3,
    recognizeUser: () => null,
    recognizeDeb: () => null,
    fs: {
      lstat: async targetPath => {
        if (mode === 'enoent') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        if (mode === 'eacces') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        if (mode === 'eio') throw Object.assign(new Error('io'), { code: 'EIO' });
        return fsp.lstat(targetPath);
      },
      stat: targetPath => fsp.stat(targetPath),
      readFile: (targetPath, enc) => fsp.readFile(targetPath, enc),
      rm: (targetPath, opts) => fsp.rm(targetPath, opts),
    },
    onUninstall: () => { stopped++; },
  });
  t.after(() => watcher.dispose());

  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  mode = 'eacces';
  assert.equal(await watcher.tick(), false);
  mode = 'enoent';
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  mode = 'eio';
  assert.equal(await watcher.tick(), false);
  mode = 'enoent';
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  mode = 'present';
  assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);

  mode = 'enoent';
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), true);
  assert.equal(stopped, 1);
});

test('user-dir installation upgrade pruning old release does NOT stop Host, while full uninstall DOES stop and clean autostart', {
  skip: process.platform === 'win32' ? 'recognizeLinuxUserInstallation requires POSIX uid and forward-slash symlinks' : false,
}, async (t) => {
  const root = makeTempDir(t, 'linux-watch-user-');
  const home = path.join(root, 'home');
  const xdgConfig = path.join(home, '.config');
  const v1 = createFakeUserInstall(home, '0.1.200');
  const uid = process.getuid?.() ?? -1;

  const desktopName = linuxUserDesktopName(v1.prefix);
  const autoFile = path.join(xdgConfig, 'autostart', desktopName);
  writeFile(autoFile, linuxAutostartEntry({ desktopName, exec: v1.launch, name: 'Cindy (User)' }));

  let stopped = 0;
  const watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'linux',
    scriptPath: v1.script,
    home,
    uid,
    env: { XDG_CONFIG_HOME: xdgConfig },
    intervalMs: 60_000,
    requiredMisses: 3,
    onUninstall: () => { stopped++; },
  });
  t.after(() => watcher.dispose());

  assert.equal(watcher.target?.kind, 'user');
  assert.equal(watcher.target?.autostart?.file, autoFile);
  assert.equal(watcher.target?.autostart?.exec, v1.launch);

  const v2Rel = 'releases/0.1.201-cafebabe';
  const v2Dir = path.join(v1.prefix, v2Rel);
  writeFile(path.join(v2Dir, 'Cindy'), '#!/bin/sh\n', 0o755);
  writeFile(path.join(v2Dir, 'resources', 'cindy-host', 'bin', 'host.mjs'), 'export const v = 2;\n');
  fs.unlinkSync(path.join(v1.prefix, 'current'));
  fs.symlinkSync(v2Rel, path.join(v1.prefix, 'current'));
  fs.rmSync(v1.releaseDir, { recursive: true, force: true });

  for (let i = 0; i < 5; i++) assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);
  assert.equal(await isLinuxInstallMissing(watcher.target!), false);

  fs.rmSync(v1.prefix, { recursive: true, force: true });
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), true);
  assert.equal(stopped, 1);

  assert.equal(await watcher.cleanupAutostartIfUninstalled(), true);
  assert.equal(fs.existsSync(autoFile), false);
});

test('cleanupRemovedLinuxAutostart refuses symlinks, unmarked entries, foreign Exec targets, existing executables, non-ENOENT errors, and wrong UID', async (t) => {
  const root = makeTempDir(t, 'linux-watch-autostart-');
  const uid = process.getuid?.() ?? -1;
  const missingExec = path.join(root, 'missing-bin');
  const existingExec = path.join(root, 'existing-bin');
  writeFile(existingExec, '#!/bin/sh\n', 0o755);

  const keepExisting = path.join(root, 'existing.desktop');
  writeFile(keepExisting, linuxAutostartEntry({ desktopName: 'existing.desktop', exec: existingExec, name: 'Cindy' }));
  assert.equal(await cleanupRemovedLinuxAutostart({ file: keepExisting, exec: existingExec }, uid), false);
  assert.equal(fs.existsSync(keepExisting), true);

  const unmarked = path.join(root, 'unmarked.desktop');
  writeFile(unmarked, `[Desktop Entry]\nType=Application\nExec=${missingExec}\n`);
  assert.equal(await cleanupRemovedLinuxAutostart({ file: unmarked, exec: missingExec }, uid), false);
  assert.equal(fs.existsSync(unmarked), true);

  const wrongExec = path.join(root, 'wrong-exec.desktop');
  writeFile(wrongExec, linuxAutostartEntry({ desktopName: 'wrong-exec.desktop', exec: '/usr/bin/something-else', name: 'Cindy' }));
  assert.equal(await cleanupRemovedLinuxAutostart({ file: wrongExec, exec: missingExec }, uid), false);
  assert.equal(fs.existsSync(wrongExec), true);

  const realTarget = path.join(root, 'real.desktop');
  const linkFile = path.join(root, 'link.desktop');
  writeFile(realTarget, linuxAutostartEntry({ desktopName: 'link.desktop', exec: missingExec, name: 'Cindy' }));
  fs.symlinkSync(realTarget, linkFile);
  assert.equal(await cleanupRemovedLinuxAutostart({ file: linkFile, exec: missingExec }, uid), false);
  assert.equal(fs.existsSync(linkFile), true);
  assert.equal(fs.existsSync(realTarget), true);

  const ioErrFile = path.join(root, 'io-err.desktop');
  writeFile(ioErrFile, linuxAutostartEntry({ desktopName: 'io-err.desktop', exec: missingExec, name: 'Cindy' }));
  assert.equal(await cleanupRemovedLinuxAutostart({ file: ioErrFile, exec: missingExec }, uid, {
    lstat: async targetPath => {
      if (targetPath === missingExec) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fsp.lstat(targetPath);
    },
    stat: fsp.stat,
    readFile: fsp.readFile,
    rm: fsp.rm,
  }), false);
  assert.equal(fs.existsSync(ioErrFile), true);

  const foreignUidFile = path.join(root, 'foreign-uid.desktop');
  writeFile(foreignUidFile, linuxAutostartEntry({ desktopName: 'foreign-uid.desktop', exec: missingExec, name: 'Cindy' }));
  assert.equal(await cleanupRemovedLinuxAutostart({ file: foreignUidFile, exec: missingExec }, uid >= 0 ? uid + 1 : 1000, {
    lstat: async targetPath => {
      if (targetPath === missingExec) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isFile: () => true, uid: 0 };
    },
    stat: fsp.stat,
    readFile: fsp.readFile,
    rm: fsp.rm,
  }), false);
  assert.equal(fs.existsSync(foreignUidFile), true);
});

test('non-uninstall stop (e.g. SIGTERM) disposes watch and never removes autostart; slow-fs overlapping ticks stay single-flight', async (t) => {
  const root = makeTempDir(t, 'linux-watch-slowfs-');
  const home = path.join(root, 'home');
  const xdgConfig = path.join(home, '.config');
  const v1 = createFakeUserInstall(home, '0.1.200');
  const uid = process.getuid?.() ?? -1;
  const desktopName = linuxUserDesktopName(v1.prefix);
  const autoFile = path.join(xdgConfig, 'autostart', desktopName);
  writeFile(autoFile, linuxAutostartEntry({ desktopName, exec: v1.launch, name: 'Cindy (User)' }));

  const slowDelayMs = Number(process.env.CINDY_TEST_SLOW_FS_MS ?? '25');
  let delayedOps = 0;
  let totalDelayMs = 0;
  const delayFs = <T>(op: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const start = performance.now();
    setTimeout(() => {
      delayedOps++;
      totalDelayMs += performance.now() - start;
      op().then(resolve, reject);
    }, slowDelayMs);
  });
  const slowFs: LinuxInstallWatchFs = {
    lstat: targetPath => delayFs(() => fsp.lstat(targetPath)),
    stat: targetPath => delayFs(() => fsp.stat(targetPath)),
    readFile: (targetPath, enc) => delayFs(() => fsp.readFile(targetPath, enc)),
    rm: (targetPath, opts) => delayFs(() => fsp.rm(targetPath, opts)),
  };

  let stopped = 0;
  const watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'linux',
    scriptPath: v1.script,
    home,
    uid,
    env: { XDG_CONFIG_HOME: xdgConfig },
    intervalMs: 60_000,
    requiredMisses: 3,
    fs: slowFs,
    recognizeUser: () => ({ prefix: v1.prefix, current: 'releases/0.1.200-deadbeef', region: 'global' }),
    onUninstall: () => { stopped++; },
  });
  t.after(() => watcher.dispose());
  assert.equal(watcher.target?.kind, 'user');

  fs.rmSync(v1.prefix, { recursive: true, force: true });
  const overlapping = await Promise.all([watcher.tick(), watcher.tick(), watcher.tick()]);
  assert.deepEqual(overlapping, [false, false, false]);
  assert.equal(stopped, 0);

  const midFlight = watcher.tick();
  watcher.dispose();
  assert.equal(await midFlight, false);
  assert.equal(stopped, 0);
  assert.equal(await watcher.cleanupAutostartIfUninstalled(), false);
  assert.equal(fs.existsSync(autoFile), true);
  assert.ok(delayedOps >= 2 && totalDelayMs >= slowDelayMs, `expected real slow-fs delay witness (ops=${delayedOps}, ms=${totalDelayMs})`);
});

test('macOS App Translocation stays inactive while dragging Cindy.app to Trash or another folder triggers clean Host stop', async (t) => {
  const translocated = '/private/var/folders/xx/yy/T/AppTranslocation/11111111-2222-3333-4444-555555555555/d/Cindy.app/Contents/Resources/cindy-host/bin/host.mjs';
  assert.equal(resolveMacosManagedInstall(translocated, { realpathSync: p => p }), null);
  assert.equal(startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'darwin',
    scriptPath: translocated,
    realpathSync: p => p,
    onUninstall: () => {},
  }).target, null);

  const root = makeTempDir(t, 'macos-watch-trash-');
  const appsDir = path.join(root, 'Applications');
  const trashDir = path.join(root, 'Trash');
  const appBundle = path.join(appsDir, 'Cindy.app');
  const scriptPath = path.join(appBundle, 'Contents', 'Resources', 'cindy-host', 'bin', 'host.mjs');
  writeFile(scriptPath, 'export const v = 1;\n');
  fs.mkdirSync(trashDir, { recursive: true });

  const events: string[] = [];
  let hostStopDone: Promise<unknown> | undefined;
  let watcher: ReturnType<typeof startLinuxInstallWatch> | undefined;
  const signalTarget = new EventEmitter();
  const hostStop = assembleHostStop((owner) => {
    events.push(`stop:${owner.source}`);
    watcher?.dispose();
    hostStopDone = finishHostStop(owner, {
      shutdown: async () => { events.push('shutdown'); },
      finishClean: async () => { events.push('finishClean'); },
      closeAfter: async () => { events.push('closeAfter'); },
      ownershipLost: () => false,
    }, { error: () => {}, fail: () => {} });
  }, signalTarget as unknown as Parameters<typeof assembleHostStop>[1]);

  watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'darwin',
    scriptPath,
    intervalMs: 60_000,
    requiredMisses: 3,
    onUninstall: () => hostStop.stop(),
  });
  t.after(() => watcher?.dispose());

  assert.equal(watcher.target?.kind, 'macos');
  assert.equal(watcher.target?.appBundlePath, appBundle);
  assert.equal(watcher.target?.autostart, null);

  fs.renameSync(appBundle, path.join(trashDir, 'Cindy.app'));
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  assert.deepEqual(events, []);
  assert.equal(await watcher.tick(), true);
  await hostStopDone;

  assert.deepEqual(events, ['stop:internal', 'shutdown', 'finishClean', 'closeAfter']);
  assert.equal(await watcher.cleanupAutostartIfUninstalled(), false);
});

test('macOS watch never false-stops during in-app update swap, manual Finder replace, or external disk disconnect', async (t) => {
  const root = makeTempDir(t, 'macos-watch-guards-');
  const appsDir = path.join(root, 'Applications');
  const appBundle = path.join(appsDir, 'Cindy.app');
  const scriptPath = path.join(appBundle, 'Contents', 'Resources', 'cindy-host', 'bin', 'host.mjs');
  writeFile(scriptPath, 'export const v = 1;\n');

  let stopped = 0;
  const watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'darwin',
    scriptPath,
    intervalMs: 60_000,
    requiredMisses: 3,
    onUninstall: () => { stopped++; },
  });
  t.after(() => watcher.dispose());

  const swapPrev = path.join(appsDir, '.Cindy.app.cindy-update-999-previous');
  fs.renameSync(appBundle, swapPrev);
  for (let i = 0; i < 5; i++) assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);
  fs.renameSync(swapPrev, appBundle);

  fs.rmSync(scriptPath);
  for (let i = 0; i < 5; i++) assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);
  writeFile(scriptPath, 'export const v = 2;\n');

  const extScript = '/Volumes/ExternalSSD/Apps/Cindy.app/Contents/Resources/cindy-host/bin/host.mjs';
  const extTarget = resolveMacosManagedInstall(extScript, { realpathSync: p => p });
  assert.ok(extTarget);
  assert.equal(extTarget.volumeRoot, '/Volumes/ExternalSSD');

  let diskMounted = false;
  const extFs: LinuxInstallWatchFs = {
    lstat: async targetPath => {
      if (targetPath === '/Volumes/ExternalSSD' && diskMounted) return { isFile: () => false, uid: 501 };
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    readFile: async () => '',
    rm: async () => {},
    readdir: async () => [],
  };
  assert.equal(await isLinuxInstallMissing(extTarget, extFs), false);
  diskMounted = true;
  assert.equal(await isLinuxInstallMissing(extTarget, extFs), true);
});

test('connected desktop pauses and resets install-watch misses on macOS and Linux, and stops once desktop disconnects', async (t) => {
  const root = makeTempDir(t, 'install-watch-desktop-connected-');
  const appBundle = path.join(root, 'Applications', 'Cindy.app');
  const movedBundle = path.join(root, 'OtherFolder', 'Cindy.app');
  const scriptPath = path.join(appBundle, 'Contents', 'Resources', 'cindy-host', 'bin', 'host.mjs');
  writeFile(scriptPath, 'export const v = 1;\n');
  fs.mkdirSync(path.dirname(movedBundle), { recursive: true });

  let connected: boolean | undefined = false;
  let throwCheck = false;
  let stopped = 0;
  let midTickConnect = false;
  const wrappedFs: LinuxInstallWatchFs = {
    lstat: async targetPath => {
      if (midTickConnect) {
        connected = true;
        midTickConnect = false;
      }
      return fs.promises.lstat(targetPath);
    },
    stat: targetPath => fs.promises.stat(targetPath),
    readFile: (targetPath, enc) => fs.promises.readFile(targetPath, enc),
    rm: (targetPath, opts) => fs.promises.rm(targetPath, opts),
    readdir: targetPath => fs.promises.readdir(targetPath),
  };

  const watcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'darwin',
    scriptPath,
    intervalMs: 60_000,
    requiredMisses: 3,
    fs: wrappedFs,
    hasDesktopClient: () => {
      if (throwCheck) throw new Error('probe failed');
      return connected;
    },
    onUninstall: () => { stopped++; },
  });
  t.after(() => watcher.dispose());

  fs.renameSync(appBundle, movedBundle);
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);

  connected = true;
  for (let i = 0; i < 5; i++) assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);

  connected = undefined;
  assert.equal(await watcher.tick(), false);
  throwCheck = true;
  assert.equal(await watcher.tick(), false);
  throwCheck = false;

  connected = false;
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  midTickConnect = true;
  assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);

  connected = false;
  assert.equal(await watcher.tick(), false);
  assert.equal(await watcher.tick(), false);
  assert.equal(stopped, 0);
  assert.equal(await watcher.tick(), true);
  assert.equal(stopped, 1);

  const linuxRoot = makeTempDir(t, 'linux-watch-desktop-connected-');
  const debScript = path.join(linuxRoot, 'usr', 'lib', 'cindy', 'resources', 'cindy-host', 'bin', 'host.mjs');
  writeFile(debScript, 'export const v = 1;\n');
  let linuxConnected = true;
  let linuxStopped = 0;
  const linuxWatcher = startLinuxInstallWatch({
    packaged: true,
    managed: true,
    platform: 'linux',
    scriptPath: debScript,
    intervalMs: 60_000,
    requiredMisses: 3,
    recognizeUser: () => null,
    recognizeDeb: () => 'cindy.desktop',
    hasDesktopClient: () => linuxConnected,
    onUninstall: () => { linuxStopped++; },
  });
  t.after(() => linuxWatcher.dispose());

  fs.rmSync(debScript);
  for (let i = 0; i < 4; i++) assert.equal(await linuxWatcher.tick(), false);
  assert.equal(linuxStopped, 0);

  linuxConnected = false;
  assert.equal(await linuxWatcher.tick(), false);
  assert.equal(await linuxWatcher.tick(), false);
  assert.equal(await linuxWatcher.tick(), true);
  assert.equal(linuxStopped, 1);
});
