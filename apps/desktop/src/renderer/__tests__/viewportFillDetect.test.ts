import { describe, it, expect, vi } from 'vitest';
import {
  runWhenViewportHasHeight,
  shouldAutoLoadMoreHistory,
  shouldAutoExpandRenderWindow,
  decideAutoFillAction,
  decideUserIntentFillAction,
  MAX_AUTO_LOAD_ATTEMPTS,
  NO_SCROLL_TOLERANCE_PX,
  TOP_HISTORY_TRIGGER_PX,
} from '../components/chat/viewportFillDetect';

describe('runWhenViewportHasHeight', () => {
  it('fills a measured viewport synchronously', () => {
    const fill = vi.fn();
    runWhenViewportHasHeight({ clientHeight: 480 } as HTMLElement, fill);
    expect(fill).toHaveBeenCalledOnce();
  });

  it.each([
    [480, 'expand-window'],
    [960, 'none'],
  ] as const)('waits for layout and resumes once at scrollHeight %i', (scrollHeight, expected) => {
    const viewport = { clientHeight: 0, scrollHeight: 0 };
    const observers = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: () => void) {}
      observe() { observers.add(this.notify); }
      disconnect() { observers.delete(this.notify); }
    });
    try {
      const actions: string[] = [];
      const fill = () => actions.push(decideAutoFillAction({
        ...viewport, windowAtTop: false, hasMoreMessages: true, isLoadingMore: false, attemptCount: 0,
      }));
      const cancel = runWhenViewportHasHeight(viewport as HTMLElement, fill);
      observers.forEach((notify) => notify());
      expect(actions).toEqual([]);
      cancel?.();
      expect(observers.size).toBe(0);

      runWhenViewportHasHeight(viewport as HTMLElement, fill);
      viewport.clientHeight = 480;
      viewport.scrollHeight = scrollHeight;
      observers.forEach((notify) => notify());
      expect(actions).toEqual([expected]);
      expect(observers.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('empty projected history backfill', () => {
  it('loads older history past empty projected pages without height or window checks', () => {
    expect(decideAutoFillAction({
      visibleItemCount: 0,
      scrollHeight: 982,
      clientHeight: 754,
      windowAtTop: true,
      hasMoreMessages: true,
      isLoadingMore: false,
      attemptCount: 0,
    })).toBe('load-from-db');
    expect(decideAutoFillAction({
      visibleItemCount: 0,
      scrollHeight: 982,
      clientHeight: 754,
      windowAtTop: true,
      hasMoreMessages: true,
      isLoadingMore: true,
      attemptCount: 0,
    })).toBe('none');
    expect(decideAutoFillAction({
      visibleItemCount: 0,
      scrollHeight: 982,
      clientHeight: 754,
      windowAtTop: true,
      hasMoreMessages: true,
      isLoadingMore: false,
      attemptCount: MAX_AUTO_LOAD_ATTEMPTS,
    })).toBe('none');
    expect(decideAutoFillAction({
      visibleItemCount: 0,
      scrollHeight: 982,
      clientHeight: 754,
      windowAtTop: true,
      hasMoreMessages: false,
      isLoadingMore: false,
      attemptCount: 0,
    })).toBe('none');
    expect(decideUserIntentFillAction({
      visibleItemCount: 0,
      scrollTop: 0,
      scrollHeight: 982,
      clientHeight: 754,
      windowAtTop: true,
      hasMoreMessages: true,
      isLoadingMore: false,
    })).toBe('load-from-db');
  });
});

describe('shouldAutoLoadMoreHistory', () => {
  it('returns true when viewport not scrollable AND has more AND not loading AND under attempt limit', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(true);
  });

  it('returns false when viewport already scrollable (scrollH > clientH)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 22189,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('returns false when scrollH < clientH (defensive: should not happen in real DOM)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1300,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('treats scrollH = clientH + 1 as no-scroll (sub-pixel tolerance)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1355,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(true);
  });

  it('treats scrollH = clientH + 2 as scrollable (just past tolerance)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1356,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('returns false when DB has no more older messages', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: false,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('returns false when a load is already in flight', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: true,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('returns true at attemptCount = maxAttempts - 1 (one slot remaining)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS - 1,
      }),
    ).toBe(true);
  });

  it('returns false at attemptCount = maxAttempts (cutoff exact)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS,
      }),
    ).toBe(false);
  });

  it('returns false when attemptCount exceeds maxAttempts', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS + 10,
      }),
    ).toBe(false);
  });

  it('respects custom maxAttempts (e.g. tighter cap for debug)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 1,
        maxAttempts: 1,
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
        maxAttempts: 1,
      }),
    ).toBe(true);
  });

  it('returns false when scrollable AND loading (any single fail short-circuits)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 22189,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: true,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('returns false when no more history AND attempts exhausted (compound fail)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: false,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS,
      }),
    ).toBe(false);
  });

  it('short session with DB history (few render items, scrollH=clientH) → should fire', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(true);
  });

  it('long session (already scrollable) → must not fire', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 22189,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('short session without DB history (new session) → must not fire', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: false,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe(false);
  });

  it('after max fired loads still not scrollable → cutoff (degenerate session safety)', () => {
    expect(
      shouldAutoLoadMoreHistory({
        scrollHeight: 1354,
        clientHeight: 1354,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS,
      }),
    ).toBe(false);
  });
});

