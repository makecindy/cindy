// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const fakeChannels: InstanceType<typeof FakeChannel>[] = [];

class FakeChannel {
  listeners: Array<(event: MessageEvent) => void> = [];
  constructor(public name: string) { fakeChannels.push(this); }
  addEventListener(_type: string, listener: (event: MessageEvent) => void) { this.listeners.push(listener); }
  postMessage(data: unknown) {
    for (const channel of fakeChannels) {
      if (channel !== this && channel.name === this.name) {
        channel.listeners.forEach((listener) => listener({ data } as MessageEvent));
      }
    }
  }
}

function resetFakeChannels(): void {
  fakeChannels.length = 0;
}

it('announces and adopts a persisted preference when revision storage is full', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  const { useUsageChipCollapsed, __resetUsageChipCollapsedForTests } = await import('./useUsageChipCollapsed');
  __resetUsageChipCollapsedForTests();
  localStorage.setItem('usageChip.collapsed', 'true');
  const receiver = new FakeChannel('usage-chip-collapsed');
  const received = vi.fn();
  receiver.addEventListener('message', received);
  const view = renderHook(() => useUsageChipCollapsed());
  const originalSetItem = Storage.prototype.setItem;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === 'usageChip.collapsed.rev' || (key === 'usageChip.collapsed' && value === 'false')) {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    }
    return originalSetItem.call(this, key, value);
  });
  act(() => view.result.current.setCollapsed(false));
  expect(view.result.current.collapsed).toBe(false);
  expect(received).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ type: 'memory', value: false, revision: expect.anything() }),
  }));
  view.unmount();
  localStorage.setItem('usageChip.collapsed', 'true');
  act(() => receiver.postMessage({ type: 'memory', value: false, revision: { t: Date.now() + 10, w: 'peer1', c: 1 } }));
  const remounted = renderHook(() => useUsageChipCollapsed());
  expect(remounted.result.current.collapsed).toBe(false);
  localStorage.setItem('usageChip.collapsed', 'true');
  act(() => receiver.postMessage({ type: 'persisted', revision: { t: Date.now() + 20, w: 'peer1', c: 2 } }));
  expect(remounted.result.current.collapsed).toBe(true);
  act(() => remounted.result.current.setCollapsed(true));
  expect(writes).toHaveBeenCalledWith('usageChip.collapsed.rev', expect.any(String));
  expect(received).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ type: 'persisted', revision: expect.anything() }),
  }));
  writes.mockRestore();
  remounted.unmount();
  vi.unstubAllGlobals();
});

it('replays a failed-write choice to renderers that open later', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  // reset-modules: 模拟第一个独立渲染进程，让模块级通道注册到当前测试的消息总线。
  vi.resetModules();
  const mod1 = await import('./useUsageChipCollapsed');
  mod1.__resetUsageChipCollapsedForTests();
  localStorage.setItem('usageChip.collapsed', 'false');
  const view1 = renderHook(() => mod1.useUsageChipCollapsed());
  const originalSetItem = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === 'usageChip.collapsed.rev' || (key === 'usageChip.collapsed' && value === 'true')) {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    }
    return originalSetItem.call(this, key, value);
  });
  act(() => view1.result.current.setCollapsed(true));
  spy.mockRestore();
  expect(view1.result.current.collapsed).toBe(true);
  expect(mod1.__snapshotReplyForTests()).not.toBeNull();

  // reset-modules: 模拟晚开的独立渲染进程，验证新通道请求并接收现有窗口快照。
  vi.resetModules();
  const mod2 = await import('./useUsageChipCollapsed');
  const view2 = renderHook(() => mod2.useUsageChipCollapsed());
  expect(view2.result.current.collapsed).toBe(true);
  view2.unmount();
  view1.unmount();
  vi.unstubAllGlobals();
});

