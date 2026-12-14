import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { readProcessIdentities } from '../../../desktop/src/main/processIdentity.js';
import { captureCutoverStartup } from './production-cutover.js';

test('Windows startup without the release gate never accepts a Desktop witness', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'windows-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await captureCutoverStartup(root), undefined);
  await assert.rejects(captureCutoverStartup(root, true), { code: 'HANDOVER_UNVERIFIED' });
  await writeFile(join(root, 'handover-reboot.sqlite'), 'not a valid receipt');
  await assert.rejects(captureCutoverStartup(root), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(captureCutoverStartup(root, true), { code: 'HANDOVER_UNVERIFIED' });
});

test('a packaged startup mutex excludes a second launcher while a generation owns its profile handle', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cutover-win-'));
  const file = join(root, 'synthetic-owner');
  const opts = { userDataDir: root, programName: 'CindyCutoverTest' + randomUUID(), timeoutMs: 200 };
  const holder = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:CUTOVER_FILE,'CreateNew','ReadWrite','None'); try { [Console]::WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } finally { $f.Dispose() }",
  ], { env: { ...process.env, CUTOVER_FILE: file }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const closed = once(holder, 'close');
  try {
    assert.match(String(await Promise.race([once(holder.stdout, 'data'), closed])), /held/);
    const pid = holder.pid!;
    const first = (await readProcessIdentities([pid])).get(pid);
    assert.ok(first && first.startedAtMs > 0);
    const barrier = await acquireWindowsPackagedInstanceBarrier(opts);
    try {
      assert.equal(barrier.isHeld(), true);
      await assert.rejects(acquireWindowsPackagedInstanceBarrier(opts), /busy/);
      assert.deepEqual((await readProcessIdentities([pid])).get(pid), first);
      await assert.rejects(open(file, 'r+'), { code: /^(?:EBUSY|EACCES|EPERM)$/ });
      holder.stdin.end('\n');
      assert.deepEqual(await closed, [0, null]);
      await (await open(file, 'r+')).close();
      assert.equal(barrier.isHeld(), true);
    } finally { await barrier.release(); }
    const successor = await acquireWindowsPackagedInstanceBarrier(opts);
    try { assert.equal(successor.isHeld(), true); } finally { await successor.release(); }
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});
