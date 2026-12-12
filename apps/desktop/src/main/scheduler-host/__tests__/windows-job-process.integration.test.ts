import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { spawnWindowsJobProcess } from '../windows-background-process.js';

const addon = resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node');
const windows = process.platform === 'win32';

it.skipIf(!windows)('streams input and output through a shell job', async () => {
  const job = spawnWindowsJobProcess({ file: process.env.ComSpec!, shellCommand: 'findstr hello', env: process.env, addon });
  let output = '';
  job.child.stdout!.on('data', chunk => { output += chunk; });
  job.child.stderr!.resume();
  job.child.stdin!.end('hello\r\n');
  await new Promise<void>(done => job.child.once('close', () => done()));
  expect(output).toContain('hello');
}, 10000);

it.skipIf(!windows)('runs an unpackaged Electron Node script with piped stdio', async () => {
  const electron = createRequire(resolve('package.json'))('electron') as string;
  const job = spawnWindowsJobProcess({ file: electron, args: ['-e', "process.stdin.on('data', x => { console.log(x.toString()); console.error('err'); })"], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, addon });
  let output = '';
  let error = '';
  job.child.stdout!.on('data', chunk => { output += chunk; });
  job.child.stderr!.on('data', chunk => { error += chunk; });
  job.child.stdin!.end('electron-input');
  await new Promise<void>(done => job.child.once('close', () => done()));
  expect(output).toContain('electron-input');
  expect(error).toContain('err');
}, 10000);

it.skipIf(!windows)('terminates a redirected descendant after the root exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-job-test-'));
  const marker = join(dir, 'pid');
  const descendant = `require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`;
  const root = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore',detached:true}).unref()`;
  const job = spawnWindowsJobProcess({ file: process.execPath, args: ['-e', root], env: process.env, addon });
  job.child.stdout!.resume();
  job.child.stderr!.resume();
  try {
    await new Promise<void>(done => job.child.once('exit', () => done()));
    await expect.poll(() => existsSync(marker), { timeout: 5000 }).toBe(true);
    const pid = Number(readFileSync(marker, 'utf8'));
    expect(job.scopeEmpty()).toBe(false);
    expect(await new Promise(resolveResult => job.terminate(resolveResult))).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await new Promise(resolveResult => job.terminate(resolveResult));
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
