// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

// #14774 / unit: a same-value preference write succeeds even when quota prevents
// allocating a revision. Verify both the outgoing announcement and a receiver
// adopting shared storage after its own failed write, including while unmounted.
it('announces and adopts a persisted preference when revision storage is full', async () => {
  const channels: FakeChannel[] = [];
  class FakeChannel {
    listeners: Array<(event: MessageEvent) => void> = [];
    constructor(public name: string) { channels.push(this); }
    addEventListener(_type: string, listener: (event: MessageEvent) => void) { this.listeners.push(listener); }
    postMessage(data: unknown) {
      for (const channel of channels) {
        if (channel !== this && channel.name === this.name) {
          channel.listeners.forEach((listener) => listener({ data } as MessageEvent));
        }
      }
    }
  }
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
  view.unmount();
  // Another renderer persisted the same shared value while this chip was absent.
  act(() => receiver.postMessage('persisted'));
  const remounted = renderHook(() => useUsageChipCollapsed());
  expect(remounted.result.current.collapsed).toBe(true);
  act(() => remounted.result.current.setCollapsed(true));
  expect(writes).toHaveBeenCalledWith('usageChip.collapsed.rev', expect.any(String));
  expect(received).toHaveBeenCalledWith(expect.objectContaining({ data: 'persisted' }));
  writes.mockRestore();
  remounted.unmount();
  vi.unstubAllGlobals();
});
