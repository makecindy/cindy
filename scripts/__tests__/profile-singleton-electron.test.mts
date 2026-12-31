import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { surviveLogoutUntilHostStops } from '../../apps/host/scripts/host-package-release.ts';
import { acquireDesktopStartupBarrier } from '../../apps/host/src/agent/platform-startup-barrier.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const requested = process.platform === 'darwin' && process.env.CINDY_REQUIRE_REAL_ELECTRON === '1';

const seenBySystem = (pid: number, key: string) =>
  execFileSync('/usr/bin/lsappinfo', ['info', '-only', key, String(pid)], { encoding: 'utf8' }).trim().replace(/^.*=/, '');

test('the process that holds the profile stays until the Host lets go when macOS shuts down', {
  skip: !requested && 'needs a real Electron on a disposable Mac', timeout: 60_000,
}, async t => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cindy-singleton-')));
  let child: ChildProcess | undefined;
  t.after(() => {
    child?.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const executable = createRequire(path.join(repo, 'apps/desktop/package.json'))('electron') as unknown as string;
  const bundle = path.join(root, 'Electron.app');
  cpSync(path.resolve(executable, '../../..'), bundle, { recursive: true, verbatimSymlinks: true });
  surviveLogoutUntilHostStops(bundle);
  const script = path.join(root, 'profile-singleton.cjs');
  const { build } = createRequire(path.join(repo, 'apps/host/package.json'))('esbuild') as typeof import('esbuild');
  await build({ entryPoints: [path.join(repo, 'apps/host/scripts/profile-singleton.cts')], outfile: script,
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] });
  const profile = path.join(root, 'profile');
  mkdirSync(profile);

  const barrier = await acquireDesktopStartupBarrier(profile, directory => {
    child = spawn(path.join(bundle, 'Contents/MacOS/Electron'), [script, directory], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    return child;
  });
  const pid = barrier.singletonPid!;
  // real-wait: macOS reports the type of another process, and Electron may still change it while starting
  await delay(3_000);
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
