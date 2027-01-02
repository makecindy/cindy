import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { publishWindowsTransportClose } from '../../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths, publishLinuxRetirement } from '../../../../desktop/src/main/linuxCutoverBinding.js';
import { captureCutoverStartup, startHostProfileCutover } from '../production-cutover.js';
import type { WindowsCutoverPorts } from '../windows-production-cutover.js';
import { capturePluginTaskWriter } from './pluginTaskRetirementCore.js';

const native = process.platform;
const windows = native !== 'linux';
const linux = native !== 'win32' && process.getuid?.() !== 0;
const stamp = () => ({ dataOwnerId: 'A', ownerGeneration: 19 });

function fixture(t: TestContext, system: 'win32' | 'linux') {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'plugin-retire-')));
  const paths = linuxCutoverPaths(root, 'global');
  const registry = join(paths.source, '.dev-instances');
  const staging = join(root, 'staging');
  fs.mkdirSync(join(staging, '.dev-instances'), { recursive: true, mode: 0o700 });
  fs.renameSync(staging, paths.source);
  if (native !== 'darwin' || system !== 'linux') fs.writeFileSync(join(paths.source, 'settings.json'), '{"synthetic":true}');
  const drizzle = join(root, 'drizzle');
  fs.mkdirSync(drizzle);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: native, configurable: true });
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.chmodSync(registry, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function publish(fault = '') {
    const loaders = ['--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs'];
    if (process.env.CINDY_TEST_SLOW_FS === '1') loaders.push('--import', './src/loaders/test-slow-fs.ts');
    execFileSync(process.execPath, [...loaders, fileURLToPath(new URL('../../test-support/plugin-retirement-platform.ts', import.meta.url)), root, system, fault],
      { stdio: ['ignore', 'pipe', 'inherit'] });
  }
  let held = true;
  const cutover = async () => {
    const startup = await captureCutoverStartup(paths.target, true);
    return startHostProfileCutover(paths.target, startup, drizzle, () => !held, () => {});
  };
  function linuxBoot() {
    const readdir = fs.promises.readdir;
    if (native === 'darwin') t.mock.method(fs.promises, 'readdir', (path: string) => {
      if (!path.startsWith('/proc/self/fd/')) return readdir(path);
      const file = fs.fstatSync(Number(path.slice(14)), { bigint: true });
      const dir = fs.lstatSync(registry, { bigint: true });
      assert.deepEqual([file.dev, file.ino], [dir.dev, dir.ino]);
      return readdir(registry);
    });
    const statfs = fs.statfsSync;
    if (native === 'darwin') t.mock.method(fs, 'statfsSync', (path: string, options: { bigint: true }) => {
      assert.ok(path.startsWith(root));
      return { ...statfs(path, options), type: 0xef53n };
    });
    const read = fs.readFileSync;
    const readAsync = fs.promises.readFile;
    const id = randomUUID();
    t.mock.method(fs.promises, 'readFile', (file: string, options: BufferEncoding) =>
      file === '/proc/sys/kernel/random/boot_id' ? Promise.resolve(id) : readAsync(file, options));
    t.mock.method(fs, 'readFileSync', (file: string, options: BufferEncoding) =>
      file === '/proc/stat' ? 'btime ' + (Math.floor(Date.now() / 1000) + 60) : read(file, options));
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  }
  const win = { boot: 'win32:v2:' + randomUUID(), started: Date.now() - 1000, lock: new AbortController() };
  const ports: WindowsCutoverPorts = {
    async boot() { return { boot: win.boot, machine: 'a'.repeat(64) }; },
    async inspect() { return { bootType: 0, started: win.started, singleton: '1234', writers: [] }; },
    async acquire() {
      const lock = win.lock = new AbortController();
      return { singletonPid: 42, signal: lock.signal, assertCurrent() { lock.signal.throwIfAborted(); }, async release() { lock.abort(); } };
    },
  };
  const windowsBoot = async () => {
    const startup = await captureCutoverStartup(paths.source, true, { enabled: true, ports });
    return startHostProfileCutover(paths.source, startup, drizzle, () => !held, () => {});
  };
  async function admit() {
    if (system === 'linux') {
      linuxBoot();
      return cutover();
    }
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await assert.rejects(windowsBoot(), { code: 'WRITER_RESTART_REQUIRED' });
    win.boot = 'win32:v2:' + randomUUID();
    t.mock.timers.tick(60_000);
    win.started = Date.now() - 1000;
    return windowsBoot();
  }
  return { publish, paths, win, registry, admit, reopen: system === 'linux' ? cutover : windowsBoot, hold() { held = false; } };
}