describe('shouldAutoExpandRenderWindow', () => {
  it('returns true when not scrollable AND render-window not at top of memory', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: false,
      }),
    ).toBe(true);
  });

  it('returns false when viewport already scrollable (scrollH > clientH)', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: false,
      }),
    ).toBe(false);
  });

  it('returns false when render-window already at top of memory (windowAtTop=y)', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
      }),
    ).toBe(false);
  });

  it('returns false when both: scrollable AND windowAtTop (no work to do)', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: true,
      }),
    ).toBe(false);
  });

  it('after one DB load (visible<total, windowAtTop=false) → expand needed (NOT another load)', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: false,
      }),
    ).toBe(true);
  });

  it('terminates when expanded enough to make scrollable', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1500,
        clientHeight: 1354,
        windowAtTop: false,
      }),
    ).toBe(false);
  });

  it('treats scrollH = clientH + 1 as no-scroll (sub-pixel tolerance)', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1355,
        clientHeight: 1354,
        windowAtTop: false,
      }),
    ).toBe(true);
  });

  it('treats scrollH = clientH + 2 as scrollable (just past tolerance)', () => {
    expect(
      shouldAutoExpandRenderWindow({
        scrollHeight: 1356,
        clientHeight: 1354,
        windowAtTop: false,
      }),
    ).toBe(false);
  });
});

