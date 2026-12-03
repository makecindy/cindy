import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isRetryableFsError,
  isWin32TransientFsError,
  renameWithTransientRetry,
  TransientRetryAbortedError,
  TransientRetrySourceChangedError,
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
 * - 源身份复验：退避期间源文件被原子替换（dev/ino 变）、改写（大小变）、原地同长度改写（mtime 变）或删除时，重试与耗尽放弃前都抛
 *   TransientRetrySourceChangedError 且不再执行 rename；移除复验后对应用例变红。
 * - tier：unit（fake timers + spy，零真实等待，定时器推进由「已排定时器 / 已结算」信号驱动；源文件为 os.tmpdir 下的小文件，仅 lstat/写入）。
 */

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

/**
 * 信号驱动推进退避定时器（与 libraryVault.test.ts 的 driveFakeRetryTimers 同一写法）：
 * 有已排定时器就推进；没有就挂起，直到被测函数排下一个定时器或已结算才醒来。
 * 源身份复验做的真实 lstat 再慢也只是推迟唤醒，不靠固定轮数赌 IO 跑完（engineering-conventions.md §3.4）。
 */
async function runWithRecordedBackoff<T>(
  work: () => Promise<T>,
): Promise<{ outcome: { ok: true; value: T } | { ok: false; error: unknown }; delays: number[] }> {
  const delays: number[] = [];
  let settled = false;
  let wake: (() => void) | null = null;
  const notify = () => {
    const fn = wake;
    wake = null;
    fn?.();
  };
  const origSetTimeout = globalThis.setTimeout;
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    cb: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    delays.push(Number(ms ?? 0));
    const handle = origSetTimeout(cb, ms, ...args);
    notify();
    return handle;
  }) as typeof globalThis.setTimeout);

  let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  const pending = work().then(
    (value) => { outcome = { ok: true, value }; },
    (error) => { outcome = { ok: false, error }; },
  ).finally(() => {
    settled = true;
    notify();
  });
  try {
    while (!settled) {
      if (vi.getTimerCount() > 0) {
        await vi.advanceTimersToNextTimerAsync();
      } else {
        await new Promise<void>((resolve) => {
          if (settled || vi.getTimerCount() > 0) {
            resolve();
            return;
          }
          wake = resolve;
        });
      }
    }
    await pending;
    return { outcome: outcome!, delays };
  } finally {
    setTimeoutSpy.mockRestore();
  }
}

