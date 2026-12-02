// @vitest-environment jsdom

import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tooltip, Tip } from '../components/ui/tooltip';
import { useSidebarMaterial } from '../hooks/useSidebarMaterial';
import { reconcileSessionListIdentity } from '../lib/reconcileSessionIdentity';
import { extractCachedRenderedMarkdownImageTargets } from '../components/chat/markdownImageTargets';
import { replyGalleryImages, type ReplyImageCache } from '../components/chat/replyGalleryImages';
import type { Session } from '../lib/ccAgent.types';

/**
 * 测试价值
 * - 生产入口与可观察结果：覆盖 Tooltip 全局事件合并与延迟挂载 Content、useSidebarMaterial
 *   忽略子元素冒泡 transition/animation、reconcileSessionListIdentity 保留未变行引用、以及
 *   markdownImageTargets / replyGalleryImages 不缓存纯文本正文且有界 LRU。
 * - Bug／规则依据：CN-YXE4-43QR / CN-ZZ97-CDC4（Tooltip 245ms、getAnimations 312ms、
 *   高频侧栏重渲染与 1.6GB 渲染内存）。
 * - 现有覆盖缺口：相邻单测仅验证交互语义，未锁住上述渲染性能与内存不变量。
 * - 最小失败输入：40 个受控 TooltipRoot 的 window.blur 监听计数、子元素 transitionrun
 *   事件、2 条会话仅改 1 条、以及 300 条无图正文进入缓存；tier: unit (jsdom)。
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeSession(id: string, title: string): Session {
  return {
    id,
    title,
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    workingDir: '/repo',
    totalTokenUsage: 0,
    totalCostUsd: 0,
  } as Session;
}

describe('renderer performance regressions', () => {
  it('shares a single window blur listener across many controlled TooltipRoots and still dismisses all', () => {
    const addListenerSpy = vi.spyOn(window, 'addEventListener');
    const onOpenChanges = Array.from({ length: 40 }, () => vi.fn());

    render(
      <Tooltip.Provider>
        {onOpenChanges.map((handler, i) => (
          <Tooltip.Root key={i} open={false} onOpenChange={handler}>
            <Tooltip.Trigger asChild>
              <button type="button">Row {i}</button>
            </Tooltip.Trigger>
          </Tooltip.Root>
        ))}
      </Tooltip.Provider>,
    );

    const blurRegistrations = addListenerSpy.mock.calls.filter(([type]) => type === 'blur');
    expect(blurRegistrations.length).toBe(1);

    fireEvent.blur(window);
    for (const handler of onOpenChanges) {
      expect(handler).toHaveBeenCalledWith(false);
    }
  });

  it('defers mounting Tip content until opened and keeps trigger mounted across dynamic delay changes', () => {
    const view = (controlledOpen?: boolean, delay?: number) => (
      <Tooltip.Provider>
        <Tip text="Deferred tip label" controlledOpen={controlledOpen} delay={delay}>
          <button type="button">Action</button>
        </Tip>
      </Tooltip.Provider>
    );

    const { rerender } = render(view(false, undefined));
    const triggerNode = screen.getByRole('button', { name: 'Action' });
    expect(screen.queryByText('Deferred tip label')).toBeNull();

    // Toggling delay on Tip inside a parent Provider must not flip tree shape or remount trigger.
    rerender(view(false, 0));
    expect(screen.getByRole('button', { name: 'Action' })).toBe(triggerNode);

    rerender(view(true, 0));
    expect(screen.getAllByText('Deferred tip label').length).toBeGreaterThan(0);

    rerender(view(false, undefined));
    expect(screen.getByRole('button', { name: 'Action' })).toBe(triggerNode);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('ignores bubbled child transitionrun and animationstart events in useSidebarMaterial', () => {
    const origResizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    const getAnimations = vi.fn(() => []);

    function SidebarHarness() {
      const ref = useRef<HTMLDivElement>(null);
      useSidebarMaterial(ref);
      return (
        <div ref={ref} data-testid="sidebar">
          <span data-testid="child">dot</span>
        </div>
      );
    }

    try {
      render(<SidebarHarness />);
      const sidebar = screen.getByTestId('sidebar');
      const child = screen.getByTestId('child');
      Object.defineProperty(sidebar, 'getAnimations', { value: getAnimations, configurable: true });

      rafSpy.mockClear();
      act(() => {
        child.dispatchEvent(new Event('transitionrun', { bubbles: true }));
        child.dispatchEvent(new Event('animationstart', { bubbles: true }));
      });
      expect(rafSpy).not.toHaveBeenCalled();
      expect(getAnimations).not.toHaveBeenCalled();

      // An event targeting the sidebar shell itself still schedules tracking.
      act(() => {
        sidebar.dispatchEvent(new Event('transitionrun', { bubbles: true }));
      });
      expect(rafSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
    }
  });

  it('preserves unchanged Session object identities across snapshot refreshes', () => {
    const first = [makeSession('s1', 'Alpha'), makeSession('s2', 'Beta')];
    const identicalRefresh = reconcileSessionListIdentity(first, [
      makeSession('s1', 'Alpha'),
      makeSession('s2', 'Beta'),
    ]);
    expect(identicalRefresh.changed).toBe(false);
    expect(identicalRefresh.sessions).toBe(first);

    const partialUpdate = reconcileSessionListIdentity(first, [
      makeSession('s1', 'Alpha'),
      makeSession('s2', 'Beta updated'),
    ]);
    expect(partialUpdate.changed).toBe(true);
    expect(partialUpdate.sessions[0]).toBe(first[0]);
    expect(partialUpdate.sessions[1]).not.toBe(first[1]);
    expect(partialUpdate.sessions[1].title).toBe('Beta updated');
  });

  it('does not pin image-free replies in markdown/gallery caches and caps image-bearing entries', () => {
    const mdCache = new Map();
    const galleryCache: ReplyImageCache = new Map();

    const replyOptions = {
      cache: galleryCache,
      resolveInWorkspace: false,
      workingDir: '/repo',
      allowPrivilegedLinks: false,
      remoteMediaOrigin: undefined,
      ownershipPending: false,
    };

    // Plain prose replies never enter either cache.
    for (let i = 0; i < 300; i += 1) {
      const prose = `Assistant reply ${i}: ${'x'.repeat(2048)}`;
      expect(extractCachedRenderedMarkdownImageTargets(prose, mdCache, `m-${i}`)).toEqual([]);
      expect(replyGalleryImages(prose, `m-${i}`, 'scope', replyOptions)).toEqual([]);
    }
    expect(mdCache.size).toBe(0);
    expect(galleryCache.size).toBe(0);

    // Image-bearing replies are cached and bounded at 256 LRU entries.
    for (let i = 0; i < 260; i += 1) {
      const withImg = `![img-${i}](https://example.com/${i}.png)`;
      expect(extractCachedRenderedMarkdownImageTargets(withImg, mdCache, `img-${i}`)).toEqual([
        `https://example.com/${i}.png`,
      ]);
      replyGalleryImages(withImg, `img-${i}`, 'scope', replyOptions);
    }
    expect(mdCache.size).toBeLessThanOrEqual(256);
    expect(galleryCache.size).toBeLessThanOrEqual(256);
  });
});
