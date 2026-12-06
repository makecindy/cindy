// @vitest-environment jsdom
/**
 * 插件引擎目录：只读位置清单的被控电脑在回前台后的补读（#14511 审查 P2）。
 *
 * 测试价值
 * - 生产入口与可观察结果：真实 `useControlledRemotePluginEngines`（discoverAll=true）发出的
 *   `maker:model-catalog:read` `op: 'locations'` 请求；后台期间丢掉的分享变化是否会在回前台后
 *   重新读回，而不只是搭上后台前发出、随后失败的那条请求。
 * - 规则依据：回前台补读要覆盖「还没有任何引擎条目、只有位置请求在飞」的电脑，否则那台电脑的
 *   分享来源会一直缺席到用户重开选择器（#14511）。
 * - 现有覆盖缺口：相邻用例只覆盖了带引擎条目的 host（`controlledCache`/`controlledInFlight`），
 *   没有覆盖只有 `controlledLocationsInFlight` 的 host。
 * - 最小失败输入：discoverAll 打开时 locations 请求在飞 → 退到后台 → 回前台 → 那条请求以
 *   `DEVICE_LINK_TIMEOUT` 失败。
 * - tier：unit（注入 invoke + fake timers，React hook 渲染）。
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  setMobileAppForegroundForPluginEngines,
  useControlledRemotePluginEngines,
} from '@/session/pluginEngines';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST = 'resume-locations-host';

type LocationsInvoke = RemoteInvoke & { mock: { calls: unknown[][] } };

function isLocationsCall(args: unknown[]): boolean {
  const [deviceId, channel, payload] = args as [string, string, Array<{ op?: string }>];
  return deviceId === HOST && channel === 'maker:model-catalog:read' && payload?.[0]?.op === 'locations';
}

describe('resuming with only a locations read in flight', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    act(() => { setMobileAuthOwner('resume-locations-owner'); });
    act(() => { setMobileAppForegroundForPluginEngines(true); });
  });

  afterEach(() => {
    cleanup();
    act(() => { setMobileAppForegroundForPluginEngines(true); });
    act(() => { setMobileAuthOwner(null); });
    vi.useRealTimers();
  });

  it('re-reads the locations the background stay could have missed', async () => {
    let rejectLocations!: (error: Error) => void;
    const invoke = vi.fn((...args: unknown[]) => {
      if (!isLocationsCall(args)) return Promise.resolve([]);
      return new Promise((_resolve, reject) => { rejectLocations = reject; });
    }) as unknown as LocationsInvoke;

    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));

    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    expect(locationsCalls()).toBe(1);

    // 后台期间这条请求一直没回来；回前台时它仍然在飞，补读只能靠失效标记而不是新请求。
    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => { setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true }); });
    expect(locationsCalls()).toBe(1);

    // 断链期间失败：搭车的那次没有排补读，位置清单就会停在空列表。
    await act(async () => {
      rejectLocations(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(2);
    view.unmount();
  });
});
