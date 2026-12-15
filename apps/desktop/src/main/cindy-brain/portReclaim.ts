import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export interface PortReclaimLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

const OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

function rankBlockingLocalAddress(local: string, port: number): number | null {
  const suffix = `:${port}`;
  if (!local.endsWith(suffix)) return null;
  const host = local.slice(0, -suffix.length);
  switch (host) {
    case '127.0.0.1':
      return 0;
    case '0.0.0.0':
    case '*':
      return 1;
    case '[::]':
    case '::':
      return 2;
    case '[::1]':
    case '::1':
      return 3;
    default:
      return null;
  }
}

function pickBestRankPids(candidates: Array<{ rank: number; pid: number }>): number[] {
  if (candidates.length === 0) return [];
  const best = Math.min(...candidates.map((c) => c.rank));
  return [...new Set(candidates.filter((c) => c.rank === best).map((c) => c.pid))];
}

export async function findPortOwnerPids(
  port: number,
  options?: { includeAllLoopbackListeners?: boolean; timeoutMs?: number },
): Promise<number[]> {
  try {
    const candidates: Array<{ rank: number; pid: number }> = [];
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('netstat', ['-ano'], {
        windowsHide: true,
        maxBuffer: OUTPUT_MAX_BYTES,
        timeout: options?.timeoutMs,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
        if (!m) continue;
        const rank = rankBlockingLocalAddress(m[1], port);
        const pid = Number(m[2]);
        if (rank !== null && Number.isInteger(pid) && pid > 0) candidates.push({ rank, pid });
      }
    } else {
      const { stdout } = await execFileAsync(
        'lsof',
        ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'],
        { maxBuffer: OUTPUT_MAX_BYTES },
      );
      let currentPid: number | null = null;
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) {
          const pid = Number(line.slice(1));
          currentPid = Number.isInteger(pid) && pid > 0 ? pid : null;
        } else if (line.startsWith('n') && currentPid !== null) {
          const rank = rankBlockingLocalAddress(line.slice(1).trim(), port);
          if (rank !== null) candidates.push({ rank, pid: currentPid });
        }
      }
    }
    return options?.includeAllLoopbackListeners
      ? [...new Set(candidates.map(({ pid }) => pid))]
      : pickBestRankPids(candidates);
  } catch {
    return [];
  }
}

export async function killPortOwner(pid: number, logger?: PortReclaimLogger): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 4 || pid === process.pid) {
    logger?.warn('port reclaim 拒绝强杀受保护 PID', { pid, self: process.pid });
    return false;
  }
  try {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGKILL');
    }
    return true;
  } catch (err) {
    logger?.warn('port reclaim 强杀失败', { pid, err: String(err) });
    return false;
  }
}

export interface PortOwner { pid: number; name: string }

async function readPortOwner(pid: number): Promise<(PortOwner & { identity: string }) | null> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object Name,CreationDate | ConvertTo-Json -Compress`],
      { windowsHide: true, timeout: 5000, maxBuffer: OUTPUT_MAX_BYTES });
      const record = JSON.parse(stdout) as { Name?: unknown; CreationDate?: unknown };
      if (typeof record.Name !== 'string' || !record.CreationDate) return null;
      return { pid, name: record.Name, identity: JSON.stringify(record) };
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'comm='],
      { timeout: 5000, maxBuffer: OUTPUT_MAX_BYTES });
    const match = /^(.+?\b\d{4})\s+(.+)$/.exec(stdout.trim());
    return match ? { pid, name: path.basename(match[2]), identity: stdout.trim() } : null;
  } catch { return null; }
}

export async function reclaimLoopbackPort(port: number, logger?: PortReclaimLogger,
  confirm?: (owners: readonly PortOwner[]) => Promise<boolean>, isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const pids = await findPortOwnerPids(port);
  if (pids.length === 0) {
    logger?.info('port reclaim 未查到占用进程,直接重试监听', { port });
    return true;
  }
  if (!confirm || !isCurrent() || pids.some(pid => pid <= 4 || pid === process.pid)) return false;
  const owners = await Promise.all(pids.map(readPortOwner));
  if (owners.some(owner => owner === null) || !isCurrent()) return false;
  if (!await confirm(owners as PortOwner[]) || !isCurrent()) return false;
  const currentPids = await findPortOwnerPids(port);
  if (currentPids.length === 0) return true;
  const currentOwners = await Promise.all(currentPids.map(readPortOwner));
  if (currentOwners.length !== owners.length || currentOwners.some(owner => !owner ||
    !owners.some(previous => previous?.pid === owner.pid && previous.identity === owner.identity))) return false;
  let killedAny = false;
  for (const pid of currentPids) {
    if (!isCurrent()) return false;
    const killed = await killPortOwner(pid, logger);
    if (killed) {
      killedAny = true;
      logger?.info('port reclaim 已强杀占用进程', { port, pid });
    }
  }
  return killedAny;
}