it('keeps local revisions monotonic when the OS clock moves backward', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  // reset-modules: 模拟全新渲染进程，令模块级通道连接此测试的消息总线。
  vi.resetModules();
  const { useUsageChipCollapsed, __resetUsageChipCollapsedForTests } = await import('./useUsageChipCollapsed');
  __resetUsageChipCollapsedForTests();
  localStorage.setItem('usageChip.collapsed', 'true');
  const view = renderHook(() => useUsageChipCollapsed());
  vi.useFakeTimers();
  try {
    vi.setSystemTime(5000);
    act(() => view.result.current.setCollapsed(false));
    const first = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    vi.setSystemTime(4000);
    act(() => view.result.current.setCollapsed(true));
    const second = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    expect(Number(second[0])).toBeGreaterThanOrEqual(Number(first[0]));
    expect(Number(second[2])).toBeGreaterThan(Number(first[2]));
  } finally {
    vi.useRealTimers();
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it('seeds a new renderer from the persisted revision so a rolled-back clock stays newer', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  const future = Date.now() + 60_000;
  localStorage.setItem('usageChip.collapsed', 'false');
  localStorage.setItem('usageChip.collapsed.rev', `${future}-peer1-7`);
  // reset-modules: 模拟时钟回拨后才打开的全新渲染进程，验证模块初始化读到 durable revision。
  vi.resetModules();
  const mod = await import('./useUsageChipCollapsed');
  const view = renderHook(() => mod.useUsageChipCollapsed());
  expect(view.result.current.collapsed).toBe(false);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(future - 1_000);
    act(() => view.result.current.setCollapsed(true));
    const parts = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    expect(Number(parts[0])).toBeGreaterThan(future);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it('refreshes the durable revision before a local choice under a rolled-back clock', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem('usageChip.collapsed', 'true');
  localStorage.setItem('usageChip.collapsed.rev', '8000-peer1-3');
  // reset-modules: 在场窗口 B 在 A 写入新 durable revision 前打开且未处理 A 的信号，只读到旧值。
  vi.resetModules();
  const mod = await import('./useUsageChipCollapsed');
  const view = renderHook(() => mod.useUsageChipCollapsed());
  localStorage.setItem('usageChip.collapsed.rev', '9000-peer1-4');
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1000);
    act(() => view.result.current.setCollapsed(false));
    expect(view.result.current.collapsed).toBe(false);
    expect(localStorage.getItem('usageChip.collapsed')).toBe('false');
    const parts = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    expect(Number(parts[0])).toBeGreaterThan(9000);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it('replays a non-durable revision to renderers that open later', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem('usageChip.collapsed', 'false');
  localStorage.setItem('usageChip.collapsed.rev', '5000-cafe0-1');
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 模拟值落盘但 revision 配额失败的在场窗口，通道须注册进本测试总线。
    vi.resetModules();
    const mod1 = await import('./useUsageChipCollapsed');
    mod1.__resetUsageChipCollapsedForTests();
    const view1 = renderHook(() => mod1.useUsageChipCollapsed());
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'usageChip.collapsed.rev') {
        throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    act(() => view1.result.current.setCollapsed(true));
    spy.mockRestore();
    expect(view1.result.current.collapsed).toBe(true);
    expect(mod1.__snapshotReplyForTests()).toEqual({
      type: 'persisted',
      revision: { t: 9000, w: expect.any(String), c: expect.any(Number) },
    });

    // reset-modules: 模拟晚开的独立渲染进程，验证握手补基线后回拨仍单调。
    vi.resetModules();
    const mod2 = await import('./useUsageChipCollapsed');
    const view2 = renderHook(() => mod2.useUsageChipCollapsed());
    expect(view2.result.current.collapsed).toBe(true);
    vi.setSystemTime(8500);
    act(() => view2.result.current.setCollapsed(false));
    const parts = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    expect(Number(parts[0])).toBeGreaterThan(9000);
    view2.unmount();
    view1.unmount();
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    vi.unstubAllGlobals();
  }
});

it('relays an adopted non-durable revision after the originator closes', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem('usageChip.collapsed', 'false');
  localStorage.setItem('usageChip.collapsed.rev', '5000-cafe0-1');
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 模拟在场存活窗口 A，通道须注册进本测试总线。
    vi.resetModules();
    const modA = await import('./useUsageChipCollapsed');
    modA.__resetUsageChipCollapsedForTests();
    const viewA = renderHook(() => modA.useUsageChipCollapsed());
    // reset-modules: 模拟发起者 B——值落盘、revision 配额失败。
    vi.resetModules();
    const modB = await import('./useUsageChipCollapsed');
    modB.__resetUsageChipCollapsedForTests();
    const viewB = renderHook(() => modB.useUsageChipCollapsed());
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'usageChip.collapsed.rev') {
        throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    act(() => viewB.result.current.setCollapsed(true));
    spy.mockRestore();
    expect(viewB.result.current.collapsed).toBe(true);
    expect(modA.__snapshotReplyForTests()).toEqual({
      type: 'persisted',
      revision: { t: 9000, w: expect.any(String), c: expect.any(Number) },
    });

    fakeChannels.splice(1, 1);
    // reset-modules: 模拟晚开窗口 C，验证经 A 转发的基线让回拨中的首写保持更新。
    vi.resetModules();
    const modC = await import('./useUsageChipCollapsed');
    const viewC = renderHook(() => modC.useUsageChipCollapsed());
    expect(viewC.result.current.collapsed).toBe(true);
    vi.setSystemTime(8500);
    act(() => viewC.result.current.setCollapsed(false));
    const parts = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    expect(Number(parts[0])).toBeGreaterThan(9000);
    viewC.unmount();
    viewB.unmount();
    viewA.unmount();
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    vi.unstubAllGlobals();
  }
});
