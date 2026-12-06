/**
 * 远程 Agent / 供应商分享本地 JSON 账本的原子落盘与陈旧临时文件清理工具（纯 Node，无 Electron 依赖）。
 *
 * 职责：
 * - 统一使用 `<target>.<pid>.<uuid>.tmp` 写入并原子 `rename` 替换目标文件，失败时清理临时文件；
 * - 仅在 Windows 上对 `rename` 命中杀软／索引瞬时锁（EPERM / EBUSY / EACCES）做有界退避重试；
 * - 异步清理进程异常退出遗留的陈旧 `.tmp` 文件（死亡 PID 立即清理，同 PID／无 PID 条目按存活时间判定），
 *   跳过当前在途临时文件与非普通文件，不阻断主流程。
 */
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const TRANSIENT_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_RENAME_RETRY_DELAYS_MS = [20, 50, 100];
export const DEFAULT_STALE_TMP_AGE_MS = 10 * 60_000;

export interface AtomicWriteOptions {
  mode?: number;
  activeTmpFiles?: Set<string>;
}

export interface StaleTmpCleanupOptions {
  activeTmpFiles?: ReadonlySet<string>;
  staleAgeMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM indicates the process exists under another privilege context.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function renameAtomicFile(tmpPath: string, targetPath: string): Promise<void> {
  const maxRetries = process.platform === 'win32' ? WIN_RENAME_RETRY_DELAYS_MS.length : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmpPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt >= maxRetries || !code || !TRANSIENT_WIN_RENAME_CODES.has(code)) throw error;
      await new Promise<void>((resolve) => { setTimeout(resolve, WIN_RENAME_RETRY_DELAYS_MS[attempt]!); });
    }
  }
}

export async function writeAtomicJsonFile(
  targetPath: string,
  body: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  options.activeTmpFiles?.add(tmpPath);
  try {
    if (options.mode !== undefined) {
      await fsp.writeFile(tmpPath, body, { encoding: 'utf8', mode: options.mode });
    } else {
      await fsp.writeFile(tmpPath, body, 'utf8');
    }
    await renameAtomicFile(tmpPath, targetPath);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    options.activeTmpFiles?.delete(tmpPath);
  }
}

/**
 * Extract an embedded PID from `<baseName>.<pid>.<ts|uuid>.tmp` or
 * `<baseName>.delta.json.<pid>.<uuid>.tmp` when present.
 */
function parseTmpPid(baseName: string, entryName: string): number | null {
  const prefix = `${baseName}.`;
  if (!entryName.startsWith(prefix) || !entryName.endsWith('.tmp')) return null;
  let rest = entryName.slice(prefix.length, -'.tmp'.length);
  if (rest.startsWith('delta.json.')) rest = rest.slice('delta.json.'.length);
  const match = /^(\d+)\./.exec(rest);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** Best-effort async sweep of leftover `<baseName>.*.tmp` files from crashed runs. */
export async function cleanupStaleTmpFiles(
  targetPath: string,
  options: StaleTmpCleanupOptions = {},
): Promise<number> {
  const dir = path.dirname(targetPath);
  const baseName = path.basename(targetPath);
  const prefix = `${baseName}.`;
  const staleAgeMs = options.staleAgeMs ?? DEFAULT_STALE_TMP_AGE_MS;
  const now = options.now ?? Date.now;
  const pidAlive = options.isPidAlive ?? isProcessAlive;
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith('.tmp')) continue;
    const fullPath = path.join(dir, entry);
    if (options.activeTmpFiles?.has(fullPath)) continue;
    try {
      const stat = await fsp.lstat(fullPath);
      if (!stat.isFile()) continue;
      const pid = parseTmpPid(baseName, entry);
      const deadOtherProcess = pid !== null && pid !== process.pid && !pidAlive(pid);
      const expired = now() - stat.mtimeMs >= staleAgeMs;
      if (!deadOtherProcess && !expired) continue;
      await fsp.rm(fullPath, { force: true });
      removed++;
    } catch {
      // Ignore concurrent deletion or transient permission errors on best-effort cleanup.
    }
  }
  return removed;
}
