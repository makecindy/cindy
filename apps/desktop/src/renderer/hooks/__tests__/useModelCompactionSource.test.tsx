// @vitest-environment jsdom
/*
 * 测试价值
 * - 生产入口与可观察结果：#12517 的来源推导 hook（useModelCompactionSource）——
 *   model view 的 payload 只带有效 pct 与 isCustomized，「继承全局」必须经本机
 *   `maker:model-compaction:global:get` 推导。断言落在 hook 的返回值（设置页徽标与
 *   圆环面板共用）以及 global:get 的调用与否上。
 * - 规则依据：issue #12517 解析序「模型自定义 > 继承全局 > 内置默认」；全局通道
 *   不进 device-link allowlist，远程（云实例设置页）不能误用本机设置；旧 preload
 *   没有这条通道。写入侧由 main 广播 providersChanged，账号切换走 owner 代次。
 * - 最小失败输入：全局 source='global' 时非自定义仍显示「默认」（漏推导）；模型
 *   自定义被全局盖成「继承全局」（优先级倒挂）；旧账号迟到的 global:get 回答覆盖
 *   新账号（owner 泄漏）；远程页调用了本机 global:get（越权读取）。
 * - tier：unit（jsdom + renderHook 驱动真实 hook，deferred IPC，无真实等待）。
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelSettingsSourceContext, type ModelSettingsSource } from '@/components/settings/modelSettingsSource';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useModelCompactionSource } from '../useModelCompactionSource';

const mocks = vi.hoisted(() => ({
  get: vi.fn<() => Promise<{ pct: number; source: 'global' | 'default' }>>(),
  providersChanged: null as null | (() => void),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const inherited = { pct: 70, isCustomized: false };
const customized = { pct: 80, isCustomized: true };

const remoteSource = { maker: {} } as unknown as ModelSettingsSource;

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a', 1);
  mocks.get.mockResolvedValue({ pct: 90, source: 'default' });
  mocks.providersChanged = null;
  Object.assign(window, {
    electronAPI: {
      maker: {
        getGlobalModelCompaction: mocks.get,
        onProvidersChanged: (listener: () => void) => {
          mocks.providersChanged = listener;
          return () => { mocks.providersChanged = null; };
        },
      },
    },
  });
});
afterEach(() => {
  cleanup();
});

describe('useModelCompactionSource', () => {
  it('resolves the global layer for a non-customized model and keeps custom on top', async () => {
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await waitFor(() => expect(hook.result.current).toBe('default'));

    mocks.get.mockResolvedValue({ pct: 70, source: 'global' });
    await act(async () => { mocks.providersChanged?.(); });
    await waitFor(() => expect(hook.result.current).toBe('global'));
    hook.unmount();

    // The model's own override wins over an inherited global value.
    const overriding = renderHook(() => useModelCompactionSource(customized));
    await waitFor(() => expect(overriding.result.current).toBe('custom'));
    overriding.unmount();
  });

  it('falls back to the built-in default only when the preload lacks the global channel', async () => {
    Object.assign(window, { electronAPI: { maker: { onProvidersChanged: () => () => {} } } });
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});
    expect(hook.result.current).toBe('default');
    hook.unmount();
  });

  it('keeps source unknown while the global read is pending or fails, then recovers on broadcast', async () => {
    const pending = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(pending.promise);
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});
    expect(hook.result.current).toBeNull();
    await act(async () => { pending.resolve({ pct: 70, source: 'global' }); });
    await waitFor(() => expect(hook.result.current).toBe('global'));
    hook.unmount();

    mocks.get.mockRejectedValueOnce(new Error('bridge down'));
    const failed = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});
    expect(failed.result.current).toBeNull();

    mocks.get.mockResolvedValue({ pct: 70, source: 'global' });
    await act(async () => { mocks.providersChanged?.(); });
    await waitFor(() => expect(failed.result.current).toBe('global'));
    failed.unmount();
  });

  it('follows another window’s global write via the providers broadcast and drops an older reply', async () => {
    const first = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(first.promise);
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});

    // Two broadcasts in flight: the newer answer (default) must beat the older one (global).
    const stale = deferred<{ pct: number; source: 'global' | 'default' }>();
    const fresh = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    await act(async () => { mocks.providersChanged?.(); });
    await act(async () => { mocks.providersChanged?.(); });
    await act(async () => { fresh.resolve({ pct: 90, source: 'default' }); });
    await waitFor(() => expect(hook.result.current).toBe('default'));
    await act(async () => { stale.resolve({ pct: 70, source: 'global' }); });
    expect(hook.result.current).toBe('default');

    mocks.get.mockResolvedValue({ pct: 70, source: 'global' });
    await act(async () => { first.resolve({ pct: 90, source: 'default' }); });
    await act(async () => { mocks.providersChanged?.(); });
    await waitFor(() => expect(hook.result.current).toBe('global'));
    hook.unmount();
  });

  it('discards the old account’s global value when the data owner switches', async () => {
    const oldOwnerRead = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(oldOwnerRead.promise);
    const hook = renderHook(() => useModelCompactionSource(inherited));
    await act(async () => {});

    const newOwnerRead = deferred<{ pct: number; source: 'global' | 'default' }>();
    mocks.get.mockReturnValueOnce(newOwnerRead.promise);
    await act(async () => { setDataOwnerGeneration('owner-b', 2); });
    expect(hook.result.current).toBeNull();

    // The pre-switch read lands late with the old account's inherited answer: dropped.
    await act(async () => { oldOwnerRead.resolve({ pct: 70, source: 'global' }); });
    expect(hook.result.current).toBeNull();
    await act(async () => { newOwnerRead.resolve({ pct: 90, source: 'default' }); });
    await waitFor(() => expect(hook.result.current).toBe('default'));
    hook.unmount();
  });

  it('never reads this machine’s global value for another device’s settings source', async () => {
    const hook = renderHook(() => useModelCompactionSource(inherited), {
      wrapper: ({ children }) => (
        <ModelSettingsSourceContext.Provider value={remoteSource}>{children}</ModelSettingsSourceContext.Provider>
      ),
    });
    await act(async () => {});
    expect(hook.result.current).toBeNull();
    expect(mocks.get).not.toHaveBeenCalled();
    hook.unmount();

    const overriding = renderHook(() => useModelCompactionSource(customized), {
      wrapper: ({ children }) => (
        <ModelSettingsSourceContext.Provider value={remoteSource}>{children}</ModelSettingsSourceContext.Provider>
      ),
    });
    await act(async () => {});
    expect(overriding.result.current).toBe('custom');
    overriding.unmount();
  });
});
