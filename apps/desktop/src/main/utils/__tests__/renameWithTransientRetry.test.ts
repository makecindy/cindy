import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isRetryableFsError,
  isWin32TransientFsError,
  renameWithTransientRetry,
  TransientRetryAbortedError,
  WIN32_TRANSIENT_RETRY_DELAYS_MS,
  withWin32TransientRetry,
} from '../renameWithTransientRetry.js';

/**
 * 测试价值（engineering-conventions.md §3.2）
 * - 生产入口与可观察结果：renameWithTransientRetry / withWin32TransientRetry；
 *   验证 Win32 瞬时锁退避恢复、耗尽附带 retryable:true、非 win32 与 ENOENT 零重试、assertCurrent 失效即中止。
 * - Bug / 规则依据：makecindy/cindy#14943（Windows Defender / 索引器占句柄导致作品库 rename 偶发 EPERM/EBUSY/EACCES）。
 * - 现有覆盖缺口：replaceFile.test.ts 仅测单次回退，不含 Win32 退避序列、assertCurrent 闸与 retryable 标记。
 * - 最小失败输入：win32 下 rename 前 N 次抛 EPERM；移除重试后 N=2 用例立即变红。
 * - tier：unit（纯 fake timers + 内存 spy，零真实等待与磁盘 IO）。
 */

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

async function runWithRecordedBackoff<T>(
  work: () => Promise<T>,
  steps = WIN32_TRANSIENT_RETRY_DELAYS_MS.length,
): Promise<{ outcome: { ok: true; value: T } | { ok: false; error: unknown }; delays: number[] }> {
  const delays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    cb: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    delays.push(Number(ms ?? 0));
    return origSetTimeout(cb, ms, ...args);
  }) as typeof globalThis.setTimeout);

  let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  const pending = work().then(
    (value) => { outcome = { ok: true, value }; },
    (error) => { outcome = { ok: false, error }; },
  );
  try {
    for (let i = 0; i <= steps && outcome === undefined; i += 1) {
      await vi.advanceTimersToNextTimerAsync();
    }
    await pending;
    return { outcome: outcome!, delays };
  } finally {
    setTimeoutSpy.mockRestore();
  }
}

