import * as fs from 'node:fs';

/**
 * Windows 瞬时文件锁冲突（Defender 实时扫描 / 系统索引器短暂占句柄）退避序列。
 * 共 6 次退避（累计 3050ms，约 3.05s）：1 次首次尝试 + 最多 6 次重试 = 共 7 次尝试。
 */
export const WIN32_TRANSIENT_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1500] as const;

const WIN32_TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/**
 * `cindy-windows-atomic-rename.exe`（Rust `std::io::Error`）在命中 Win32 共享/访问锁时
 * 输出的 OS 错误号：5 = ERROR_ACCESS_DENIED、32 = ERROR_SHARING_VIOLATION、33 = ERROR_LOCK_VIOLATION。
 */
const WIN32_ATOMIC_RENAME_TRANSIENT_OS_ERROR_RE = /\(os error (?:5|32|33)\)/;

export class TransientRetryAbortedError extends Error {
  readonly code = 'TRANSIENT_RETRY_ABORTED' as const;
  readonly retryable = false as const;

  constructor(message = 'Target invalidated during transient lock retry') {
    super(message);
    this.name = 'TransientRetryAbortedError';
  }
}

export interface Win32TransientRetryOptions {
  /**
   * 每次重试前必须执行的现时校验回调：抛错或返回 false 时立即中止，不再执行后续写入/删除。
   */
  assertCurrent: () => void | boolean | Promise<void | boolean>;
  delaysMs?: readonly number[];
}

export function isWin32TransientFsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && WIN32_TRANSIENT_FS_ERROR_CODES.has(code)) {
    return true;
  }
  const stderr = 'stderr' in error ? (error as { stderr?: unknown }).stderr : undefined;
  if (typeof stderr === 'string' && WIN32_ATOMIC_RENAME_TRANSIENT_OS_ERROR_RE.test(stderr)) {
    return true;
  }
  return false;
}

export function isRetryableFsError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && (error as { retryable?: unknown }).retryable === true
  );
}

function markErrorRetryable(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) {
    try {
      Object.defineProperty(error, 'retryable', {
        value: true,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return error;
    } catch {
      const message = error instanceof Error ? error.message : String(error);
      const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
      return Object.assign(new Error(message, { cause: error }), { code, retryable: true as const });
    }
  }
  return Object.assign(new Error(String(error)), { retryable: true as const });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 仅在 `win32` 平台且命中瞬时锁错误（`EPERM` / `EBUSY` / `EACCES`）时按退避序列重试。
 * 非 `win32` 平台与 `ENOENT` 等确定性错误首次失败即原样抛出。
 * 每次重试前必调 `assertCurrent`，防止重试等待窗口内作品库被替换后误写旧库。
 * 重试耗尽后保留原始错误类型并附带 `retryable: true`。
 */
export async function withWin32TransientRetry<T>(
  operation: () => Promise<T>,
  options: Win32TransientRetryOptions,
): Promise<T> {
  const delays = options.delaysMs ?? WIN32_TRANSIENT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (process.platform !== 'win32' || !isWin32TransientFsError(error)) {
        throw error;
      }
      if (attempt >= delays.length) {
        throw markErrorRetryable(error);
      }
      await delay(delays[attempt]);
      const current = await options.assertCurrent();
      if (current === false) {
        throw new TransientRetryAbortedError();
      }
    }
  }
}

/**
 * Win32 瞬时锁退避版 `fs.promises.rename`；非 `win32` 与确定性错误原样直通。
 */
export async function renameWithTransientRetry(
  oldPath: string,
  newPath: string,
  options: Win32TransientRetryOptions,
): Promise<void> {
  await withWin32TransientRetry(() => fs.promises.rename(oldPath, newPath), options);
}
