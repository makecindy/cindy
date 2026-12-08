// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let storageListeners: EventListenerOrEventListenerObject[] = [];
let addListenerSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  storageListeners = [];
  const original = window.addEventListener.bind(window);
  addListenerSpy = vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'storage') storageListeners.push(listener);
    original(type, listener, options);
  }) as typeof window.addEventListener);
});
afterEach(() => {
  addListenerSpy.mockRestore();
  for (const listener of storageListeners) window.removeEventListener('storage', listener);
});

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

type PersistedRecord = { value?: unknown; revision?: { t?: number; w?: string; c?: number } } | null;

function readPersistedRecord(): PersistedRecord {
  const raw = localStorage.getItem('usageChip.collapsed');
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as PersistedRecord;
  } catch {
    return raw as unknown as PersistedRecord;
  }
}

function recordRevision(raw: PersistedRecord): { t?: number; c?: number } | null {
  if (raw !== null && typeof raw === 'object' && raw.revision !== undefined) return raw.revision;
  return null;
}

it('announces and adopts a persisted preference when record storage is full', async () => {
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
  let failWrites = true;
  const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (failWrites && key === 'usageChip.collapsed') {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    }
    return originalSetItem.call(this, key, value);
  });
  act(() => view.result.current.setCollapsed(false));
  expect(view.result.current.collapsed).toBe(false);
  expect(received).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ type: 'memory', value: false, revision: expect.anything() }),
  }));
  failWrites = false;
  view.unmount();
  localStorage.setItem('usageChip.collapsed', 'true');
  act(() => receiver.postMessage({ type: 'memory', value: false, revision: { t: Date.now() + 10, w: 'peer1', c: 1 } }));
  const remounted = renderHook(() => useUsageChipCollapsed());
  expect(remounted.result.current.collapsed).toBe(false);
  localStorage.setItem('usageChip.collapsed', 'true');
  act(() => receiver.postMessage({ type: 'persisted', revision: { t: Date.now() + 20, w: 'peer1', c: 2 } }));
  expect(remounted.result.current.collapsed).toBe(true);
  act(() => remounted.result.current.setCollapsed(true));
  expect(writes).toHaveBeenCalledWith('usageChip.collapsed', expect.stringContaining('"revision"'));
  expect(received).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ type: 'persisted', value: true, revision: expect.anything() }),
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
    if (key === 'usageChip.collapsed') {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    }
    return originalSetItem.call(this, key, value);
  });
  act(() => view1.result.current.setCollapsed(true));
  spy.mockRestore();
  expect(view1.result.current.collapsed).toBe(true);
  expect(mod1.__snapshotReplyForTests()).toEqual({
    type: 'memory',
    value: true,
    revision: { t: expect.any(Number), w: expect.any(String), c: expect.any(Number) },
  });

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
    const first = recordRevision(readPersistedRecord());
    vi.setSystemTime(4000);
    act(() => view.result.current.setCollapsed(true));
    const second = recordRevision(readPersistedRecord());
    expect(second?.t).toBeGreaterThanOrEqual(first?.t ?? Number.NaN);
    expect(second?.c).toBeGreaterThan(first?.c ?? Number.NaN);
  } finally {
    vi.useRealTimers();
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it('seeds a new renderer from the persisted record so a rolled-back clock stays newer', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  const future = Date.now() + 60_000;
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: false, revision: { t: future, w: 'peer1', c: 7 } }),
  );
  // reset-modules: 模拟时钟回拨后才打开的全新渲染进程，验证模块初始化读到持久化 revision。
  vi.resetModules();
  const mod = await import('./useUsageChipCollapsed');
  const view = renderHook(() => mod.useUsageChipCollapsed());
  expect(view.result.current.collapsed).toBe(false);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(future - 1_000);
    act(() => view.result.current.setCollapsed(true));
    expect(recordRevision(readPersistedRecord())?.t).toBeGreaterThan(future);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it('refreshes the durable record before a local choice under a rolled-back clock', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: true, revision: { t: 8000, w: 'peer1', c: 3 } }),
  );
  // reset-modules: 在场窗口 B 在另一窗口写入新持久化记录前打开且未处理其信号，只读到旧值。
  vi.resetModules();
  const mod = await import('./useUsageChipCollapsed');
  const view = renderHook(() => mod.useUsageChipCollapsed());
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: true, revision: { t: 9000, w: 'peer1', c: 4 } }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1000);
    act(() => view.result.current.setCollapsed(false));
    expect(view.result.current.collapsed).toBe(false);
    const record = readPersistedRecord();
    expect(recordRevision(record)?.t).toBeGreaterThan(9000);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it('replays a quota-failed choice to renderers that open later', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: false, revision: { t: 5000, w: 'cafe0', c: 1 } }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 模拟记录配额失败、选择只能留在内存的在场窗口，通道须注册进本测试总线。
    vi.resetModules();
    const mod1 = await import('./useUsageChipCollapsed');
    mod1.__resetUsageChipCollapsedForTests();
    const view1 = renderHook(() => mod1.useUsageChipCollapsed());
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'usageChip.collapsed') {
        throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    act(() => view1.result.current.setCollapsed(true));
    spy.mockRestore();
    expect(view1.result.current.collapsed).toBe(true);
    expect(mod1.__snapshotReplyForTests()).toEqual({
      type: 'memory',
      value: true,
      revision: { t: 9000, w: expect.any(String), c: expect.any(Number) },
    });

    // reset-modules: 模拟晚开的独立渲染进程，验证握手补基线后回拨仍单调。
    vi.resetModules();
    const mod2 = await import('./useUsageChipCollapsed');
    const view2 = renderHook(() => mod2.useUsageChipCollapsed());
    expect(view2.result.current.collapsed).toBe(true);
    vi.setSystemTime(8500);
    act(() => view2.result.current.setCollapsed(false));
    expect(recordRevision(readPersistedRecord())?.t).toBeGreaterThan(9000);
    view2.unmount();
    view1.unmount();
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    vi.unstubAllGlobals();
  }
});