describe('renameWithTransientRetry (#14943)', () => {
  let dir = '';
  const src = (name: string) => path.join(dir, name);

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-rename-retry-'));
    await fs.promises.writeFile(src('tmp.part'), 'staged');
    await fs.promises.writeFile(src('a.tmp'), 'staged');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.promises.rm(dir, { recursive: true, force: true });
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
        renameWithTransientRetry(src('tmp.part'), 'target.json', { assertCurrent }),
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
        renameWithTransientRetry(src('a.tmp'), 'a.json', { assertCurrent }),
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
      renameWithTransientRetry(src('tmp.part'), 'target.json', { assertCurrent }),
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
        renameWithTransientRetry(src('tmp.part'), 'target.json', { assertCurrent }),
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
        renameWithTransientRetry(src('tmp.part'), 'target.json', { assertCurrent }),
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
        renameWithTransientRetry(src('tmp.part'), 'target.json', { assertCurrent }),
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

  it.each(['swap', 'rewrite', 'delete'] as const)(
    '退避期间源文件被%s时，重试前抛 TransientRetrySourceChangedError 且不再 rename',
    async (mode) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const realRename = fs.promises.rename.bind(fs.promises);
      const source = src('tmp.part');
      let calls = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (from === source && to === src('target.json')) {
          calls += 1;
          if (mode === 'swap') {
            // 同大小、不同对象：只有 dev/ino 能看出来
            await fs.promises.writeFile(src('evil.tmp'), 'evil!!');
            await realRename(src('evil.tmp'), source);
          } else if (mode === 'rewrite') {
            await fs.promises.appendFile(source, '+more');
          } else {
            await fs.promises.unlink(source);
          }
          throw errnoError('EBUSY');
        }
        return realRename(from, to);
      });
      const assertCurrent = vi.fn(() => true);

      const { outcome, delays } = await runWithRecordedBackoff(() =>
        renameWithTransientRetry(source, src('target.json'), { assertCurrent }),
      );

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(TransientRetrySourceChangedError);
        expect(outcome.error).toBeInstanceOf(TransientRetryAbortedError);
        expect(isRetryableFsError(outcome.error)).toBe(false);
      }
      expect(calls).toBe(1);
      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(assertCurrent).toHaveBeenCalledTimes(1);
      expect(delays).toEqual([50]);
      expect(fs.existsSync(src('target.json'))).toBe(false);
    },
  );

  it('退避期间源文件被原地改写（同 inode、同长度，GOOD→EVIL）时，重试前抛 TransientRetrySourceChangedError，旧目标不动', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const realRename = fs.promises.rename.bind(fs.promises);
    const source = src('tmp.part');
    const target = src('target.json');
    await fs.promises.writeFile(source, 'GOOD!!');
    // 把修改时间拨到过去，保证原地改写后的 mtime 必然不同（不依赖文件系统时间精度）
    const past = new Date('2020-01-01T00:00:00Z');
    await fs.promises.utimes(source, past, past);
    await fs.promises.writeFile(target, 'old!!');
    const inoBefore = (await fs.promises.lstat(source, { bigint: true })).ino;
    let calls = 0;
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === target) {
        calls += 1;
        // 原地覆盖内容：inode、长度都不变
        const fh = await fs.promises.open(source, 'r+');
        try {
          await fh.write('EVIL!!', 0);
        } finally {
          await fh.close();
        }
        throw errnoError('EBUSY');
      }
      return realRename(from, to);
    });
    const assertCurrent = vi.fn(() => true);

    const { outcome, delays } = await runWithRecordedBackoff(() =>
      renameWithTransientRetry(source, target, { assertCurrent }),
    );

    const after = await fs.promises.lstat(source, { bigint: true });
    expect(after.ino).toBe(inoBefore);
    expect(after.size).toBe(6n);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TransientRetrySourceChangedError);
      expect(isRetryableFsError(outcome.error)).toBe(false);
    }
    expect(calls).toBe(1);
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([50]);
    expect(await fs.promises.readFile(target, 'utf8')).toBe('old!!');
  });

  it('重试耗尽放弃前也复验源身份：最后一次尝试期间被替换时不返回 retryable 原错误', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const realRename = fs.promises.rename.bind(fs.promises);
    const source = src('tmp.part');
    let calls = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from === source) {
        calls += 1;
        if (calls === WIN32_TRANSIENT_RETRY_DELAYS_MS.length + 1) {
          await fs.promises.writeFile(src('evil.tmp'), 'evil!!');
          await realRename(src('evil.tmp'), source);
        }
        throw errnoError('EPERM', 'still locked');
      }
      return realRename(from, to);
    });
    const assertCurrent = vi.fn(() => true);

    const { outcome } = await runWithRecordedBackoff(() =>
      renameWithTransientRetry(source, src('target.json'), { assertCurrent }),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TransientRetrySourceChangedError);
      expect(isRetryableFsError(outcome.error)).toBe(false);
    }
    expect(calls).toBe(WIN32_TRANSIENT_RETRY_DELAYS_MS.length + 1);
  });

  it('withWin32TransientRetry 给出 sourcePath 时同样复验（link/replace 类调用方）', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const source = src('a.tmp');
    let attempts = 0;
    const { outcome } = await runWithRecordedBackoff(() =>
      withWin32TransientRetry(
        async () => {
          attempts += 1;
          await fs.promises.rm(source);
          await fs.promises.writeFile(source, 'evil!');
          throw errnoError('EPERM');
        },
        { assertCurrent: () => true, sourcePath: source },
      ),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBeInstanceOf(TransientRetrySourceChangedError);
    expect(attempts).toBe(1);
  });

  // Anchor chain: directories are pinned (dev/ino/kind) before the first attempt and re-checked before
  // each retry, so a swap of the target directory or of any ancestor during backoff stops the retry.
  // tier: unit; minimum failure is one EPERM plus one directory swap inside the op.
  it.each(['target-dir', 'ancestor-link'] as const)(
    '退避期间锚定目录被替换（%s）时重试前抛 TransientRetryAbortedError，不再执行操作',
    async (mode) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const parent = src('lib');
      const leaf = path.join(parent, 'meta');
      await fs.promises.mkdir(leaf, { recursive: true });
      let attempts = 0;
      const { outcome, delays } = await runWithRecordedBackoff(() =>
        withWin32TransientRetry(
          async () => {
            attempts += 1;
            if (mode === 'target-dir') {
              await fs.promises.rename(leaf, src('meta-old'));
              await fs.promises.mkdir(leaf);
            } else {
              // Ancestor becomes a link to the moved original: lstat(leaf) still sees the same
              // inode through it, so only the ancestor anchor can notice the swap.
              await fs.promises.rename(parent, src('lib-old'));
              await fs.promises.symlink(src('lib-old'), parent, 'junction');
            }
            throw errnoError('EPERM');
          },
          { assertCurrent: () => true, anchorPaths: [leaf, parent, dir] },
        ),
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toBeInstanceOf(TransientRetryAbortedError);
      expect(attempts).toBe(1);
      expect(delays).toEqual([WIN32_TRANSIENT_RETRY_DELAYS_MS[0]]);
    },
  );

  // Unanchorable means main's behavior: fail on the first transient error, marked retryable, no backoff.
  // tier: unit; minimum failure is one EPERM with a missing anchor or a missing source.
  it.each(['missing-anchor', 'missing-source'] as const)(
    '锚定不了身份（%s）时不重试：首个瞬时错误立即失败并标 retryable，与 main 一致',
    async (mode) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const lockError = errnoError('EPERM', 'locked');
      let attempts = 0;
      const options = mode === 'missing-anchor'
        ? { assertCurrent: () => true, anchorPaths: [src('no-such-dir'), dir] }
        : { assertCurrent: () => true, sourcePath: src('no-such-source'), anchorPaths: [dir] };
      const { outcome, delays } = await runWithRecordedBackoff(() =>
        withWin32TransientRetry(async () => {
          attempts += 1;
          throw lockError;
        }, options),
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBe(lockError);
        expect(outcome.error).toMatchObject({ code: 'EPERM', retryable: true });
      }
      expect(attempts).toBe(1);
      expect(delays).toEqual([]);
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
