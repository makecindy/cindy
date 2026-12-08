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
 *   没有覆盖位置清单；这里让同一台电脑既有引擎条目、又有在飞的位置请求。
 * - 最小失败输入：discoverAll 打开时 locations 请求在飞 → 退到后台 → 回前台 → 那条请求以
 *   `DEVICE_LINK_TIMEOUT` 失败。
 * - tier：unit（注入 invoke + fake timers，React hook 渲染）。
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  loadControlledPluginEngineLocations,
  loadControlledPluginEngines,
  resetControlledPluginEnginesBackoff,
  useControlledPluginEngineInvalidationVersion,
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
    // 这台电脑同时有引擎目录条目：按来源失效不会动位置代次，位置清单仍要整条重读。
    await act(async () => {
      await loadControlledPluginEngines(HOST, 'studio', vi.fn(async () => []) as unknown as RemoteInvoke, {
        force: true,
        isActive: () => true,
      });
    });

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

  // 同一台电脑已经读过位置清单（来源 'studio' 在册）且有自己的引擎目录：按来源失效不会动
  // 位置代次，回前台仍然要整条重读，否则后台期间新加的分享不会出现。
  it('re-reads a known locations list after a real background stay', async () => {
    const invoke = vi.fn((...args: unknown[]) => {
      const [, , payload] = args as [string, string, Array<{ op?: string }>];
      if (payload?.[0]?.op === 'locations') {
        return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
      }
      return Promise.resolve([]);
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
    const engineCalls = () => invoke.mock.calls.length - locationsCalls();
    expect(locationsCalls()).toBe(1);
    expect(engineCalls()).toBe(1);

    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => {
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(2);
    view.unmount();
  });

  // 回前台前那次位置读取以可重试错误失败时，后台前记下的重试冷却（最长 60s）不能把这次
  // 补读一并吞掉：代次已经前进，冷却期内读缓存返回后没人再触发，后台期间新加的分享会一直
  // 缺席到用户重开选择器（#14511 审查 P2）。
  it('re-reads after a transient failure recorded right before the background stay', async () => {
    let locationsStarted = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [, , payload] = args as [string, string, Array<{ op?: string }>];
      if (payload?.[0]?.op === 'locations') {
        locationsStarted += 1;
        if (locationsStarted === 1) {
          return Promise.reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
        }
        return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;

    const view = renderHook(() => useControlledRemotePluginEngines({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      invoke,
      connectionEpoch: 0,
    }));

    // 首次读取失败并记下冷却：不推进 `retryAfter` 就不会再发请求。
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    expect(locationsCalls()).toBe(1);

    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => {
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(2);
    view.unmount();
  });

  // 回前台后才发起的那次位置读取，在途期间连接代次又前进：hook 只是搭车上一条请求，它失败
  // 时也必须有补读，否则后台期间新加的分享仍旧读不回来。
  it('retries a post-resume locations read that the epoch change joined and lost', async () => {
    let rejectSecond!: (error: Error) => void;
    let locationsStarted = 0;
    const invoke = vi.fn((...args: unknown[]) => {
      const [, , payload] = args as [string, string, Array<{ op?: string }>];
      if (payload?.[0]?.op === 'locations') {
        locationsStarted += 1;
        if (locationsStarted === 1) {
          return Promise.resolve({ locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] });
        }
        return new Promise((_resolve, reject) => { rejectSecond = reject; });
      }
      return Promise.resolve([]);
    }) as unknown as LocationsInvoke;

    const props = (connectionEpoch: number) => ({
      controlledDeviceId: HOST,
      enabled: true,
      pushRefreshActive: true,
      discoverAll: true,
      refreshOnDiscoveryOpen: true,
      invoke,
      connectionEpoch,
    });
    const view = renderHook((p: ReturnType<typeof props>) => useControlledRemotePluginEngines(p), {
      initialProps: props(0),
    });

    await act(async () => { await Promise.resolve(); });
    const locationsCalls = () => invoke.mock.calls.filter((args) => isLocationsCall(args)).length;
    expect(locationsCalls()).toBe(1);

    // 回前台把位置代次推进一格，前台渲染随即发起一次新的位置读取（这次留在飞）。
    await act(async () => { setMobileAppForegroundForPluginEngines(false); });
    await act(async () => {
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });
    expect(locationsCalls()).toBe(2);

    // 连接代次前进：hook 重跑，但只能搭上那条在途请求。
    await act(async () => { view.rerender(props(1)); });
    expect(locationsCalls()).toBe(2);

    await act(async () => {
      rejectSecond(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });

    expect(locationsCalls()).toBe(3);
    view.unmount();
  });
});
describe('relay reconnect while a backoff retry is pending', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    act(() => { setMobileAuthOwner('resume-locations-owner'); });
    act(() => { setMobileAppForegroundForPluginEngines(true); });
  });

  afterEach(() => { cleanup(); vi.useRealTimers(); });

  // 全局重连会清掉排好的唯一一次补读和退避；挂在 scoped/legacy 链路上的来源，其设备代次不随主
  // 连接前进，读者不被叫醒就再也不会读，界面一直停在「读取中」（#14511 审查 P2）。
  it('wakes the affected readers when a reconnect reset clears their retry', async () => {
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;

    const version = renderHook(() => useControlledPluginEngineInvalidationVersion(HOST));
    expect(version.result.current).toBe(0);

    await act(async () => {
      await loadControlledPluginEngineLocations(HOST, failing, true);
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10);
    });
    expect(version.result.current).toBe(0);

    await act(async () => { resetControlledPluginEnginesBackoff(); });

    expect(version.result.current).toBe(1);
    version.unmount();
  });
});
