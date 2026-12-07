// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

// #14774 / unit: 跨窗口偏好同步协议（同值写、失败写入回退、revision 门禁、
// 快照握手）。FakeChannel 让 hook 的模块级 BroadcastChannel 在 jsdom 里真实
// 运行；所有实例共享一个注册表以模拟同进程内多渲染互通。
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

// #14774 / unit: a same-value preference write succeeds even when quota prevents
// allocating a revision. Verify both the outgoing announcement and a receiver
// adopting shared storage after its own failed write, including while unmounted.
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
  // 失败写入的 memory 广播携带可比较 revision（#14774 Codex follow-up）。
  expect(received).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ type: 'memory', value: false, revision: expect.anything() }),
  }));
  view.unmount();
  // Another renderer reports its in-memory choice while this chip is absent;
  // the signal now carries a revision newer than this window's failed write.
  localStorage.setItem('usageChip.collapsed', 'true');
  act(() => receiver.postMessage({ type: 'memory', value: false, revision: { t: Date.now() + 10, w: 'peer1', c: 1 } }));
  const remounted = renderHook(() => useUsageChipCollapsed());
  expect(remounted.result.current.collapsed).toBe(false);
  // A later persisted value supersedes the fallback and restores storage writes.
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

// #14774 Codex follow-up（"Replay failed-write state to newly opened renderers"）
// / unit：失败写入回退只存在本窗口内存，BroadcastChannel 不回放历史消息——
// 晚开的渲染进程只能读到共享存储（仍写着展开），与旧窗口分叉直到下次切换。
// 通道打开即广播 snapshot-request，持有回退的进程回发带 revision 的 memory，
// 晚开进程经同一门禁采纳。最小失败输入 = 不握手时初始化器读到存储的展开态。
it('replays a failed-write choice to renderers that open later', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  // 先重置模块再导入：模块级通道必须在本测试的注册表里创建，否则收不到
  // 晚开进程的 snapshot-request。
  // reset-modules: 模拟第一个独立渲染进程，让模块级通道注册到当前测试的消息总线。
  vi.resetModules();
  const mod1 = await import('./useUsageChipCollapsed');
  mod1.__resetUsageChipCollapsedForTests();
  localStorage.setItem('usageChip.collapsed', 'false'); // 共享存储仍是展开
  const view1 = renderHook(() => mod1.useUsageChipCollapsed());
  const originalSetItem = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === 'usageChip.collapsed.rev' || (key === 'usageChip.collapsed' && value === 'true')) {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    }
    return originalSetItem.call(this, key, value);
  });
  act(() => view1.result.current.setCollapsed(true)); // 写入失败：本进程持有收起回退
  spy.mockRestore();
  expect(view1.result.current.collapsed).toBe(true);
  expect(mod1.__snapshotReplyForTests()).not.toBeNull();

  // 全新模块实例 = 晚开的渲染进程：其通道打开即请求快照，mod1 回发带 revision
  // 的 memory，mod2 经同一门禁采纳 —— 尽管 storage 仍写着展开。
  // reset-modules: 模拟晚开的独立渲染进程，验证新通道请求并接收现有窗口快照。
  vi.resetModules();
  const mod2 = await import('./useUsageChipCollapsed');
  const view2 = renderHook(() => mod2.useUsageChipCollapsed());
  expect(view2.result.current.collapsed).toBe(true);
  view2.unmount();
  view1.unmount();
  vi.unstubAllGlobals();
});

// #14774 Codex follow-up（"Keep local revisions monotonic across clock
// corrections"）/ unit：OS 时钟回拨后，本地 revision 若取到更小的时间戳，
// 已记录旧 revision 的其他窗口会同时拒绝 channel 消息与 REV 事件并忽略值
// 事件，分叉无法愈合。最小失败输入 = 回拨后再次选择（旧行为写出更小 t 转红）。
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
    vi.setSystemTime(4000); // OS 时钟回拨
    act(() => view.result.current.setCollapsed(true));
    const second = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    // 回拨后的本地 revision 不得小于先前已发出的（其他窗口以此拒绝旧信号）；
    // 同窗口回拨复用时间戳、靠递增计数保持单调。
    expect(Number(second[0])).toBeGreaterThanOrEqual(Number(first[0]));
    expect(Number(second[2])).toBeGreaterThan(Number(first[2]));
  } finally {
    vi.useRealTimers();
    view.unmount();
    vi.unstubAllGlobals();
  }
});

