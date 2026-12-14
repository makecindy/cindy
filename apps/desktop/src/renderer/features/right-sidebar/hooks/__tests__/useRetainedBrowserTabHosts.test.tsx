// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { _resetStore, addTab, closeTab, ensureHydrated } from '../../store';
import type { TabState } from '../../types';
import {
  useRetainedBrowserTabHosts,
  type TabBodyHostDescriptor,
} from '../useRetainedBrowserTabHosts';

function installRightSidebarIpcStub(): void {
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    localDb: {
      rightSidebarTabs: {
        list: vi.fn().mockResolvedValue({ tabs: [], activeTabId: null }),
        upsert: vi.fn().mockResolvedValue({ ok: true }),
        close: vi.fn().mockResolvedValue({ ok: true }),
        setActive: vi.fn().mockResolvedValue({ ok: true }),
        reorder: vi.fn().mockResolvedValue({ ok: true }),
      },
    },
    platform: 'darwin',
  };
}

describe('useRetainedBrowserTabHosts', () => {
  beforeEach(() => {
    _resetStore();
    installRightSidebarIpcStub();
  });

  afterEach(() => {
    cleanup();
    browserWebviewPool.releaseAll();
    document.getElementById('browser-webview-pool')?.remove();
    _resetStore();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.restoreAllMocks();
  });

  it('ignores unrelated session store writes and unrelated webview pool events', async () => {
    let renders = 0;
    const { unmount } = renderHook(
      ({ current }: { current: readonly TabBodyHostDescriptor[] }) => {
        renders += 1;
        return useRetainedBrowserTabHosts(current);
      },
      { initialProps: { current: [] as TabBodyHostDescriptor[] } },
    );
    const initialRenders = renders;

    for (let i = 0; i < 30; i += 1) {
      await act(async () => {
        await addTab(`unrelated-session-${i}`, 'terminal', { title: `Term ${i}` });
      });
    }

    act(() => {
      browserWebviewPool.acquire('unrelated-browser-tab');
      browserWebviewPool.release('unrelated-browser-tab');
    });

    expect(renders).toBe(initialRenders);
    unmount();
  });

  it('refreshes and evicts a background retained browser host when its tab is closed or released', async () => {
    await ensureHydrated('session-a');
    const tabA: TabState = await addTab('session-a', 'web-browser', {
      url: 'https://example.com',
    });
    browserWebviewPool.acquire(tabA.id);

    const hostA: TabBodyHostDescriptor = {
      tab: tabA,
      sessionId: 'session-a',
      workdir: '/tmp',
      remoteHostId: null,
    };

    let renders = 0;
    const { result, rerender, unmount } = renderHook(
      ({ current }: { current: readonly TabBodyHostDescriptor[] }) => {
        renders += 1;
        return useRetainedBrowserTabHosts(current);
      },
      { initialProps: { current: [hostA] as TabBodyHostDescriptor[] } },
    );

    rerender({ current: [] });
    expect(result.current.map((h) => h.tab.id)).toEqual([tabA.id]);

    const rendersWhileRetained = renders;
    await act(async () => {
      await addTab('session-unrelated', 'terminal', { title: 'Other' });
    });
    expect(renders).toBe(rendersWhileRetained);

    act(() => {
      browserWebviewPool.release(tabA.id);
    });
    expect(result.current).toEqual([]);

    await ensureHydrated('session-b');
    const tabB: TabState = await addTab('session-b', 'web-browser', {
      url: 'https://example.org',
    });
    browserWebviewPool.acquire(tabB.id);
    const hostB: TabBodyHostDescriptor = {
      tab: tabB,
      sessionId: 'session-b',
      workdir: '/tmp',
      remoteHostId: null,
    };
    rerender({ current: [hostB] });
    rerender({ current: [] });
    expect(result.current.map((h) => h.tab.id)).toEqual([tabB.id]);

    await act(async () => {
      await closeTab('session-b', tabB.id);
    });
    expect(result.current).toEqual([]);
    unmount();
  });

  it('retains a non-browser host whose preview becomes unsaved before it leaves', async () => {
    const sessionId = 'session-preview';
    await ensureHydrated(sessionId);
    const tab = await addTab(sessionId, 'orca-workers');
    const host: TabBodyHostDescriptor = {
      tab,
      sessionId,
      workdir: '/repo',
      remoteHostId: null,
    };
    const { result, rerender } = renderHook(
      ({ current }: { current: readonly TabBodyHostDescriptor[] }) =>
        useRetainedBrowserTabHosts(current),
      { initialProps: { current: [host] as TabBodyHostDescriptor[] } },
    );
    expect(result.current).toEqual([host]);

    const preview = document.createElement('div');
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewAncestorHosts = JSON.stringify([sessionId, tab.id]);
    document.body.append(preview);
    try {
      rerender({ current: [] });
      expect(result.current).toEqual([host]);
    } finally {
      preview.remove();
    }
  });
});
