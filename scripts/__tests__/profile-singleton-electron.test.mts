import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runBehindHostUntilItStops } from '../../apps/host/scripts/host-package-release.ts';
import { acquireDesktopStartupBarrier } from '../../apps/host/src/agent/platform-startup-barrier.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const requested = process.platform === 'darwin' && process.env.CINDY_REQUIRE_REAL_ELECTRON === '1';

const mac = { skip: !requested && 'needs a real Electron on a disposable Mac', timeout: 90_000 };

const seenBySystem = (pid: number, key: string) =>
  execFileSync('/usr/bin/lsappinfo', ['info', '-only', key, String(pid)], { encoding: 'utf8' }).trim().replace(/^.*=/, '');

function running(pid: number) {
  try { return process.kill(pid, 0); } catch { return false; }
}

async function gone(pid: number) {
  const deadline = Date.now() + 5_000;
  // real-wait: another process has to end by itself
  while (running(pid) && Date.now() < deadline) await delay(50);
  return !running(pid);
}

async function packagedHelpers(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cindy-singleton-')));
  const started = new Set<number>();
  t.after(() => {
    for (const pid of started) try { process.kill(pid, 'SIGKILL'); } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const executable = createRequire(path.join(repo, 'apps/desktop/package.json'))('electron') as unknown as string;
  const bundle = path.join(root, 'Electron.app');
  cpSync(path.resolve(executable, '../../..'), bundle, { recursive: true, verbatimSymlinks: true });
  runBehindHostUntilItStops(bundle);
  const { build } = createRequire(path.join(repo, 'apps/host/package.json'))('esbuild') as typeof import('esbuild');
  await build({ entryPoints: {
    singleton: path.join(repo, 'apps/host/scripts/profile-singleton.cts'),
    power: path.join(repo, 'apps/desktop/src/main/host-platform/power-worker.desktop.ts'),
    proxy: path.join(repo, 'apps/host/src/chromium-proxy-worker.cjs'),
  }, outdir: root, outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] });
  const profile = path.join(root, 'profile');
  mkdirSync(profile);
  return { root, profile, started, electron: path.join(bundle, 'Contents/MacOS/Electron'), script: (name: string) => path.join(root, name + '.cjs') };
}

test('the process that holds the profile stays until the Host lets go when macOS shuts down', mac, async t => {
  const { profile, started, electron, script } = await packagedHelpers(t);
  let child: ChildProcess | undefined;
  let settled: Promise<void> | undefined;
  const types = new Set<string>();
  const watchType = async (pid: number) => {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      types.add(seenBySystem(pid, 'ApplicationType'));
      // real-wait: macOS reports the type of another process, and Electron changes it while starting
      await delay(5);
    }
  };
  const barrier = await acquireDesktopStartupBarrier(profile, directory => {
    child = spawn(electron, [script('singleton'), directory], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    started.add(child.pid!);
    settled = watchType(child.pid!);
    return child;
  });
  const pid = barrier.singletonPid!;
  await settled;
  assert.ok(!types.has('"Foreground"'), 'its icon must not show up in the Dock');
  assert.equal(seenBySystem(pid, 'ApplicationType'), '"BackgroundOnly"');
  assert.match(seenBySystem(pid, 'LSExcludeFromLogoutTermination'), /^(?:1|true)$/);

  child!.kill('SIGTERM');
  // real-wait: a process that obeyed the signal needs a moment to be gone
  await delay(2_000);
  barrier.assertCurrent();

  const exited = once(child!, 'exit');
  await barrier.release();
  assert.deepEqual(await exited, [0, null]);
});

test('the macOS placeholder keeps SingletonLock in the profile while parking Chromium userData outside it', mac, async t => {
  const { profile, started, electron, script } = await packagedHelpers(t);
  let child: ChildProcess | undefined;
  const barrier = await acquireDesktopStartupBarrier(profile, directory => {
    child = spawn(electron, [script('singleton'), directory], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    started.add(child.pid!);
    return child;
  });
  // real-wait: allow Chromium to finish whenReady() and initialize userData
  await delay(1_500);
  barrier.assertCurrent();

  const second = spawn(electron, [script('singleton'), profile], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  started.add(second.pid!);
  const [secondReply] = await once(second, 'message') as [string];
  assert.equal(secondReply, 'in-use', 'a second Electron instance must still see SingletonLock in the profile');
  await once(second, 'exit');

  const allowedLockEntries = new Set(['SingletonLock', 'SingletonSocket', 'SingletonCookie']);
  const duringRun = readdirSync(profile).filter(name => !allowedLockEntries.has(name));
  assert.deepEqual(duringRun, [], 'no Chromium userData files may be created inside the profile while running');

  const exited = once(child!, 'exit');
  await barrier.release();
  assert.deepEqual(await exited, [0, null]);

  const afterExit = readdirSync(profile).filter(name => !allowedLockEntries.has(name));
  assert.deepEqual(afterExit, [], 'no Chromium userData files may be written to the profile on exit');
});

test('the macOS placeholder leaves an existing Local State file untouched across start and release', mac, async t => {
  const { profile, started, electron, script } = await packagedHelpers(t);
  const localStatePath = path.join(profile, 'Local State');
  const initialContent = JSON.stringify({ profile: { info_cache: {} }, fixture: true });
  writeFileSync(localStatePath, initialContent, 'utf8');
  const past = new Date(Date.now() - 10_000);
  utimesSync(localStatePath, past, past);
  const beforeStat = statSync(localStatePath, { bigint: true });

  let child: ChildProcess | undefined;
  const barrier = await acquireDesktopStartupBarrier(profile, directory => {
    child = spawn(electron, [script('singleton'), directory], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    started.add(child.pid!);
    return child;
  });
  // real-wait: allow Chromium to finish whenReady() and settle any background pref timers
  await delay(1_500);
  barrier.assertCurrent();

  const duringStat = statSync(localStatePath, { bigint: true });
  assert.equal(readFileSync(localStatePath, 'utf8'), initialContent);
  assert.equal(duringStat.mtimeNs, beforeStat.mtimeNs);
  assert.equal(duringStat.ino, beforeStat.ino);

  const exited = once(child!, 'exit');
  await barrier.release();
  assert.deepEqual(await exited, [0, null]);

  const afterStat = statSync(localStatePath, { bigint: true });
  assert.equal(readFileSync(localStatePath, 'utf8'), initialContent);
  assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs);
  assert.equal(afterStat.ino, beforeStat.ino);
  const allowedEntries = new Set(['Local State', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']);
  assert.deepEqual(readdirSync(profile).filter(name => !allowedEntries.has(name)), []);
});

const parent = `
const child = require('node:child_process').spawn(process.argv[1], JSON.parse(process.argv[2]), { stdio: JSON.parse(process.argv[3]), env: { ...process.env, ...JSON.parse(process.argv[4]) } });
const up = () => process.send(child.pid);
if (child.stdout) child.stdout.once('data', up); else child.once('message', up);
setTimeout(() => process.exit(), 60_000);
`;

test('nothing started from the shared Electron outlives a Host that was killed', mac, async t => {
  const { root, profile, started, electron, script } = await packagedHelpers(t);
  const pipes = ['pipe', 'pipe', 'ignore'];
  const helpers = [
    { name: 'singleton', args: [script('singleton'), profile], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {}, obeysSigterm: false },
    { name: 'power', args: [script('power')], stdio: pipes, env: { CINDY_PLATFORM_PROFILE: path.join(root, 'power') }, obeysSigterm: true },
    { name: 'proxy', args: [script('proxy')], stdio: pipes, env: { CINDY_PROXY_WORKER_PROFILE: path.join(root, 'proxy') }, obeysSigterm: true },
  ];
  const start = async ({ args, stdio, env }: typeof helpers[number]) => {
    const host = spawn(process.execPath, ['-e', parent, electron, JSON.stringify(args), JSON.stringify(stdio), JSON.stringify(env)],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    started.add(host.pid!);
    const [pid] = await once(host, 'message') as [number];
    started.add(pid);
    return { host, pid };
  };
  for (const helper of helpers) await t.test(helper.name, async () => {
    if (helper.obeysSigterm) {
      const told = await start(helper);
      process.kill(told.pid, 'SIGTERM');
      assert.ok(await gone(told.pid), 'still running after SIGTERM');
      told.host.kill('SIGKILL');
    }
    const { host, pid } = await start(helper);
    // real-wait: Electron finishes starting after it first answers
    await delay(1_000);
    assert.ok(running(pid));
    host.kill('SIGKILL');
    assert.ok(await gone(pid), 'still running after its Host was killed');
  });
});