describe('renameWithTransientRetry (#14943)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([1, 2, 5, 6] as const)(
    'win32 下 fs.promises.rename 前 %i 次抛 EPERM 后恢复成功，且每次重试前调用 assertCurrent',
    async (failures) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      let calls = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
        calls += 1;
        if (calls <= failures) throw errnoError('EPERM', 'operation not permitted');
      });
      const assertCurrent = vi.fn();

      const { outcome, delays } = await runWithRecordedBackoff(() =>
        renameWithTransientRetry('tmp.part', 'target.json', { assertCurrent }),
      );

      expect(outcome).toEqual({ ok: true, value: undefined });
      expect(renameSpy).toHaveBeenCalledTimes(failures + 1);
      expect(assertCurrent).toHaveBeenCalledTimes(failures);
      expect(delays).toEqual(WIN32_TRANSIENT_RETRY_DELAYS_MS.slice(0, failures));
    },
  );

  it.each(['EPERM', 'EBUSY', 'EACCES'] as const)(
    'win32 下对瞬时锁错误码 %s 退避重试并成功',
    async (code) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      let calls = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
        calls += 1;
        if (calls <= 2) throw errnoError(code);
      });
      const assertCurrent = vi.fn();

      const { outcome, delays } = await runWithRecordedBackoff(() =>
        renameWithTransientRetry('a.tmp', 'a.json', { assertCurrent }),
      );

      expect(outcome.ok).toBe(true);
      expect(calls).toBe(3);
      expect(assertCurrent).toHaveBeenCalledTimes(2);
      expect(delays).toEqual([50, 100]);
    },
  );

  it('win32 下全部 6 次退避（累计 3050ms）耗尽后失败，保留原错误类型并附带 retryable: true', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const lastError = errnoError('EPERM', 'still locked');
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lastError);
    const assertCurrent = vi.fn();

    const { outcome, delays } = await runWithRecordedBackoff(() =>
      renameWithTransientRetry('tmp.part', 'target.json', { assertCurrent }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe(lastError);
      expect(outcome.error).toMatchObject({ code: 'EPERM', retryable: true });
      expect(isRetryableFsError(outcome.error)).toBe(true);
    }
    expect(renameSpy).toHaveBeenCalledTimes(WIN32_TRANSIENT_RETRY_DELAYS_MS.length + 1);
    expect(assertCurrent).toHaveBeenCalledTimes(WIN32_TRANSIENT_RETRY_DELAYS_MS.length);
    expect(delays).toEqual([...WIN32_TRANSIENT_RETRY_DELAYS_MS]);
    expect(delays.reduce((sum, ms) => sum + ms, 0)).toBe(3050);
  });

  it.each(['darwin', 'linux'] as const)(
    '非 win32 平台（%s）下首次 EPERM 即返回，不重试也不标 retryable',
    async (platform) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const err = errnoError('EPERM', 'denied');
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(err);
      const assertCurrent = vi.fn();

      await expect(
        renameWithTransientRetry('tmp.part', 'target.json', { assertCurrent }),
      ).rejects.toBe(err);

      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(assertCurrent).not.toHaveBeenCalled();
      expect(isRetryableFsError(err)).toBe(false);
    },
  );

  it.each(['ENOENT', 'EEXIST', 'ENOTEMPTY'] as const)(
    'win32 下确定性错误 %s 不重试也不标 retryable',
    async (code) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const err = errnoError(code);
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(err);
      const assertCurrent = vi.fn();

      await expect(
        renameWithTransientRetry('tmp.part', 'target.json', { assertCurrent }),
      ).rejects.toBe(err);

      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(assertCurrent).not.toHaveBeenCalled();
      expect(isRetryableFsError(err)).toBe(false);
    },
  );

  it.each(['throw', 'return-false'] as const)(
    '重试等待期间作品库被替换（assertCurrent %s）立即中止且不再执行后续写入',
    async (mode) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(errnoError('EPERM'));
      const replacementError = new Error('library replaced');
      const assertCurrent = vi.fn(() => {
        if (mode === 'throw') throw replacementError;
        return false;
      });

      const { outcome, delays } = await runWithRecordedBackoff(() =>
        renameWithTransientRetry('tmp.part', 'target.json', { assertCurrent }),
      );

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        if (mode === 'throw') expect(outcome.error).toBe(replacementError);
        else expect(outcome.error).toBeInstanceOf(TransientRetryAbortedError);
        expect(isRetryableFsError(outcome.error)).toBe(false);
      }
      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(assertCurrent).toHaveBeenCalledTimes(1);
      expect(delays).toEqual([50]);
    },
  );

  it('识别 cindy-windows-atomic-rename.exe 的瞬时共享/访问锁 stderr，对非瞬时 OS 错误不重试', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const sharingErr = Object.assign(new Error('Command failed'), {
      code: 1,
      stderr: 'atomic directory entry replacement failed: The process cannot access the file (os error 32)',
    });
    const accessErr = Object.assign(new Error('Command failed'), {
      code: 1,
      stderr: 'atomic directory entry replacement failed: Access is denied. (os error 5)',
    });
    const notFoundErr = Object.assign(new Error('Command failed'), {
      code: 1,
      stderr: 'atomic directory entry replacement failed: The system cannot find the file (os error 2)',
    });

    expect(isWin32TransientFsError(sharingErr)).toBe(true);
    expect(isWin32TransientFsError(accessErr)).toBe(true);
    expect(isWin32TransientFsError(notFoundErr)).toBe(false);

    let attempts = 0;
    const assertCurrent = vi.fn();
    const { outcome } = await runWithRecordedBackoff(() =>
      withWin32TransientRetry(
        async () => {
          attempts += 1;
          if (attempts === 1) throw sharingErr;
          if (attempts === 2) throw accessErr;
          return 'ok';
        },
        { assertCurrent },
      ),
    );
    expect(outcome).toEqual({ ok: true, value: 'ok' });
    expect(attempts).toBe(3);
    expect(assertCurrent).toHaveBeenCalledTimes(2);

    let nonTransientAttempts = 0;
    await expect(
      withWin32TransientRetry(
        async () => {
          nonTransientAttempts += 1;
          throw notFoundErr;
        },
        { assertCurrent },
      ),
    ).rejects.toBe(notFoundErr);
    expect(nonTransientAttempts).toBe(1);
  });
});
