import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { observeProfileSingleton } from './profile-coexistence.js';
import { withWindowsWorktreeGuard } from './worktree-restore.js';
import type { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';

test('restore admits only the live helper owning this window and rechecks it at mutation', { timeout: 10_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-helper-')));
  const other = join(root, 'other');
  mkdirSync(other);
  const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('disconnect',()=>process.exit())"],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.connected) child.disconnect(); await exit; rmSync(root, { recursive: true, force: true }); });
  await once(child, 'message');
  const pid = child.pid!;
  let windowOwner = pid;
  let locked = true;
  let releases = 0;
  const lifetime = new AbortController();
  observeProfileSingleton(root, child, lifetime.signal, () => locked);
  const acquire: typeof acquireWindowsPackagedInstanceBarrier = async options => {
    if (!await options.verifyClientOwner!(windowOwner)) throw new Error('unknown window');
    return { isHeld: () => true, release: async () => { ++releases; } };
  };
  const guarded = (profile: string, run: (check: () => boolean) => Promise<void>) =>
    withWindowsWorktreeGuard(profile, () => true, run, acquire, undefined, async () => false);
  windowOwner = process.pid;
  await assert.rejects(guarded(root, async () => assert.fail()), /unknown window/);
  windowOwner = pid;
  await assert.rejects(guarded(other, async () => assert.fail()), /unknown window/);
  await guarded(root, async held => {
    assert.ok(held());
    locked = false;
    assert.equal(held(), false);
  });
  await assert.rejects(guarded(root, async () => assert.fail()), /unknown window/);
  locked = true;
  await guarded(root, async held => {
    assert.ok(held());
    child.disconnect();
    assert.equal(held(), false);
  });
  assert.equal(releases, 2);
});
