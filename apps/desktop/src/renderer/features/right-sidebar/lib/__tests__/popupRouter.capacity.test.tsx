// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { _resetStore, addTab, closeTab, ensureHydrated, getBucket } from '../../store';
import { useBrowserWebview } from '../../hooks/useBrowserWebview';
import { browserWebviewPool } from '../browserWebviewPool';
import { _resetPopupRouterForTests, initPopupRouter, setPopupFallbackSession } from '../popupRouter';
import { _resetRsbBrowserBridgeForTests } from '../rsbBrowserBridge';
import { _resetPopupTabsForTests } from '../popupTabs';
import { _resetNativePopupTabsForTests } from '../nativePopupTabs';
import { _resetSidebarCommandsForTests, onRequestRightSidebarVisibility } from '../sidebarCommands';

vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn() } }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));

let popup: (event: { url: string; openerSessionId?: string; nativePopupSurfaceId?: string }) => void;
const visibility = vi.fn();
const rows = new Set<string>();
const tabs = {
  list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
  upsert: vi.fn(async ({ id }: { id: string }) => { rows.add(id); return { ok: true }; }),
  close: vi.fn(async ({ id }: { id: string }) => { rows.delete(id); return { ok: true }; }),
  setActive: vi.fn(async () => ({ ok: true })),
};
const claim = vi.fn(async () => ({ alive: true }));
let offCreated: () => void;

beforeEach(async () => {
  vi.clearAllMocks();
  rows.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: { rightSidebarTabs: tabs },
    onRsbBrowserPopup: (cb: typeof popup) => { popup = cb; return () => undefined; },
    rsbNativePopup: { claim, close: vi.fn(async () => undefined), onEvent: () => () => undefined },
  };
  offCreated = browserWebviewPool.onEntryCreated((id) => {
    browserWebviewPool.peek(id)!.webview.getWebContentsId = () => 101;
  });
  onRequestRightSidebarVisibility(visibility);
  await ensureHydrated('background');
  await ensureHydrated('current');
  await addTab('current', 'web-browser', { url: 'https://current.example' });
  initPopupRouter();
  setPopupFallbackSession('background');
});

afterEach(() => {
  cleanup();
  offCreated();
  _resetPopupRouterForTests();
  _resetRsbBrowserBridgeForTests();
  _resetNativePopupTabsForTests();
  _resetPopupTabsForTests();
  _resetStore();
  _resetSidebarCommandsForTests();
  browserWebviewPool.releaseAll();
  vi.restoreAllMocks();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

function protectPool() {
  return Array.from({ length: 5 }, (_, i) => {
    const entry = browserWebviewPool.acquire(`protected-${i}`);
    browserWebviewPool.setRetained(entry.tabId, true);
    return entry;
  });
}

it.each(['full', 'persistence-race', 'fallback'] as const)('explains popup capacity and retains a recoverable waiting tab: %s', async (scenario) => {
  const current = getBucket('current');
  let protectedEntries: ReturnType<typeof protectPool>;
  if (scenario === 'persistence-race') {
    tabs.upsert.mockImplementationOnce(async ({ id }) => { rows.add(id); protectedEntries = protectPool(); return { ok: true }; });
  } else {
    protectedEntries = protectPool();
  }
  popup({ url: 'https://popup.example', ...(scenario === 'fallback' ? {} : { openerSessionId: 'background' }) });
  await waitFor(() => expect(visibility).toHaveBeenCalledWith('open', { sessionId: 'background', userInitiated: false }));
  expect(toast.warning).toHaveBeenCalledWith('rightSidebar.browser.retention.capacityHint');
  const bucket = getBucket('background');
  expect(bucket.tabs).toHaveLength(1);
  const id = bucket.tabs[0].id;
  expect(bucket.activeTabId).toBe(id);
  expect(rows.has(id)).toBe(true);
  expect(browserWebviewPool.peek(id)).toBeNull();
  expect(getBucket('current')).toBe(current);
  for (const entry of protectedEntries!) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
  const view = renderHook(({ visible }) => useBrowserWebview(id, 'background', visible), { initialProps: { visible: false } });
  expect(view.result.current.wrapper).toBeNull();
  view.rerender({ visible: true });
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  act(() => browserWebviewPool.setRetained('protected-0', false));
  expect(view.result.current.crash).toBeNull();
  expect(view.result.current.wrapper).toBe(browserWebviewPool.peek(id)?.wrapper);
  expect(browserWebviewPool.inspectTabIds()).toHaveLength(5);
  for (const entry of protectedEntries!.slice(1)) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
});

it('does not announce or reveal a popup closed during persistence', async () => {
  protectPool();
  let finish!: () => void;
  tabs.upsert.mockImplementationOnce(({ id }) => { rows.add(id); return new Promise((resolve) => { finish = () => resolve({ ok: true }); }); });
  popup({ url: 'https://popup.example', openerSessionId: 'background' });
  await waitFor(() => expect(getBucket('background').tabs).toHaveLength(1));
  const id = getBucket('background').tabs[0].id;
  const closing = closeTab('background', id);
  finish();
  await closing;
  expect(getBucket('background').tabs).toHaveLength(0);
  expect(visibility).not.toHaveBeenCalled();
  expect(toast.warning).not.toHaveBeenCalled();
});

it.each([false, true])('keeps successful popup paths unchanged (native: %s)', async (native) => {
  if (native) protectPool();
  popup({ url: 'https://popup.example', openerSessionId: 'background', ...(native ? { nativePopupSurfaceId: 'synthetic-surface' } : {}) });
  await waitFor(() => expect(visibility).toHaveBeenCalledOnce());
  const id = getBucket('background').tabs[0].id;
  expect(toast.warning).not.toHaveBeenCalled();
  if (native) {
    expect(claim).toHaveBeenCalledWith({ surfaceId: 'synthetic-surface', sessionId: 'background', tabId: id });
    expect(browserWebviewPool.peek(id)).toBeNull();
  } else expect(browserWebviewPool.peek(id)).not.toBeNull();
});

it('does not mislabel unrelated acquisition errors as capacity rejection', async () => {
  const failed = vi.spyOn(browserWebviewPool, 'acquire').mockImplementationOnce(() => { throw new Error('synthetic failure'); });
  popup({ url: 'https://popup.example', openerSessionId: 'background' });
  await waitFor(() => expect(failed).toHaveBeenCalledOnce());
  expect(toast.warning).not.toHaveBeenCalled();
  expect(visibility).not.toHaveBeenCalled();
});