it('relays an adopted quota-failed choice after the originator closes', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: false, revision: { t: 5000, w: 'cafe0', c: 1 } }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 模拟在场存活窗口 A，通道须注册进本测试总线。
    vi.resetModules();
    const modA = await import('./useUsageChipCollapsed');
    modA.__resetUsageChipCollapsedForTests();
    const viewA = renderHook(() => modA.useUsageChipCollapsed());
    // reset-modules: 模拟发起者 B——记录配额失败，选择只能留在内存。
    vi.resetModules();
    const modB = await import('./useUsageChipCollapsed');
    modB.__resetUsageChipCollapsedForTests();
    const viewB = renderHook(() => modB.useUsageChipCollapsed());
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'usageChip.collapsed') {
        throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });
    act(() => viewB.result.current.setCollapsed(true));
    spy.mockRestore();
    expect(viewB.result.current.collapsed).toBe(true);
    expect(modA.__snapshotReplyForTests()).toEqual({
      type: 'memory',
      value: true,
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
    expect(recordRevision(readPersistedRecord())?.t).toBeGreaterThan(9000);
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

it('keeps the persisted record paired when another window writes mid-flight', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: false, revision: { t: 8000, w: 'cafe0', c: 1 } }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 窗口 A——其记录写完成后、广播发出前，另一窗口的完整原子写插入。
    vi.resetModules();
    const modA = await import('./useUsageChipCollapsed');
    modA.__resetUsageChipCollapsedForTests();
    const viewA = renderHook(() => modA.useUsageChipCollapsed());
    const originalSetItem = Storage.prototype.setItem;
    let interleaved = false;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      const result = originalSetItem.call(this, key, value);
      if (!interleaved && key === 'usageChip.collapsed') {
        interleaved = true;
        originalSetItem.call(
          this,
          'usageChip.collapsed',
          JSON.stringify({ value: false, revision: { t: 9001, w: 'aaa', c: 1 } }),
        );
      }
      return result;
    });
    act(() => viewA.result.current.setCollapsed(true));
    spy.mockRestore();
    expect(interleaved).toBe(true);
    await act(async () => {
      modA.__receiveExternalPreferenceSignalForTests({
        type: 'persisted',
        value: false,
        revision: { t: 9001, w: 'aaa', c: 1 },
      });
    });
    const record = readPersistedRecord();
    expect(recordRevision(record)?.t).toBeGreaterThanOrEqual(9001);
    expect(record && typeof record === 'object' ? record.value : undefined).toBe(false);
    const legacyRev = localStorage.getItem('usageChip.collapsed.rev');
    if (legacyRev !== null) {
      const parts = legacyRev.split('-');
      expect(recordRevision(record)?.t).toBe(Number(parts[0]));
      expect(recordRevision(record)?.c).toBe(Number(parts[2]));
    }
    expect(viewA.result.current.collapsed).toBe(modA.getUsageChipCollapsed());
    expect(viewA.result.current.collapsed).toBe(false);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    vi.unstubAllGlobals();
  }
});