for (const system of [...windows ? ['win32' as const] : [], ...linux ? ['linux' as const] : []]) {
  test(system + ' production retirement binds a drained writer to one live account and lease', async t => {
    const f = fixture(t, system);
    f.publish();
    const live = await f.admit();
    const lease = live.admission!;
    try {
      assert.equal(capturePluginTaskWriter(lease, () => ({ ...stamp(), dataOwnerId: 'B' })), null);
      const check = capturePluginTaskWriter(lease, stamp);
      assert.ok(check);
      check();
      assert.throws(() => capturePluginTaskWriter(lease, () => ({ ...stamp(), ownerGeneration: 20 })));
      f.hold();
      assert.throws(check);
    } finally { await live.closeAfterShutdown(live.release); }
    assert.throws(() => capturePluginTaskWriter(lease, stamp));
  });

  test(system + ' reopens with its own receipt and refuses a retired lease or a substituted proof', async t => {
    const f = fixture(t, system);
    f.publish();
    const first = await f.admit();
    const old = capturePluginTaskWriter(first.admission!, stamp);
    try {
      assert.ok(old);
      old();
    } finally { await first.closeAfterShutdown(first.release); }
    assert.throws(old);
    if (system === 'win32') {
      await assert.rejects(f.reopen(), { code: 'WRITER_RESTART_REQUIRED' });
      f.win.boot = 'win32:v2:' + randomUUID();
      t.mock.timers.tick(60_000);
      f.win.started = Date.now() - 1000;
    }
    const next = await f.reopen();
    try {
      const check = capturePluginTaskWriter(next.admission!, stamp);
      assert.ok(check);
      check();
      assert.throws(old);
      if (system === 'linux') {
        const marker = join(f.paths.target, '.host-profile-import');
        fs.renameSync(marker, marker + '.old');
        fs.copyFileSync(marker + '.old', marker);
      } else {
        f.win.lock.abort();
      }
      assert.throws(check);
    } finally { await next.closeAfterShutdown(next.release); }
    if (system === 'linux') {
      const replaced = await f.reopen();
      try { assert.equal(capturePluginTaskWriter(replaced.admission!, stamp), null); }
      finally { await replaced.closeAfterShutdown(replaced.release); }
    }
  });

  test(system + ' does not elevate a replayed or incomplete retirement', async t => {
    const f = fixture(t, system);
    f.publish();
    if (system === 'linux') {
      const file = join(f.paths.receipt, 'record.json');
      fs.renameSync(file, file + '.old');
      fs.copyFileSync(file + '.old', file);
    } else {
      const db = new DatabaseSync(join(f.paths.source, 'handover-reboot.sqlite'));
      try { db.exec('UPDATE plugin_task_retirement SET generation = generation + 1'); }
      finally { db.close(); }
    }
    const live = await f.admit();
    try {
      live.admission!.assertCurrent();
      assert.equal(capturePluginTaskWriter(live.admission!, stamp), null);
    } finally { await live.closeAfterShutdown(live.release); }
  });

  test(system + ' detects replacement or withdrawal after admission', async t => {
    const f = fixture(t, system);
    f.publish();
    const live = await f.admit();
    try {
      const check = capturePluginTaskWriter(live.admission!, stamp);
      assert.ok(check);
      check();
      if (system === 'linux') fs.mkdirSync(join(f.paths.receipt, 'withdrawing'));
      else {
        const file = join(f.paths.source, 'handover-reboot.sqlite');
        try {
          fs.renameSync(file, file + '.old');
          fs.copyFileSync(file + '.old', file);
        } catch (error) {
          if (native !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          const db = new DatabaseSync(file);
          try { db.exec('DELETE FROM plugin_task_retirement'); }
          finally { db.close(); }
        }
      }
      assert.throws(check);
    } finally { await live.closeAfterShutdown(live.release); }
  });

  test(system + ' legacy transport receipt admits the profile without plugin privileges', async t => {
    const f = fixture(t, system);
    const boot = (system === 'win32' ? 'win32:v2:' : system + ':') + randomUUID();
    if (system === 'win32') publishWindowsTransportClose(f.paths.source, boot, 'A', 7, () => {});
    else publishLinuxRetirement(f.paths, f.paths.source, boot, 'A', 7);
    const live = await f.admit();
    try {
      live.admission!.assertCurrent();
      assert.equal(capturePluginTaskWriter(live.admission!, stamp), null);
    } finally { await live.closeAfterShutdown(live.release); }
  });

  test(system + ' refuses uncertain writes and a changed epoch or singleton while draining', t => {
    const f = fixture(t, system);
    for (const fault of ['uncertain', 'epoch', 'lease', 'late-uncertain']) f.publish(fault);
  });
}

if (linux) test('linux never seals plugin rights onto a manifest substituted after import', async t => {
  const f = fixture(t, 'linux');
  f.publish();
  const chmod = fs.fchmodSync;
  const file = join(f.paths.target, '.host-profile-import');
  let replaced = false;
  t.mock.method(fs, 'fchmodSync', (fd: number, mode: number) => {
    chmod(fd, mode);
    if (mode === 0o500) {
      fs.renameSync(file, file + '.old');
      fs.copyFileSync(file + '.old', file);
      replaced = true;
    }
  });
  syncBuiltinESMExports();
  const live = await f.admit();
  try {
    assert.equal(replaced, true);
    assert.equal(capturePluginTaskWriter(live.admission!, stamp), null);
  } finally { await live.closeAfterShutdown(live.release); }
});

if (windows) test('win32 legacy admission isolates delayed registration setup from live writer events', async t => {
  const created = new Set<string>();
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (path: string, options: fs.MakeDirectoryOptions) => {
    const result = mkdir(path, options);
    created.add(path);
    return result;
  });
  const f = fixture(t, 'win32');
  publishWindowsTransportClose(f.paths.source, 'win32:v2:' + randomUUID(), 'A', 7, () => {});
  const watch = fs.watch;
  let profileWatcher: fs.FSWatcher | undefined;
  t.mock.method(fs, 'watch', (path: string, options: fs.WatchOptions, listener: fs.WatchListener<string | Buffer>) => {
    const watcher = watch(path, options, listener);
    if (path === f.paths.source) {
      profileWatcher = watcher;
      if (created.has(f.registry)) queueMicrotask(() => watcher.emit('change', 'rename', '.dev-instances'));
    }
    return watcher;
  });
  syncBuiltinESMExports();
  const live = await f.admit();
  try {
    live.admission!.assertCurrent();
    assert.equal(capturePluginTaskWriter(live.admission!, stamp), null);
    assert.ok(profileWatcher);
    profileWatcher.emit('change', 'rename', '.dev-instances');
    assert.throws(() => live.admission!.assertCurrent(), { code: 'WRITER_STILL_RUNNING' });
  } finally { await live.closeAfterShutdown(live.release); }
});
