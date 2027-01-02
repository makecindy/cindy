import { describe, expect, it, vi } from 'vitest';
import {
  HISTORY_VIEW_MAX_RETAINED_ITEMS,
  HISTORY_VIEW_VERSION,
  retainHistoryViewPrefix,
  type HistoryMessageSource,
  type HistoryViewItem,
  type HistoryViewPage,
} from '../historyView.js';
import { HistoryViewController } from '../historyViewController.js';

function messageRow(index: number, role: 'user' | 'assistant' = 'user'): HistoryMessageSource {
  return {
    id: `m-${index}`,
    clientId: `c-${index}`,
    role,
    content: `turn-${index}`,
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
  };
}

function messageItem(index: number): HistoryViewItem<HistoryMessageSource> {
  return {
    type: 'messages',
    key: `msg-c-${index}`,
    messages: [messageRow(index, index % 2 === 0 ? 'user' : 'assistant')],
  };
}

function workItem(index: number): HistoryViewItem<HistoryMessageSource> {
  return {
    type: 'work',
    key: `work-${index}`,
    summary: {
      key: `work-${index}`,
      firstMessageId: `w-${index}-0`,
      lastMessageId: `w-${index}-1`,
      anchorClientId: `wc-${index}`,
      startedAtMs: 1_700_000_000_000 + index * 1000,
      endedAtMs: 1_700_000_000_000 + index * 1000 + 500,
      isStreaming: false,
      messageCount: 2,
      toolCount: 1,
      revision: `rev-${index}`,
    },
  };
}

function makeRangeItems(start: number, count: number): HistoryViewItem<HistoryMessageSource>[] {
  return Array.from({ length: count }, (_, offset) => messageItem(start + offset));
}

