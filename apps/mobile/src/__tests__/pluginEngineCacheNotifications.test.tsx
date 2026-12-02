// @vitest-environment jsdom
/**
 * 插件引擎目录缓存的通知时机(#14511 审查)。
 *
 * 测试价值
 * - 生产入口与可观察结果：`setCachedPluginEngines` / `setCachedControlledPluginEngines`
 *   写入后,订阅目录版本(`usePluginEngineCacheVersion`)的界面必须收到通知。
 * - 规则依据：恢复草稿要等「该来源的目录已读回」才敢说原引擎不可用;失效后重读如果
 *   内容完全相同,读回本身仍是新闻,不发通知会让页面继续显示「正在读取模型」。
 * - 现有覆盖缺口：其余用例只断言缓存内容,不覆盖「同一内容重读是否通知」。
 * - 最小失败输入：连续两次以相同 engines/supported 写入同一来源。
 * - tier：unit(纯内存缓存 + 一个订阅版本的 React 组件,无原生依赖)。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  setCachedControlledPluginEngines,
  setCachedPluginEngines,
  usePluginEngineCacheVersion,
} from '../session/pluginEngines';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); });

function renderVersion() {
  const root = createRoot(document.createElement('div'));
  const result = { current: -1 };
  function Harness() { result.current = usePluginEngineCacheVersion(); return null; }
  act(() => root.render(<Harness />));
  cleanups.push(() => act(() => root.unmount()));
  return result;
}

describe('plugin engine catalogue notifications', () => {
  it('tells subscribers about an identical re-read of a local catalogue', () => {
    const version = renderVersion();
    act(() => { setCachedPluginEngines('notify-desk', [], true); });
    const afterFirstRead = version.current;
    // An invalidation asked for this read; the answer is "still empty", which is the
    // signal a recovered draft waits for.
    act(() => { setCachedPluginEngines('notify-desk', [], true); });
    expect(version.current).toBeGreaterThan(afterFirstRead);
  });

  it('tells subscribers about an identical re-read of a controlled catalogue', () => {
    const version = renderVersion();
    act(() => { setCachedControlledPluginEngines('notify-host', 'notify-studio', [], true); });
    const afterFirstRead = version.current;
    act(() => { setCachedControlledPluginEngines('notify-host', 'notify-studio', [], true); });
    expect(version.current).toBeGreaterThan(afterFirstRead);
  });
});
