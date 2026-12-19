import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon, executePreRunHook } from '../pre-run-hook';
import { SchedulerProcessScope } from '../proc-util';

configurePreRunWindowsJobAddon(resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
configurePreRunPosixLauncher(resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

it.each([
  ['node', 'ignore'], ['node', 'inherit'], ['shell', 'ignore'], ['shell', 'inherit'],
] as const)('cleans a %s hook descendant with %s stdio after the root exits without a timeout', async (mode, stdio) => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-scope-'));
  const rootPid = join(dir, 'root');
  const childPid = join(dir, 'child');
  const script = join(dir, 'hook.cjs');
  const descendant = join(dir, 'child.cjs');
  writeFileSync(descendant, `require('fs').writeFileSync(${JSON.stringify(childPid)},String(process.pid));setInterval(()=>{},1000)`);
  writeFileSync(script, `const fs=require('fs');fs.writeFileSync(${JSON.stringify(rootPid)},String(process.pid));require('child_process').spawn(process.execPath,[${JSON.stringify(descendant)}],{stdio:${JSON.stringify(stdio)},detached:process.platform==='win32'}).unref();const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(childPid)})){clearInterval(t);process.exit(0)}},10)`);
  const scope = new SchedulerProcessScope();
  const command = mode === 'node' ? `cindy-node-script "${script}"` : `"${process.execPath}" "${script}"`;
  const running = scope.run(() => executePreRunHook({ command,
    stdinPayload: { event: 'schedule-pre-run', scheduleId: 's', scheduleName: 's', runId: 'r', firedAt: Date.now(), workingDir: undefined } }));
  try {
    await expect.poll(() => existsSync(rootPid) && existsSync(childPid), { timeout: 5000 }).toBe(true);
    const root = Number(readFileSync(rootPid, 'utf8'));
    const child = Number(readFileSync(childPid, 'utf8'));
    expect((await running).status).toBe('passed');
    expect(() => process.kill(root, 0)).toThrow();
    await expect.poll(() => { try { process.kill(child, 0); return true; } catch { return false; } }, { timeout: 5000 }).toBe(false);
    await expect.poll(() => scope.hasChildren).toBe(false);
  } finally {
    await scope.shutdown(5000);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
