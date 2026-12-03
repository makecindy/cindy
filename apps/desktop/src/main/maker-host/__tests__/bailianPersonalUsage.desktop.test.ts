/**
 * Unit, #13056. Verify the real Desktop adapter does not run a command before
 * opt-in and that one CLI receipt supplies concurrent surfaces, with explicit
 * disconnect and owner changes invalidating its cache. Parser tests cannot
 * detect CLI process, owner-lifecycle or cache regressions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  access: vi.fn(async () => {}),
  run: vi.fn(async (_executable: string, args: string[], options: Record<string, unknown>) => {
    void options;
    return { stdout: args[0] === 'usage' ? JSON.stringify({ per1MonthPercentage: 0.2 }) : '' };
  }),
  dir: vi.fn(async () => '/temporary/isolated-bailian'),
  remove: vi.fn(async (_path: string) => {}),
  onQuit: vi.fn((fn: () => unknown) => { void fn; }),
  readdir: vi.fn(async () => [] as Array<{ isDirectory: () => boolean; name: string }>),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/test/user-data', once: vi.fn() } }));
vi.mock('node:fs/promises', () => ({
  access: mocks.access, mkdtemp: mocks.dir, readdir: mocks.readdir, rm: mocks.remove,
}));
vi.mock('../../lifecycle.js', () => ({ onQuit: (_name: string, fn: () => unknown) => mocks.onQuit(fn) }));
vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    execFile: (exe: string, args: string[], options: Record<string, unknown>, callback: (error: unknown, stdout: string) => void) => {
      const child = new EventEmitter();
      void mocks.run(exe, args, options).then(result => callback(null, result.stdout), error => callback(error, ''))
        .finally(() => child.emit('close'));
      return child;
    },
  };
});

import { createBailianPersonalUsageAdapter } from '../bailian-personal-usage.desktop';

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mocks.readdir.mockResolvedValue([]);
  mocks.remove.mockReset();
});

describe('Desktop Bailian CLI authorization', () => {
  it('reads once for all displays after explicit connection, with an isolated CLI profile', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await expect(adapter.read('a', false)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.run).not.toHaveBeenCalled();
    await expect(adapter.connect('a')).resolves.toMatchObject({
      status: 'ready', snapshot: { kind: 'bailian-personal-quota', usedPercent: 20 },
    });
    await Promise.all([adapter.read('a', false), adapter.read('a', true)]);
    expect(mocks.run.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([['auth', 'login'], ['usage', 'token-plan']]);
    expect(mocks.run.mock.calls[0]?.[2].env).toMatchObject({ BAILIAN_CONFIG_DIR: '/temporary/isolated-bailian' });
    await adapter.disconnect('a');
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await expect(adapter.read('a', false)).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('does not show the old owner’s result after the active Cindy account changes', async () => {
    let owner = 'a';
    const adapter = createBailianPersonalUsageAdapter(() => owner);
    await adapter.connect('a');
    owner = 'b';
    await expect(adapter.read('b', false)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  // 测试价值
  // - 生产入口与可观察结果：Desktop adapter disconnect/read → retained quota result remains stale and retryable.
  // - Bug 依据：PR #14976 当前 review #4775002909。
  // - 现有覆盖缺口：只有成功删除的断开路径。
  // - 最小失败输入与 tier：首个 rm 失败、同会话第二次 disconnect；unit。
  it('retains a failed disconnect for retry and keeps the stale snapshot actionable', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await adapter.connect('a');
    mocks.remove.mockRejectedValueOnce(new Error('profile still locked'));

    await expect(adapter.disconnect('a')).resolves.toMatchObject({ status: 'unavailable', error: 'unknown' });
    await expect(adapter.read('a', false)).resolves.toMatchObject({
      status: 'ready', stale: true, snapshot: { kind: 'bailian-personal-quota', usedPercent: 20 },
    });

    await expect(adapter.disconnect('a')).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
    expect(mocks.remove).toHaveBeenCalledTimes(2);
  });

  // 测试价值
  // - 生产入口与可观察结果：Desktop adapter factory → central quit disposer removes its isolated OAuth profile.
  // - Bug 依据：PR #14976 当前 review #4775002895。
  // - 现有覆盖缺口：仅覆盖 adapter 的显式 disconnect。
  // - 最小失败输入与 tier：active connected session + lifecycle quit；unit。
  it('registers graceful shutdown cleanup with the central lifecycle', async () => {
    const adapter = createBailianPersonalUsageAdapter(() => 'a');
    await adapter.connect('a');
    expect(mocks.onQuit).toHaveBeenCalledTimes(1);
    const onQuit = mocks.onQuit.mock.calls[0]?.[0] as (() => Promise<unknown>) | undefined;
    await onQuit?.();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await expect(adapter.read('a', false)).resolves.toMatchObject({ status: 'unavailable', error: 'no-credentials' });
  });

  // 测试价值
  // - 生产入口与可观察结果：Desktop adapter factory sweeps only this Cindy instance's abandoned temp profiles at startup.
  // - Bug 依据：PR #14976 当前 review #4775002895。
  // - 现有覆盖缺口：abandoned-session sweep previously ran only on Connect.
  // - 最小失败输入与 tier：matching profile directory whose PID no longer exists；unit。
  it('sweeps abandoned Bailian profiles at startup', async () => {
    const instanceTag = createHash('sha256').update('/test/user-data').digest('hex').slice(0, 16);
    const abandoned = `cindy-bailian-${instanceTag}-999999-abcdef`;
    mocks.readdir.mockResolvedValue([{ isDirectory: () => true, name: abandoned }]);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });

    createBailianPersonalUsageAdapter(() => 'a');
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(expect.stringContaining(abandoned), expect.anything()));
    killSpy.mockRestore();
  });

  // 测试价值
  // - 生产入口与可观察结果：启动和连接时继续清扫剩余旧授权目录，且可启动新授权。
  // - Bug 依据：PR #14976 复审发现一个锁定目录中断整轮清扫并阻止连接。
  // - 现有覆盖缺口：只有单个可正常删除的旧目录。
  // - 最小失败输入与 tier：两个已退出进程的目录，第一个持续删除失败；unit。
  it('continues cleanup and can connect when one abandoned profile is locked', async () => {
    const tag = createHash('sha256').update('/test/user-data').digest('hex').slice(0, 16);
    const locked = `cindy-bailian-${tag}-999998-abcdef`;
    const removable = `cindy-bailian-${tag}-999999-abcdef`;
    const entries = [locked, removable].map(name => ({ isDirectory: () => true, name }));
    mocks.readdir.mockResolvedValueOnce(entries).mockResolvedValueOnce([entries[0]!]);
    const error = Object.assign(new Error('profile still locked'), { code: 'EBUSY' });
    mocks.remove.mockImplementation(async path => { if (path.endsWith(locked)) throw error; });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });
    try {
      const adapter = createBailianPersonalUsageAdapter(() => 'a');
      await expect(adapter.connect('a')).resolves.toMatchObject({ status: 'ready' });
      expect(mocks.remove).toHaveBeenNthCalledWith(1, expect.stringContaining(locked), expect.anything());
      expect(mocks.remove).toHaveBeenNthCalledWith(2, expect.stringContaining(removable), expect.anything());
      expect(mocks.remove).toHaveBeenNthCalledWith(3, expect.stringContaining(locked), expect.anything());
    } finally {
      killSpy.mockRestore();
    }
  });
});
