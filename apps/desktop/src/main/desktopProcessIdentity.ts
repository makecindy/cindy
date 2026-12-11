import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DesktopProcessIdentity {
  startedAtMs: number;
  executablePath: string;
}

type IdentityCommand = (file: string, args: string[], options: {
  encoding: 'utf8'; timeout: number; maxBuffer: number; windowsHide: boolean;
  env?: NodeJS.ProcessEnv;
}) => Promise<{ stdout: string }>;

function validIdentity(value: unknown, platform: NodeJS.Platform): value is DesktopProcessIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<DesktopProcessIdentity>;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return typeof identity.startedAtMs === 'number' && Number.isFinite(identity.startedAtMs)
    && identity.startedAtMs > 0 && typeof identity.executablePath === 'string'
    && paths.isAbsolute(identity.executablePath);
}

export async function readDesktopProcessIdentity(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  runCommand: IdentityCommand = execFileAsync,
): Promise<DesktopProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const options = { encoding: 'utf8' as const, timeout: 5_000, maxBuffer: 16 * 1024, windowsHide: true };
  try {
    let identity: unknown;
    if (platform === 'win32') {
      const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = `$ErrorActionPreference = 'Stop'; `
        + `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); `
        + `$instance = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; `
        + `if ($null -ne $instance) { [pscustomobject]@{ `
        + `startedAtMs = ([DateTimeOffset]$instance.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds(); `
        + `executablePath = $instance.ExecutablePath } | ConvertTo-Json -Compress }`;
      const { stdout } = await runCommand(powershell,
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], options);
      identity = JSON.parse(stdout);
    } else {
      const psArgs = ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'comm='];
      const psOptions = { ...options, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } };
      const { stdout } = await runCommand('ps', psArgs, psOptions);
      const match = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(stdout.trim());
      if (!match) return null;
      let executablePath = match[2];
      if (platform === 'linux') {
        const executable = await runCommand('readlink', ['--', `/proc/${pid}/exe`], options);
        executablePath = executable.stdout.replace(/\n$/, '');
        if (executablePath.endsWith(' (deleted)')) return null;
        const after = await runCommand('ps', psArgs, psOptions);
        if (after.stdout !== stdout) return null;
      }
      identity = { startedAtMs: Date.parse(`${match[1]} UTC`), executablePath };
    }
    return validIdentity(identity, platform) ? identity : null;
  } catch {
    return null;
  }
}

export function isReusedDesktopInstancePid(
  record: { startedAtMs?: unknown; processIdentity?: unknown; rootDir?: unknown },
  current: DesktopProcessIdentity,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!validIdentity(current, platform)) return false;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const executable = paths.normalize(current.executablePath).replaceAll('\\', '/').toLowerCase();
  const name = paths.basename(current.executablePath).toLowerCase();
  if (/^(?:cindy|electron|node)(?:\.exe)?$/.test(name)
    || executable.includes('/cindy.app/') || executable.includes('/electron.app/')) return false;
  if (typeof record.rootDir === 'string' && paths.isAbsolute(record.rootDir)) {
    const root = paths.normalize(record.rootDir).replaceAll('\\', '/').toLowerCase();
    const resourcesIndex = root.indexOf('/resources/');
    const runtimeRoot = (resourcesIndex >= 0 ? root.slice(0, resourcesIndex) : root).replace(/\/$/, '');
    if (executable.startsWith(`${runtimeRoot}/`)) return false;
  }
  return isLaterProcessThan(record, current, platform);
}

export function isLaterProcessThan(
  record: { startedAtMs?: unknown; processIdentity?: unknown },
  current: DesktopProcessIdentity,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!validIdentity(current, platform)) return false;
  const toleranceMs = 2_000;
  if (record.processIdentity !== undefined) {
    if (!validIdentity(record.processIdentity, platform)) return false;
    const previous = record.processIdentity;
    if (current.startedAtMs > previous.startedAtMs + toleranceMs) return true;
    return platform === 'win32'
      && path.win32.normalize(previous.executablePath).toLowerCase()
        !== path.win32.normalize(current.executablePath).toLowerCase();
  }
  return typeof record.startedAtMs === 'number' && Number.isFinite(record.startedAtMs)
    && record.startedAtMs > 0 && current.startedAtMs > record.startedAtMs + toleranceMs;
}
