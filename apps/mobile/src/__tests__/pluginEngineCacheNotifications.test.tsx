// @vitest-environment jsdom
/**
 * 插件引擎目录缓存的通知时机(#14511 审查)。
 *
 * 测试价值
 * - 生产入口与可观察结果：真实 `loadPluginEngines` / `loadControlledPluginEngines` 读取后，
 *   订阅目录版本(`usePluginEngineCacheVersion`)的界面是否收到通知。
 * - 规则依据：恢复草稿要等「该来源的目录已读回」才敢说原引擎不可用。推送失效后的重读
 *   如果内容完全相同，读回本身仍是新闻；而选择器打开/强刷这类常规相同回包不应通知，
 *   否则每次刷新都会让整个新建页重渲染。
 * - 现有覆盖缺口：其余用例只断言缓存内容，不覆盖「同一内容重读是否通知」。
 * - 最小失败输入：先失效、再以相同列表读回(应通知)；以及未失效时重读同样内容(不通知)。
 * - tier：unit(内存缓存 + 一个订阅版本的 React 组件，读路径注入 invoke/reader)。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  invalidateControlledPluginEnginesCache,
  invalidatePluginEnginesCache,
  loadControlledPluginEngines,
  loadPluginEngines,
  MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  usePluginEngineCacheVersion,
  type PluginEngineReader,
} from '../session/pluginEngines';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];

// Switching the auth owner clears the catalogue and publishes, so keep it inside act.
beforeEach(() => { vi.useFakeTimers(); act(() => { setMobileAuthOwner('notify-owner'); }); });
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  act(() => { setMobileAuthOwner(null); });
  vi.useRealTimers();
});

/** Drain the invalidation coalescer so its own publish cannot be mistaken for the one under test. */
async function flushInvalidationNotify() {
  await act(async () => { await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10); });
}

async function renderVersion() {
  const root = createRoot(document.createElement('div'));
  const result = { current: -1 };
  function Harness() { result.current = usePluginEngineCacheVersion(); return null; }
  await act(async () => { root.render(<Harness />); });
  cleanups.push(() => act(() => root.unmount()));
  return result;
}

function localReader(): PluginEngineReader & { listPluginEngines: ReturnType<typeof vi.fn> } {
  return {
    listPluginEngines: vi.fn(async () => []),
    refreshPluginEngines: vi.fn(async () => {}),
  };
}

describe('plugin engine catalogue notifications', () => {
  it('settles an invalidated local catalogue even when the list is unchanged', async () => {
    const device = 'notify-desk';
    await act(async () => { await loadPluginEngines(device, localReader(), { isActive: () => true }); });
    invalidatePluginEnginesCache(device);
    await flushInvalidationNotify();
    const version = await renderVersion();
    const settledAt = version.current;
    const reader = localReader();
    await act(async () => { await loadPluginEngines(device, reader, { isActive: () => true }); });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(version.current).toBeGreaterThan(settledAt);
  });

  it('stays silent for an ordinary identical local refresh', async () => {
    const device = 'notify-desk-quiet';
    await act(async () => { await loadPluginEngines(device, localReader(), { isActive: () => true }); });
    const version = await renderVersion();
    const quietAt = version.current;
    const reader = localReader();
    await act(async () => { await loadPluginEngines(device, reader, { isActive: () => true }); });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(version.current).toBe(quietAt);
  });

  it('settles an invalidated controlled catalogue even when the list is unchanged', async () => {
    await act(async () => {
      await loadControlledPluginEngines('notify-host', 'notify-studio', vi.fn(async () => []) as unknown as RemoteInvoke, { force: true });
    });
    invalidateControlledPluginEnginesCache('notify-host', 'notify-studio');
    await flushInvalidationNotify();
    const version = await renderVersion();
    const settledAt = version.current;
    const invoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await act(async () => {
      await loadControlledPluginEngines('notify-host', 'notify-studio', invoke, { force: true });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(version.current).toBeGreaterThan(settledAt);
  });

  it('stays silent for an ordinary identical controlled refresh', async () => {
    await act(async () => {
      await loadControlledPluginEngines('notify-host-quiet', 'notify-studio', vi.fn(async () => []) as unknown as RemoteInvoke, { force: true });
    });
    const version = await renderVersion();
    const quietAt = version.current;
    const invoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await act(async () => {
      await loadControlledPluginEngines('notify-host-quiet', 'notify-studio', invoke, { force: true });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(version.current).toBe(quietAt);
  });
});
