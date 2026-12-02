// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：useRemoteProviderAccountPools(关系图读「自己另一台电脑上的账号」的那个 hook)——经 device-link 发了
 *   几次读取、什么时候发、读回来的账号池交给界面的是什么。
 * - 规则依据：2026-11-30 用户要求共享的电脑下也看得到对应的账号(model-groups.md §3.5「在设置里」)；读取次数按
 *   engineering-conventions.md §8 与 server-channel-review.md：打开读一次，那台电脑账号变了或重新上线再读，不轮询，
 *   连着来的变化合成一次，卸载后停止。
 * - 现有覆盖缺口：关系图此前只读本机账号池(useProviderAccountPools)，远程读取是新增的，没有任何测试约束它的次数。
 * - 最小失败输入：一台电脑上的一个供应商；连着推来三次「账号变了」；那台电脑离线后再上线；卸载后再推一次。
 *   失效后果：每次推送都发一次远程调用(任务起落时刷屏)、离线后再也读不到、或界面关掉后还在读。
 * - tier：unit(jsdom + 假 device-link + 假定时器)。实测耗时：单独运行约 1 秒。
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/hooks/useLiveQuotaForeground', () => ({ useLiveQuotaForeground: (live: boolean) => live }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => true }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({ getDataOwnerGeneration: () => ({}), isDataOwnerGenerationCurrent: () => true }));

import { remoteAccountPoolKey, resetSharedQuotaReadsForTest, useRemoteProviderAccountPools } from '../providerAccountPools';

const TARGET = { deviceId: 'mini', providerId: 'anthropic' };
const pool = (identity: string) => ({ providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [{ id: 'default', identity }] });

beforeEach(() => { vi.useFakeTimers(); resetSharedQuotaReadsForTest(); });
afterEach(() => { vi.useRealTimers(); });

it('reads another computer once, folds a burst of changes into one later read, reads again when it comes back online, and stops when unmounted', async () => {
  let push: (event: { deviceId: string; channel: string; payload: unknown }, stamp: unknown) => void = () => {};
  let presence: (snapshot: { deviceId: string; online: boolean }) => void = () => {};
  const offPush = vi.fn();
  const invoke = vi.fn(async () => pool('first@example.com') as unknown);
  Object.assign(window, { electronAPI: { deviceLink: {
    invoke,
    onRemotePush: (listener: typeof push) => { push = listener; return offPush; },
    onPresenceChanged: (listener: typeof presence) => { presence = listener; return () => {}; },
  } } });
  const changed = () => push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);

  const view = renderHook(() => useRemoteProviderAccountPools([TARGET, { ...TARGET }]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  // 同一个目标给了两遍也只读一次；低优先级，不和发消息、停止抢名额。
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('mini', 'maker:subscription-accounts', [{ action: 'read', providerId: 'anthropic' }], { background: true });
  expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('first@example.com');

  // 连着三次「账号变了」、别的电脑和别的供应商的变化：隔够时间后只补读一次。
  invoke.mockResolvedValue(pool('second@example.com'));
  await act(async () => {
    changed(); changed(); changed();
    push({ deviceId: 'other', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);
    push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'openai' } }, null);
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('second@example.com');

  // 在线期间的状态快照不触发；读不到(离线)后账号从结果里去掉，回到在线才补读，失败本身不重试。
  await act(async () => { presence({ deviceId: 'mini', online: true }); await vi.advanceTimersByTimeAsync(20_000); });
  expect(invoke).toHaveBeenCalledTimes(2);
  invoke.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { changed(); await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(view.result.current.size).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(invoke).toHaveBeenCalledTimes(3);
  await act(async () => { presence({ deviceId: 'mini', online: true }); await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(view.result.current.size).toBe(1);

  // #14738: an older successful reply cannot restore an offline device's balance.
  let finish!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); changed(); await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { presence({ deviceId: 'mini', online: false }); });
  expect(view.result.current.size).toBe(0);
  await act(async () => { finish(pool('stale@example.com')); });
  expect(view.result.current.size).toBe(0);

  view.unmount();
  expect(offPush).toHaveBeenCalledTimes(1);
  await act(async () => { changed(); await vi.advanceTimersByTimeAsync(60_000); });
  expect(invoke).toHaveBeenCalledTimes(5);
});

// 2026-11-30：模型选择器左栏和任务右下角的用量指示器也读这一份(混合余额)。几处界面同时开着时，对那台电脑的调用次数
// 必须和只开一处一样——共用一次调用和同一个最短间隔；那边变了以后，后来打开的界面不能拿到变化之前的那一份。
it('lets several surfaces looking at the same computer share one call, and never hands a stale read to a later surface after a change', async () => {
  type Push = (event: { deviceId: string; channel: string; payload: unknown }, stamp: unknown) => void;
  // 每一处界面各自订阅推送，那台电脑推一次，几处都收到。
  const listeners = new Set<Push>();
  const push: Push = (event, stamp) => { for (const listener of listeners) listener(event, stamp); };
  const invoke = vi.fn(async () => pool('first@example.com') as unknown);
  Object.assign(window, { electronAPI: { deviceLink: {
    invoke,
    onRemotePush: (listener: Push) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onPresenceChanged: () => () => {},
  } } });

  const map = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  const picker = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(picker.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('first@example.com');

  // 间隔之内再打开一处(任务右下角)：用手头那一份，不再调用。
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  const chip = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(chip.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('first@example.com');

  // 那台电脑的账号变了：三处一共只补读一次；这之后才打开的一处等那一次新的读数，不拿变化之前的。
  invoke.mockResolvedValue(pool('second@example.com'));
  await act(async () => {
    push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);
    await vi.advanceTimersByTimeAsync(0);
  });
  const late = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(late.result.current.size).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(invoke).toHaveBeenCalledTimes(2);
  for (const view of [map, picker, chip, late]) {
    expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('second@example.com');
  }
  // After the minimum gap, one push must still start only one new flight even
  // though every mounted surface receives its own listener callback.
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  invoke.mockResolvedValue(pool('third@example.com'));
  await act(async () => {
    push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(invoke).toHaveBeenCalledTimes(3);
  for (const view of [map, picker, chip, late]) {
    expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('third@example.com');
  }
  for (const view of [map, picker, chip, late]) view.unmount();
});
