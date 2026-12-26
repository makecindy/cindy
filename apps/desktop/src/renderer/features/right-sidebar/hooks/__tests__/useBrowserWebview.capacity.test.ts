// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { useBrowserWebview } from '../useBrowserWebview';

afterEach(() => { cleanup(); browserWebviewPool.releaseAll(); vi.restoreAllMocks(); });

it.each(['hide', 'unmount', 'disable'] as const)('keeps visible previews from evicting each other and releases on %s', (transition) => {
  const protectedEntries = Array.from({ length: 4 }, (_, i) => browserWebviewPool.acquire(`protected-${i}`));
  for (const entry of protectedEntries) browserWebviewPool.setRetained(entry.tabId, true);
  const acquire = browserWebviewPool.acquire.bind(browserWebviewPool);
  let attempts = 0;
  const acquireSpy = vi.spyOn(browserWebviewPool, 'acquire').mockImplementation((id) => {
    if (++attempts > 12) throw new Error('test stops runaway guest recreation');
    return acquire(id);
  });
  const first = renderHook(({ visible, enabled }) => useBrowserWebview('preview-a', undefined, visible, enabled), { initialProps: { visible: true, enabled: true } });
  const original = browserWebviewPool.peek('preview-a');
  const second = renderHook(() => useBrowserWebview('preview-b', undefined, true));
  expect(acquireSpy).toHaveBeenCalledTimes(2);
  expect(browserWebviewPool.peek('preview-a')).toBe(original);
  expect(browserWebviewPool.peek('preview-b')).toBeNull();
  expect(second.result.current.crash?.reason).toBe('capacity-protected');
  expect(browserWebviewPool.canAcquire()).toBe(false);
  if (transition === 'hide') first.rerender({ visible: false, enabled: true });
  else if (transition === 'disable') first.rerender({ visible: true, enabled: false });
  else first.unmount();
  expect(second.result.current.crash).toBeNull();
  expect(second.result.current.wrapper).toBe(browserWebviewPool.peek('preview-b')?.wrapper);
  expect(browserWebviewPool.peek('preview-a')).toBeNull();
  for (const entry of protectedEntries) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
});

it.each([false, true])('preserves capacity failure across actions (previous guest: %s)', (hadGuest) => {
  const view = renderHook(({ visible }) => useBrowserWebview('waiting', 'source', visible), { initialProps: { visible: hadGuest } });
  const oldEntry = browserWebviewPool.peek('waiting');
  const oldReload = vi.fn();
  const oldNavigate = vi.fn();
  if (oldEntry) {
    oldEntry.webview.reload = oldReload;
    oldEntry.webview.loadURL = oldNavigate;
    view.rerender({ visible: false });
    act(() => browserWebviewPool.release('waiting', 'lru'));
  }
  const entries = Array.from({ length: 5 }, (_, i) => browserWebviewPool.acquire(`occupied-${i}`));
  for (const entry of entries) browserWebviewPool.setRetained(entry.tabId, true);
  view.rerender({ visible: true });
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  act(() => {
    view.result.current.reload();
  });
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  expect(view.result.current.isLoading).toBe(false);
  act(() => {
    for (let i = 0; i < 20; i++) view.result.current.navigate(`https://example.test/${i}`);
    view.result.current.reload();
    view.result.current.stop();
  });
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  expect(view.result.current.isLoading).toBe(false);
  expect(browserWebviewPool.peek('waiting')).toBeNull();
  expect(oldReload).not.toHaveBeenCalled();
  expect(oldNavigate).not.toHaveBeenCalled();
  act(() => browserWebviewPool.setRetained('occupied-0', false));
  const admitted = browserWebviewPool.peek('waiting');
  expect(admitted).not.toBeNull();
  expect(view.result.current.crash).toBeNull();
  admitted!.webview.reload = vi.fn();
  act(() => view.result.current.reload());
  expect(admitted!.webview.reload).toHaveBeenCalledOnce();
  for (const entry of entries.slice(1)) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
});

it.each(['retention', 'automation', 'foreground-clear', 'foreground-move', 'close'] as const)('admits the waiting page when %s protection is released', async (kind) => {
  const originals = Array.from({ length: 5 }, (_, i) => browserWebviewPool.acquire(`protected-${i}`));
  for (const entry of originals) {
    if (kind === 'retention') browserWebviewPool.setRetained(entry.tabId, true);
    else if (kind === 'automation') browserWebviewPool.pinForAutomation(entry.tabId);
    else if (entry !== originals[0]) browserWebviewPool.setRetained(entry.tabId, true);
  }
  if (kind.startsWith('foreground') || kind === 'close') browserWebviewPool.setForeground('protected-0');
  const view = renderHook(() => useBrowserWebview('waiting', 'source', true));
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  expect(browserWebviewPool.peek('waiting')).toBeNull();
  act(() => {
    if (kind === 'retention') browserWebviewPool.setRetained('protected-0', false);
    else if (kind === 'automation') browserWebviewPool.unpinForAutomation('protected-0');
    else if (kind === 'close') browserWebviewPool.release('protected-0');
    else browserWebviewPool.setForeground(kind === 'foreground-clear' ? null : 'protected-1');
  });
  await waitFor(() => expect(view.result.current.wrapper).toBe(browserWebviewPool.peek('waiting')?.wrapper));
  expect(view.result.current.wrapper).not.toBeNull();
  expect(view.result.current.crash).toBeNull();
  for (const entry of originals.slice(1)) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
  expect(browserWebviewPool.inspectTabIds()).toHaveLength(5);
});

it('keeps hidden consumers lazy and respects remaining protection after foreground clears', () => {
  const originals = Array.from({ length: 5 }, (_, i) => browserWebviewPool.acquire(`retained-${i}`));
  for (const entry of originals) browserWebviewPool.setRetained(entry.tabId, true);
  browserWebviewPool.setForeground('retained-0');
  const view = renderHook(({ visible }) => useBrowserWebview('waiting', 'source', visible), { initialProps: { visible: true } });
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  act(() => browserWebviewPool.setForeground(null));
  expect(browserWebviewPool.peek('waiting')).toBeNull();
  expect(browserWebviewPool.canAcquire()).toBe(false);
  view.rerender({ visible: false });
  act(() => browserWebviewPool.setRetained('retained-0', false));
  expect(browserWebviewPool.canAcquire()).toBe(true);
  expect(browserWebviewPool.peek('waiting')).toBeNull();
  view.rerender({ visible: true });
  expect(view.result.current.wrapper).toBe(browserWebviewPool.peek('waiting')?.wrapper);
  expect(view.result.current.crash).toBeNull();
  for (const entry of originals.slice(1)) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
});
