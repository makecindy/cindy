import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { holdOriginal } from './host-package-windows-observer.ts';

type HostCommand = ['serve'] | ['stop'] | ['status', '--json'];
const windows = process.platform === 'win32';

export function releaseLauncher(dir: string, args: HostCommand) {
  if (!windows) return { command: path.join(dir, 'cindy-host'), args, windowsVerbatimArguments: false };
  const cmd = path.join(dir, 'cindy-host.cmd');
  assert.doesNotMatch(cmd, /["%\r\n]/, 'Unsupported cmd launcher path');
  return {
    command: process.env.ComSpec || path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `""${cmd}" ${args.join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

export async function releaseCommand(dir: string, args: ['stop'] | ['status', '--json'], cwd: string, env: NodeJS.ProcessEnv) {
  const entry = releaseLauncher(dir, args);
  const { stdout } = await promisify(execFile)(entry.command, entry.args, {
    cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: entry.windowsVerbatimArguments, timeout: 15_000,
  });
  return stdout;
}

export function readProcessIdentity(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  if (windows) {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; if ($p) { $p | Select-Object ExecutablePath, ParentProcessId, CreationDate | ConvertTo-Json -Compress }`;
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    }).trim();
    if (!output) return null;
    const row = JSON.parse(output) as { ExecutablePath: string; ParentProcessId: number; CreationDate: string };
    return { executable: row.ExecutablePath, parent: row.ParentProcessId, started: row.CreationDate };
  }
  let output: string;
  try {
    output = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'stat=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='], {
      encoding: 'utf8', timeout: 5_000, env: { ...process.env, LANG: 'C' },
    }).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
  const row = /^(\S+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/.exec(output);
  assert.ok(row, `Unexpected process identity: ${output}`);
  if (row[1].includes('Z')) return null;
  let executable = row[4];
  if (process.platform === 'linux') {
    try { executable = realpathSync(`/proc/${pid}/exe`); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  return { executable, parent: Number(row[2]), started: row[3] };
}

export function verifyPackagedHost(dir: string, pid: number, launcherPid: number) {
  const identity = readProcessIdentity(pid);
  assert.ok(identity, 'Host exited before its identity could be checked');
  const executable = path.join(dir, 'bin', windows ? 'node.exe' : 'node');
  const samePath = (file: string) => windows ? realpathSync(file).toLowerCase() : realpathSync(file);
  assert.equal(samePath(identity.executable), samePath(executable), 'Host uses its bundled Node');
  assert.equal(windows ? identity.parent : pid, launcherPid, 'Endpoint belongs to the spawned launcher');
  assert.ok(identity.started);
  return identity;
}

export async function holdPackagedPair(dir: string, started: { pid: number; launcherPid: number; identity: ReturnType<typeof verifyPackagedHost> }, env: NodeJS.ProcessEnv) {
  const opened = await Promise.allSettled([started.pid, started.launcherPid].map(pid => holdOriginal(pid, env, true)));
  try {
    const [host, launcher] = opened.map(r => { if (r.status === 'rejected') throw r.reason; return r.value; });
    assert.deepEqual(verifyPackagedHost(dir, started.pid, started.launcherPid), started.identity);
    assert.ok(BigInt(launcher.identity.birth) <= BigInt(host.identity.birth), 'Launcher PID was reused');
    return { host, launcher };
  } catch (e) { for (const r of opened) if (r.status === 'fulfilled') r.value.detach(); throw e; }
}