it('keeps the adopted value when the record on disk is older', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: false, revision: { t: 9000, w: 'aaa', c: 1 } }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 窗口已接受低 revision 基线，高 revision 事件到达时磁盘已被低 revision 晚到写入占据。
    vi.resetModules();
    const mod = await import('./useUsageChipCollapsed');
    mod.__resetUsageChipCollapsedForTests();
    const view = renderHook(() => mod.useUsageChipCollapsed());
    expect(view.result.current.collapsed).toBe(false);
    const adoptedRecord = JSON.stringify({ value: true, revision: { t: 9001, w: 'bbb', c: 1 } });
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: adoptedRecord }));
    });
    expect(view.result.current.collapsed).toBe(true);
    expect(mod.getUsageChipCollapsed()).toBe(true);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    vi.unstubAllGlobals();
  }
});

it('restores the adopted winner after a stale write and renderer restart', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  const stale = JSON.stringify({ value: false, revision: { t: 9000, w: 'aaa', c: 1 } });
  const winner = JSON.stringify({ value: true, revision: { t: 9001, w: 'bbb', c: 1 } });
  localStorage.setItem('usageChip.collapsed', stale);
  // reset-modules: 模拟已有窗口和随后重启的独立渲染进程。
  vi.resetModules();
  const mod = await import('./useUsageChipCollapsed');
  const view = renderHook(() => mod.useUsageChipCollapsed());
  localStorage.setItem('usageChip.collapsed', winner);
  act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: winner })));
  localStorage.setItem('usageChip.collapsed', stale);
  act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: stale })));
  expect(view.result.current.collapsed).toBe(true);
  view.unmount();
  resetFakeChannels();
  // reset-modules: 重启后没有其他窗口或待处理消息，必须从磁盘恢复选择。
  vi.resetModules();
  const restarted = await import('./useUsageChipCollapsed');
  const remounted = renderHook(() => restarted.useUsageChipCollapsed());
  expect(remounted.result.current.collapsed).toBe(true);
  expect(localStorage.getItem('usageChip.collapsed')).toBe(winner);
  remounted.unmount();
  vi.unstubAllGlobals();
});

it('does not repair an equal, newer, or unversioned disk record', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  const revision = { t: 9001, w: 'bbb', c: 1 };
  const winner = JSON.stringify({ value: true, revision });
  localStorage.setItem('usageChip.collapsed', winner);
  // reset-modules: 模拟持有获胜记录的独立渲染进程。
  vi.resetModules();
  const mod = await import('./useUsageChipCollapsed');
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  for (const record of [winner, JSON.stringify({ value: false, revision: { t: 9002, w: 'ccc', c: 1 } }), 'false']) {
    localStorage.setItem('usageChip.collapsed', record);
    writes.mockClear();
    mod.__receiveExternalPreferenceSignalForTests({ type: 'persisted', value: true, revision });
    expect(writes).not.toHaveBeenCalled();
    expect(localStorage.getItem('usageChip.collapsed')).toBe(record);
  }
  writes.mockRestore();
  vi.unstubAllGlobals();
});

it('rechecks durability when the adopted revision is overwritten on disk', async () => {
  resetFakeChannels();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  localStorage.setItem(
    'usageChip.collapsed',
    JSON.stringify({ value: false, revision: { t: 8000, w: 'cafe0', c: 1 } }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(9000);
    // reset-modules: 获胜高 revision 的记录事件到达时磁盘仍为获胜记录。
    vi.resetModules();
    const mod = await import('./useUsageChipCollapsed');
    mod.__resetUsageChipCollapsedForTests();
    const view = renderHook(() => mod.useUsageChipCollapsed());
    expect(view.result.current.collapsed).toBe(false);
    const winRecord = JSON.stringify({ value: true, revision: { t: 9001, w: 'bbb', c: 1 } });
    localStorage.setItem('usageChip.collapsed', winRecord);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: winRecord }));
    });
    expect(view.result.current.collapsed).toBe(true);
    expect(mod.__snapshotReplyForTests()).toBeNull();
    const staleRecord = JSON.stringify({ value: false, revision: { t: 9000, w: 'aaa', c: 1 } });
    localStorage.setItem('usageChip.collapsed', staleRecord);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: staleRecord }));
    });
    expect(view.result.current.collapsed).toBe(true);
    expect(localStorage.getItem('usageChip.collapsed')).toBe(winRecord);
    expect(mod.__snapshotReplyForTests()).toBeNull();
    // reset-modules: 相同 revision 的 channel 消息重发触发复核；磁盘恢复后 durable。
    localStorage.setItem('usageChip.collapsed', winRecord);
    act(() => {
      mod.__receiveExternalPreferenceSignalForTests({
        type: 'persisted',
        value: true,
        revision: { t: 9001, w: 'bbb', c: 1 },
      });
    });
    expect(mod.__snapshotReplyForTests()).toBeNull();
  } finally {
    vi.useRealTimers();
    localStorage.removeItem('usageChip.collapsed');
    localStorage.removeItem('usageChip.collapsed.rev');
    vi.unstubAllGlobals();
  }
});
