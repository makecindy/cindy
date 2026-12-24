// @vitest-environment jsdom

import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tooltip, Tip } from '../components/ui/tooltip';
import { useSidebarMaterial } from '../hooks/useSidebarMaterial';
import { reconcileSessionListIdentity } from '../lib/reconcileSessionIdentity';
import { extractCachedRenderedMarkdownImageTargets } from '../components/chat/markdownImageTargets';
import { replyGalleryImages, type ReplyImageCache } from '../components/chat/replyGalleryImages';
import {
  buildMessageStreamRenderProjection,
  buildRenderItems,
  collectSessionImageSrcs,
  collectTaskImageGallery,
  type TaskImageGalleryCache,
  type RenderItem,
} from '../components/chat/MessageStream';
import type { ChatMessage } from '../lib/makerChatStore';
import type { Session } from '../lib/ccAgent.types';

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

  it('does not pin image-free replies, avoids >256 scan thrashing, and prunes evicted window entries', () => {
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

    for (let i = 0; i < 300; i += 1) {
      const prose = `Assistant reply ${i}: ${'x'.repeat(2048)}`;
      expect(extractCachedRenderedMarkdownImageTargets(prose, mdCache, `m-${i}`)).toEqual([]);
      expect(replyGalleryImages(prose, `m-${i}`, 'scope', replyOptions)).toEqual([]);
    }
    expect(mdCache.size).toBe(0);
    expect(galleryCache.size).toBe(0);

    const loadedMessages: ChatMessage[] = Array.from({ length: 280 }, (_, i) => ({
      id: `id-${i}`,
      clientId: `img-${i}`,
      role: 'assistant',
      content: `![img-${i}](https://example.com/${i}.png)`,
      createdAt: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
    }));
    const renderItems: RenderItem[] = loadedMessages.map((message) => ({
      type: 'message',
      key: message.clientId,
      message,
    }));

    const fullProjection = buildMessageStreamRenderProjection({
      historyView: null,
      historySnapshot: null,
      historyLiveMessages: [],
      isSessionStreaming: false,
      generatedFilesItemCache: new Map(),
      renderOptions: { markdownImageTargetCache: mdCache },
      buildRaw: () =>
        buildRenderItems(loadedMessages, undefined, undefined, {
          markdownImageTargetCache: mdCache,
        }),
    });
    expect(fullProjection.items.length).toBe(280);
    expect(mdCache.size).toBe(280);
    const firstMdEntry = mdCache.get('img-0');
    expect(firstMdEntry).toBeDefined();

    collectTaskImageGallery(renderItems, () => [], replyOptions);
    expect(galleryCache.size).toBe(280);
    const firstGalleryEntry = galleryCache.get('img-0');
    expect(firstGalleryEntry).toBeDefined();

    collectTaskImageGallery(renderItems, () => [], replyOptions);
    expect(galleryCache.get('img-0')).toBe(firstGalleryEntry);

    const trimmedMessages = loadedMessages.slice(100);
    const trimmedItems = renderItems.slice(100);
    buildMessageStreamRenderProjection({
      historyView: null,
      historySnapshot: null,
      historyLiveMessages: [],
      isSessionStreaming: false,
      generatedFilesItemCache: new Map(),
      renderOptions: { markdownImageTargetCache: mdCache },
      buildRaw: () =>
        buildRenderItems(trimmedMessages, undefined, undefined, {
          markdownImageTargetCache: mdCache,
        }),
    });
    expect(mdCache.size).toBe(180);
    expect(mdCache.has('img-0')).toBe(false);
    expect(mdCache.has('img-100')).toBe(true);

    collectTaskImageGallery(trimmedItems, () => [], replyOptions);
    expect(galleryCache.size).toBe(180);
    expect(galleryCache.has('img-0')).toBe(false);
    expect(galleryCache.has('img-100')).toBe(true);
  });

  it('reuses gallery rows across fresh projections and refreshes edits with the same key', () => {
    const cache: TaskImageGalleryCache = { context: undefined, entries: new Map() };
    const replies: ReplyImageCache = new Map();
    const options = {
      cache: replies,
      resolveInWorkspace: false,
      workingDir: '/repo',
      allowPrivilegedLinks: true,
      remoteMediaOrigin: undefined,
      ownershipPending: false,
    };
    const upload = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const original = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const edited = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const user: ChatMessage = {
      id: 'request',
      clientId: 'request',
      role: 'user',
      content: 'Compare',
      images: [upload, upload].map((url) => ({ url, mimeType: 'image/png', originalName: 'a.png' })),
      createdAt: '2026-12-01T10:00:00Z',
    };
    const reply: ChatMessage = {
      id: 'reply',
      clientId: 'reply',
      role: 'assistant',
      content: `![result](${original})`,
      createdAt: '2026-12-01T10:00:01Z',
    };
    const tail: ChatMessage = {
      id: 'tail',
      clientId: 'tail',
      role: 'user',
      content: 'Continue',
      createdAt: '2026-12-01T10:00:02Z',
    };
    const structured = vi.fn((item: RenderItem) => collectSessionImageSrcs([item]));
    const collect = (items: RenderItem[]) =>
      collectTaskImageGallery(items, structured, options, undefined, cache);
    const first = buildRenderItems([user, reply]).items;
    const initial = collect(first);
    expect(initial.map((image) => image.src)).toEqual([upload, upload, original]);
    expect(initial.slice(0, 2).map((image) => image.occurrence?.index)).toEqual([0, 1]);

    const appended = buildRenderItems([user, reply, tail]).items;
    expect(appended[0]).not.toBe(first[0]);
    expect(appended[1]).not.toBe(first[1]);
    structured.mockClear();
    expect(collect(appended)).toEqual(initial);
    expect(structured.mock.calls).toEqual([[appended[2]]]);
    expect(replies.has(reply.clientId)).toBe(true);

    const updated = buildRenderItems([
      user,
      { ...reply, content: `![result](${edited})` },
      tail,
    ]).items;
    structured.mockClear();
    expect(collect(updated).map((image) => image.src)).toEqual([upload, upload, edited]);
    expect(structured.mock.calls).toEqual([[updated[1]]]);
    expect(collect(buildRenderItems([tail]).items)).toEqual([]);
    expect(replies.size).toBe(0);
    expect(cache.entries.size).toBe(1);
  });

  it('reuses unchanged task gallery rows when a long conversation receives a new tail item', () => {
    const cache: TaskImageGalleryCache = { context: {}, entries: new Map() };
    const replyOptions = {
      cache: new Map(),
      resolveInWorkspace: false,
      workingDir: '/repo',
      allowPrivilegedLinks: false,
      remoteMediaOrigin: undefined,
      ownershipPending: false,
    };
    const structuredImages = vi.fn((item: RenderItem) =>
      item.type === 'message' && item.message.role === 'user'
        ? [{ src: `cindy-media://blobs/${item.message.clientId}.png` }]
        : [],
    );
    const initialItems: RenderItem[] = Array.from({ length: 2700 }, (_, index) => ({
      type: 'message',
      key: `message-${index}`,
      message: {
        clientId: `message-${index}`,
        role: 'user',
        content: `image ${index}`,
      },
    }));

    collectTaskImageGallery(initialItems, structuredImages, replyOptions, undefined, cache);
    const initialCalls = structuredImages.mock.calls.length;

    const tail = {
      type: 'message' as const,
      key: 'message-2700',
      message: { clientId: 'message-2700', role: 'user' as const, content: 'image 2700' },
    };
    collectTaskImageGallery(
      [...initialItems, tail],
      structuredImages,
      replyOptions,
      undefined,
      cache,
    );

    expect(initialCalls).toBe(2700);
    expect(structuredImages).toHaveBeenCalledTimes(2701);

    const newContext = {};
    collectTaskImageGallery(
      [...initialItems, tail],
      structuredImages,
      replyOptions,
      undefined,
      cache,
      newContext,
    );
    expect(structuredImages).toHaveBeenCalledTimes(5402);
  });
});
