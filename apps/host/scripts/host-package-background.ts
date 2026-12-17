import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { existingHost } from '../src/background.mjs';
import { releaseLauncher, verifyPackagedHost } from './host-package-launch.ts';

const [releaseDir, profile] = process.argv.slice(2);
assert.ok(path.isAbsolute(releaseDir) && path.isAbsolute(profile));
const current = await existingHost(profile);
if (current) {
  console.log(JSON.stringify({ ...current, started: false }));
} else {
  const log = openSync(path.join(profile, 'host-background.log'), 'a', 0o600);
  const { command, args, windowsVerbatimArguments } = releaseLauncher(releaseDir, ['serve']);
  const child = spawn(command, args, {
    cwd: profile, env: process.env, detached: true, windowsHide: true,
    windowsVerbatimArguments, stdio: ['ignore', log, log],
  });
  closeSync(log);
  let error: Error | undefined;
  child.on('error', cause => { error = cause; });
  child.unref();
  try {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const ready = await existingHost(profile);
      if (ready) {
        assert.ok(child.pid);
        const identity = verifyPackagedHost(releaseDir, ready.pid, child.pid);
        console.log(JSON.stringify({ ...ready, started: true, launcherPid: child.pid, identity }));
        break;
      }
      if (error) throw error;
      assert.equal(child.exitCode, null, 'Background launcher exited before readiness');
      assert.ok(Date.now() < deadline, 'Background launcher readiness timed out');
      await delay(50);
    }
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null && process.env.CINDY_TEST_MANAGED_STOP !== '1') {
      if (process.platform === 'win32') {
        const cleanup = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        cleanup.on('error', () => {});
      } else child.kill('SIGKILL');
    }
    throw error;
  }
}