describe('decideAutoFillAction (二段式编排)', () => {

  it("returns 'none' when viewport already scrollable", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('none');
  });

  it("returns 'none' when window covers all memory AND DB exhausted", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: false,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('none');
  });

  it("returns 'expand-window' when window not at top, even if hasMore + load-eligible", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('expand-window');
  });

  it("returns 'load-from-db' when window at top AND load-eligible", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('load-from-db');
  });

  it("returns 'expand-window' even at attempt cap when window not at top (Stage 1 has no cap)", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS,
      }),
    ).toBe('expand-window');
  });

  it("returns 'none' at attempt cap with windowAtTop (Stage 2 capped, no further work)", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: MAX_AUTO_LOAD_ATTEMPTS,
      }),
    ).toBe('none');
  });

  it("returns 'none' while a load is in flight even if window at top + hasMore", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: true,
        attemptCount: 0,
      }),
    ).toBe('none');
  });

  it("returns 'expand-window' even while loading if window not at top", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: true,
        attemptCount: 0,
      }),
    ).toBe('expand-window');
  });

  describe('two-stage trace replay (short session deadlock recovery)', () => {
    it('step 1 — initial state (all items visible) → load', () => {
      expect(
        decideAutoFillAction({
          scrollHeight: 1354,
          clientHeight: 1354,
          windowAtTop: true,
          hasMoreMessages: true,
          isLoadingMore: false,
          attemptCount: 1,
        }),
      ).toBe('load-from-db');
    });

    it('step 2 — after load 1 (visible items still cover total) → load', () => {
      expect(
        decideAutoFillAction({
          scrollHeight: 1354,
          clientHeight: 1354,
          windowAtTop: true,
          hasMoreMessages: true,
          isLoadingMore: false,
          attemptCount: 1,
        }),
      ).toBe('load-from-db');
    });

    it('step 3 — after load 2 (visibleItems < allItems) → expand (NOT load!)', () => {
      expect(
        decideAutoFillAction({
          scrollHeight: 1354,
          clientHeight: 1354,
          windowAtTop: false,
          hasMoreMessages: true,
          isLoadingMore: false,
          attemptCount: 2,
        }),
      ).toBe('expand-window');
    });

    it('step 4 — after expand (visibleItems === allItems again) → load', () => {
      expect(
        decideAutoFillAction({
          scrollHeight: 1354,
          clientHeight: 1354,
          windowAtTop: true,
          hasMoreMessages: true,
          isLoadingMore: false,
          attemptCount: 2,
        }),
      ).toBe('load-from-db');
    });

    it('terminal — scrollH grew past clientH → done', () => {
      expect(
        decideAutoFillAction({
          scrollHeight: 1500,
          clientHeight: 1354,
          windowAtTop: true,
          hasMoreMessages: true,
          isLoadingMore: false,
          attemptCount: 3,
        }),
      ).toBe('none');
    });
  });

  it("scrollH = clientH + 1 with windowAtTop=false → 'expand-window' (tolerance applies to Stage 1)", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1355,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('expand-window');
  });

  it("scrollH = clientH + 1 with windowAtTop=true → 'load-from-db' (tolerance applies to Stage 2)", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1355,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('load-from-db');
  });

  it("scrollH = clientH + 2 → 'none' (just past tolerance, treat as scrollable)", () => {
    expect(
      decideAutoFillAction({
        scrollHeight: 1356,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: false,
        attemptCount: 0,
      }),
    ).toBe('none');
  });

  it('NO_SCROLL_TOLERANCE_PX is 1 (matches sub-pixel rounding bound)', () => {
    expect(NO_SCROLL_TOLERANCE_PX).toBe(1);
  });

  it('MAX_AUTO_LOAD_ATTEMPTS is 5 (bounded automatic first-paint recovery)', () => {
    expect(MAX_AUTO_LOAD_ATTEMPTS).toBe(5);
  });
});

describe('decideUserIntentFillAction', () => {
  it("returns 'load-from-db' when user asks for older history after auto budget stopped", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
      }),
    ).toBe('load-from-db');
  });

  it("returns 'expand-window' before DB load when memory window still has older items", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: false,
      }),
    ).toBe('expand-window');
  });

  it("returns 'none' while a DB load is already in flight", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: true,
      }),
    ).toBe('none');
  });

  it("returns 'none' when there is no older DB history", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 1354,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: false,
        isLoadingMore: false,
      }),
    ).toBe('none');
  });

  it("returns 'none' when scrollable and the viewport is away from the top", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 500,
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
      }),
    ).toBe('none');
  });

  it("returns 'load-from-db' when scrollable but parked at the very top with more history", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: false,
      }),
    ).toBe('load-from-db');
  });

  it("returns 'expand-window' when scrollable and parked at top with unrendered items in memory", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: false,
        hasMoreMessages: true,
        isLoadingMore: false,
      }),
    ).toBe('expand-window');
  });

  it("returns 'none' when parked at top while a load is in flight", () => {
    expect(
      decideUserIntentFillAction({
        scrollTop: 0,
        scrollHeight: 22189,
        clientHeight: 1354,
        windowAtTop: true,
        hasMoreMessages: true,
        isLoadingMore: true,
      }),
    ).toBe('none');
  });

  it('treats scrollTop just inside / outside TOP_HISTORY_TRIGGER_PX as parked / not parked', () => {
    const base = {
      scrollHeight: 22189,
      clientHeight: 1354,
      windowAtTop: true,
      hasMoreMessages: true,
      isLoadingMore: false,
    };
    expect(
      decideUserIntentFillAction({ ...base, scrollTop: TOP_HISTORY_TRIGGER_PX - 1 }),
    ).toBe('load-from-db');
    expect(
      decideUserIntentFillAction({ ...base, scrollTop: TOP_HISTORY_TRIGGER_PX }),
    ).toBe('none');
  });

  it('TOP_HISTORY_TRIGGER_PX is 50 (matches handleScroll top-trigger threshold)', () => {
    expect(TOP_HISTORY_TRIGGER_PX).toBe(50);
  });
});
