import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { captureCutoverStartup } from './production-cutover.js';

const profileHolderScript = `
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:CUTOVER_FILE, 'CreateNew', 'ReadWrite', 'None')
try {
  $holder = [System.Diagnostics.Process]::GetCurrentProcess()
  do {
    [Console]::Out.WriteLine("$PID $($holder.StartTime.ToFileTimeUtc())")
    [Console]::Out.Flush()
  } while ([Console]::In.ReadLine() -eq 'identity')
} finally {
  $file.Dispose()
}
`;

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
    '-NoProfile', '-NonInteractive', '-Command', profileHolderScript,
  ], { env: { ...process.env, CUTOVER_FILE: file }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const closed = once(holder, 'close');
  const output = createInterface({ input: holder.stdout, crlfDelay: Infinity });
  const identities = output[Symbol.asyncIterator]();
  const holderExited = closed.then(([code, signal]) => {
    throw new Error(`Profile holder exited before reporting its identity (code=${code}, signal=${signal})`);
  });
  const readHolderIdentity = async () => {
    const { done, value } = await Promise.race([identities.next(), holderExited]);
    assert.ok(!done, 'Profile holder closed its identity stream');
    return value;
  };
  try {
    const first = await readHolderIdentity();
    assert.match(first, new RegExp(`^${holder.pid} [1-9]\\d*$`));
    const barrier = await acquireWindowsPackagedInstanceBarrier(opts);
    try {
      assert.equal(barrier.isHeld(), true);
      await assert.rejects(acquireWindowsPackagedInstanceBarrier(opts), /busy/);
      holder.stdin.write('identity\n');
      assert.equal(await readHolderIdentity(), first);
      await assert.rejects(open(file, 'r+'), { code: /^(?:EBUSY|EACCES|EPERM)$/ });
      holder.stdin.end('\n');
      assert.deepEqual(await closed, [0, null]);
      await (await open(file, 'r+')).close();
      assert.equal(barrier.isHeld(), true);
    } finally { await barrier.release(); }
    const successor = await acquireWindowsPackagedInstanceBarrier(opts);
    try { assert.equal(successor.isHeld(), true); } finally { await successor.release(); }
  } finally {
    output.close();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});