// #14774 Codex follow-up（"Seed new renderers from the persisted revision"）
// / unit：全新渲染进程的模块初始化必须从共享存储的 durable revision 建立基线。
// 最小失败输入 = 时钟已回拨到 durable revision 之前才打开的窗口做出首次选择：
// 不播种时本地 revision 取当前（更早的）时间，其他窗口按门禁拒绝该信号、
// 共享存储里的序也被回退。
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
    vi.setSystemTime(future - 1_000); // OS 时钟已回拨到 durable revision 之前
    act(() => view.result.current.setCollapsed(true));
    const parts = (localStorage.getItem('usageChip.collapsed.rev') ?? '').split('-');
    // 首次本地 revision 必须严格晚于已发出的 durable revision。
    expect(Number(parts[0])).toBeGreaterThan(future);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    view.unmount();
    vi.unstubAllGlobals();
  }
});

// #14774 Codex follow-up（"Replay non-durable revisions to new renderers"）
// / unit：值写入成功、revision 写入配额失败时，快照握手必须把缺失的 revision
// 基线补给晚开窗口——它从共享存储播种到的是旧 durable revision。最小失败输入
// = 回拨到在场窗口 revision 之前，晚开窗口做首次选择：不补基线时写出更旧的
// revision，其他窗口按门禁拒绝而它已覆盖共享存储。
it('replays a non-durable revision to renderers that open later', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem('usageChip.collapsed', 'false');
  localStorage.setItem('usageChip.collapsed.rev', '5000-cafe0-1'); // 旧 durable revision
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
    act(() => view1.result.current.setCollapsed(true)); // 值落盘、revision 失败
    spy.mockRestore();
    expect(view1.result.current.collapsed).toBe(true);
    // 在场窗口的握手回发携带其最新选择（值与共享存储一致，语义为真）。
    expect(mod1.__snapshotReplyForTests()).toEqual({
      type: 'persisted',
      revision: { t: 9000, w: expect.any(String), c: expect.any(Number) },
    });

    // 晚开窗口：握手补上 9000 基线，回拨中的首次选择仍严格更新。
    // reset-modules: 模拟晚开的独立渲染进程，验证握手补基线后回拨仍单调。
    vi.resetModules();
    const mod2 = await import('./useUsageChipCollapsed');
    const view2 = renderHook(() => mod2.useUsageChipCollapsed());
    expect(view2.result.current.collapsed).toBe(true);
    vi.setSystemTime(8500); // OS 时钟回拨到在场窗口 revision 之前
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

// #14774 Codex follow-up（"Relay adopted non-durable revisions"）/ unit：A 采纳
// B 经通道广播的非持久 revision 后，B 关闭、A 仍在——A 必须能在快照握手中把
// 这个 revision 转发给晚开的 C（按共享 REV 键推导落盘状态），否则回拨后 C 的
// 首写落到比 A 已知序更旧的位置，被 A 拒绝的同时已覆盖共享存储。
it('relays an adopted non-durable revision after the originator closes', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem('usageChip.collapsed', 'false');
  localStorage.setItem('usageChip.collapsed.rev', '5000-cafe0-1'); // 旧 durable revision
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
    act(() => viewB.result.current.setCollapsed(true)); // 广播 persisted 9000
    spy.mockRestore();
    expect(viewB.result.current.collapsed).toBe(true);
    // A 采纳后按共享 REV 键推导：键仍持旧值 ⇒ latestChoice 非持久，必须可转发。
    expect(modA.__snapshotReplyForTests()).toEqual({
      type: 'persisted',
      revision: { t: 9000, w: expect.any(String), c: expect.any(Number) },
    });

    // B 关闭：其通道退出总线，只有 A 能应答 C 的快照请求。
    fakeChannels.splice(1, 1);
    // reset-modules: 模拟晚开窗口 C，验证经 A 转发的基线让回拨中的首写保持更新。
    vi.resetModules();
    const modC = await import('./useUsageChipCollapsed');
    const viewC = renderHook(() => modC.useUsageChipCollapsed());
    expect(viewC.result.current.collapsed).toBe(true);
    vi.setSystemTime(8500); // OS 时钟回拨到 B 的 revision 之前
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