describe('bounded history view prefix retention', () => {
  it('cuts only at server-recorded cursors for dropPrefixBeforeIndex and maxRetainedItems', () => {
    const previousItems = makeRangeItems(0, 60);
    const page: HistoryViewPage<HistoryMessageSource> = {
      version: HISTORY_VIEW_VERSION,
      items: makeRangeItems(50, 20),
      hasMore: true,
      nextCursor: 'cursor-50',
    };
    const pageCursors = new Map<string, string>([
      [previousItems[20]!.key, 'cursor-20'],
      [previousItems[40]!.key, 'cursor-40'],
    ]);

    const floorTrimmed = retainHistoryViewPrefix(
      page,
      { items: previousItems, hasMore: false, nextCursor: null },
      { dropPrefixBeforeIndex: 35, pageCursors },
    );
    expect(floorTrimmed.items.map((item) => item.key)).toEqual(
      makeRangeItems(20, 50).map((item) => item.key),
    );
    expect(floorTrimmed.hasMore).toBe(true);
    expect(floorTrimmed.nextCursor).toBe('cursor-20');

    const capped = retainHistoryViewPrefix(
      page,
      { items: previousItems, hasMore: false, nextCursor: null },
      { maxRetainedItems: 35, pageCursors },
    );
    expect(capped.items.map((item) => item.key)).toEqual(
      makeRangeItems(40, 30).map((item) => item.key),
    );
    expect(capped.hasMore).toBe(true);
    expect(capped.nextCursor).toBe('cursor-40');

    const fallbackToPage = retainHistoryViewPrefix(
      page,
      { items: previousItems, hasMore: false, nextCursor: null },
      { dropPrefixBeforeIndex: 55, pageCursors },
    );
    expect(fallbackToPage.items.map((item) => item.key)).toEqual(
      page.items.map((item) => item.key),
    );
    expect(fallbackToPage.hasMore).toBe(true);
    expect(fallbackToPage.nextCursor).toBe('cursor-50');
  });

  it('never cuts past an active reading floor or when floor is unknown (null), even above maxRetainedItems', () => {
    const previousItems = makeRangeItems(0, 410);
    const page: HistoryViewPage<HistoryMessageSource> = {
      version: HISTORY_VIEW_VERSION,
      items: makeRangeItems(400, 20),
      hasMore: true,
      nextCursor: 'cursor-400',
    };
    const pageCursors = new Map<string, string>([
      [previousItems[20]!.key, 'cursor-20'],
      [previousItems[40]!.key, 'cursor-40'],
    ]);

    const readingTop = retainHistoryViewPrefix(
      page,
      { items: previousItems, hasMore: false, nextCursor: null },
      { maxRetainedItems: HISTORY_VIEW_MAX_RETAINED_ITEMS, dropPrefixBeforeIndex: 0, pageCursors },
    );
    expect(readingTop.items).toHaveLength(420);
    expect(readingTop.items[10]?.key).toBe('msg-c-10');

    const unknownFloor = retainHistoryViewPrefix(
      page,
      { items: previousItems, hasMore: false, nextCursor: null },
      { maxRetainedItems: HISTORY_VIEW_MAX_RETAINED_ITEMS, dropPrefixBeforeIndex: null, pageCursors },
    );
    expect(unknownFloor.items).toHaveLength(420);
    expect(unknownFloor.items[0]?.key).toBe('msg-c-0');
  });

  it('does not cliff-drop a cache-restored prefix when only the boundary cursor exists', async () => {
    const allItems = makeRangeItems(0, 420);
    const view = new HistoryViewController<HistoryMessageSource>({
      maxRetainedItems: HISTORY_VIEW_MAX_RETAINED_ITEMS,
      page: async () => ({
        version: HISTORY_VIEW_VERSION,
        items: allItems.slice(390, 410),
        hasMore: true,
        nextCursor: 'before-390',
      }),
      details: async () => ({ version: HISTORY_VIEW_VERSION, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });

    await view.restoreCachedView(async () => ({
      items: allItems.slice(0, 395),
      details: new Map(),
      expanded: new Set(),
      nextCursor: 'before-0',
      hasMore: true,
      loading: false,
      ready: true,
      error: null,
    }));

    await view.refresh();
    expect(view.getSnapshot().items).toHaveLength(410);
    expect(view.getSnapshot().items[0]?.key).toBe('msg-c-0');
  });

  it('keeps prefix uncapped by default when transport does not opt into prefix retention', async () => {
    const pageSize = 20;
    const allItems = makeRangeItems(0, 460);
    let totalCount = 20;
    const view = new HistoryViewController<HistoryMessageSource>({
      page: async (before) => {
        const end = before ? Number(before.replace('before-', '')) : totalCount;
        const start = Math.max(0, end - pageSize);
        return {
          version: HISTORY_VIEW_VERSION,
          items: allItems.slice(start, end),
          hasMore: start > 0,
          nextCursor: start > 0 ? `before-${start}` : null,
        };
      },
      details: async () => ({ version: HISTORY_VIEW_VERSION, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });

    for (totalCount = 20; totalCount <= 460; totalCount += 10) {
      await view.refresh();
    }
    expect(view.getSnapshot().items).toHaveLength(460);
    expect(view.getSnapshot().items[0]?.key).toBe('msg-c-0');
  });

  it('never fabricates a cursor when no recorded cursor exists before the cut', () => {
    const previousItems = makeRangeItems(0, 40);
    const page: HistoryViewPage<HistoryMessageSource> = {
      version: HISTORY_VIEW_VERSION,
      items: makeRangeItems(30, 20),
      hasMore: true,
      nextCursor: null,
    };

    const retained = retainHistoryViewPrefix(
      page,
      { items: previousItems, hasMore: false, nextCursor: null },
      { dropPrefixBeforeIndex: 25, maxRetainedItems: 25, pageCursors: new Map() },
    );
    expect(retained.items).toHaveLength(50);
    expect(retained.hasMore).toBe(false);
    expect(retained.nextCursor).toBeNull();
  });

  it('bounds long-running sessions by render floor and seamlessly restores dropped pages via loadOlder without refresh loops', async () => {
    const pageSize = 20;
    const allItems = makeRangeItems(0, 440);
    let totalCount = 20;
    let readingDeep = false;
    const readPage = vi.fn(async (before?: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
      const end = before ? Number(before.replace('before-', '')) : totalCount;
      const start = Math.max(0, end - pageSize);
      return {
        version: HISTORY_VIEW_VERSION,
        items: allItems.slice(start, end),
        hasMore: start > 0,
        nextCursor: start > 0 ? `before-${start}` : null,
      };
    });

    const view = new HistoryViewController<HistoryMessageSource>({
      maxRetainedItems: HISTORY_VIEW_MAX_RETAINED_ITEMS,
      page: readPage,
      details: vi.fn(async () => ({ version: HISTORY_VIEW_VERSION, messages: [], hasMore: false, nextCursor: null })),
      expanded: vi.fn(async () => undefined),
      retainPrefixFloor: (items) => {
        if (readingDeep) return 0;
        return items.length > 40 ? items.length - 40 : 0;
      },
    });

    for (totalCount = 20; totalCount <= 420; totalCount += 10) {
      await view.refresh();
      expect(view.getSnapshot().items.length).toBeLessThanOrEqual(60);
    }

    const bounded = view.getSnapshot();
    expect(bounded.items.length).toBeLessThanOrEqual(60);
    expect(bounded.hasMore).toBe(true);
    expect(bounded.nextCursor).toMatch(/^before-\d+$/);

    readingDeep = true;
    while (view.getSnapshot().hasMore) {
      const error = await view.loadOlder();
      expect(error).toBeNull();
    }
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(
      allItems.slice(0, 420).map((item) => item.key),
    );

    totalCount = 440;
    await view.refresh();
    expect(view.getSnapshot().items).toHaveLength(440);
    expect(view.getSnapshot().items[10]?.key).toBe('msg-c-10');
  });

  it('enforces explicit maxRetainedItems without retainPrefixFloor and prunes dropped expanded work details', async () => {
    const pageSize = 10;
    const timeline: HistoryViewItem<HistoryMessageSource>[] = Array.from({ length: 80 }, (_, index) =>
      index % 2 === 0 ? workItem(index) : messageItem(index),
    );
    let totalCount = 10;
    const view = new HistoryViewController<HistoryMessageSource>({
      maxRetainedItems: 30,
      page: async (before) => {
        const end = before ? Number(before.replace('before-', '')) : totalCount;
        const start = Math.max(0, end - pageSize);
        return {
          version: HISTORY_VIEW_VERSION,
          items: timeline.slice(start, end),
          hasMore: start > 0,
          nextCursor: start > 0 ? `before-${start}` : null,
        };
      },
      details: async (ref) => ({
        version: HISTORY_VIEW_VERSION,
        messages: [messageRow(Number(ref.key.replace('work-', '')), 'assistant')],
        hasMore: false,
        nextCursor: null,
      }),
      expanded: async () => undefined,
    });

    await view.refresh();
    view.setExpanded('work-0', true);
    const releaseHeld = view.retainExpanded(['work-2']);
    await Promise.resolve();
    await Promise.resolve();
    expect(view.getSnapshot().expanded.has('work-0')).toBe(true);
    expect(view.getSnapshot().details.has('work-0')).toBe(true);

    for (totalCount = 15; totalCount <= 80; totalCount += 5) {
      await view.refresh();
      expect(view.getSnapshot().items.length).toBeLessThanOrEqual(30);
    }

    const finalSnap = view.getSnapshot();
    expect(finalSnap.items.length).toBeLessThanOrEqual(30);
    expect(finalSnap.hasMore).toBe(true);
    expect(finalSnap.expanded.has('work-0')).toBe(false);
    expect(finalSnap.details.has('work-0')).toBe(false);
    expect(finalSnap.expanded.has('work-2')).toBe(true);
    expect(finalSnap.details.has('work-2')).toBe(false);
    releaseHeld();
  });

  it('does not trim prefix while mobile two-phase gap bridge is active', async () => {
    const allItems = makeRangeItems(0, 60);
    let phase = 0;
    let resolveBridge!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const bridgePromise = new Promise<HistoryViewPage<HistoryMessageSource>>((resolve) => {
      resolveBridge = resolve;
    });
    const view = new HistoryViewController<HistoryMessageSource>({
      publishLatestBeforeGap: true,
      maxGapPages: 4,
      maxRetainedItems: 15,
      page: async (before) => {
        if (before === 'before-40') return bridgePromise;
        if (before === 'before-20') {
          return {
            version: HISTORY_VIEW_VERSION,
            items: allItems.slice(0, 20),
            hasMore: false,
            nextCursor: null,
          };
        }
        phase += 1;
        if (phase === 1) {
          return {
            version: HISTORY_VIEW_VERSION,
            items: allItems.slice(0, 15),
            hasMore: false,
            nextCursor: null,
          };
        }
        if (phase === 2) {
          return {
            version: HISTORY_VIEW_VERSION,
            items: allItems.slice(40, 50),
            hasMore: true,
            nextCursor: 'before-40',
          };
        }
        return {
          version: HISTORY_VIEW_VERSION,
          items: allItems.slice(45, 58),
          hasMore: true,
          nextCursor: 'before-45',
        };
      },
      details: async () => ({ version: HISTORY_VIEW_VERSION, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });

    await view.refresh();
    await view.refresh();
    expect(view.isBridgingGap()).toBe(true);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(
      allItems.slice(40, 50).map((item) => item.key),
    );

    await view.refresh();
    expect(view.isBridgingGap()).toBe(true);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(
      allItems.slice(40, 58).map((item) => item.key),
    );

    resolveBridge({
      version: HISTORY_VIEW_VERSION,
      items: allItems.slice(10, 40),
      hasMore: true,
      nextCursor: 'before-10',
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(view.isBridgingGap()).toBe(false);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(
      allItems.slice(0, 58).map((item) => item.key),
    );
  });
});
