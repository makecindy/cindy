// @vitest-environment jsdom
// #16277: exercise the actual pool and hook admission handshake. Releasing a
// protection must unblock the waiting visible page without closing another tab.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { useBrowserWebview } from '../useBrowserWebview';

afterEach(() => { cleanup(); browserWebviewPool.releaseAll(); });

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
    // Toolbar, host and guest shortcuts all call this same production action.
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
