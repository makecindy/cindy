// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { locateGroupMessage } from '../groupMessageLocate';

function timeline(top: number, height: number, continued = false) {
  const scroller = document.createElement('div');
  const row = document.createElement('div');
  row.dataset.botGroupMessageId = 'original';
  const overlay = document.createElement('div');
  overlay.dataset.groupLocateHighlight = '';
  overlay.hidden = true;
  const author = document.createElement('div');
  const bubble = document.createElement('div');
  const originalTop = () => 100 + top - scroller.scrollTop;
  let offset = 500;
  const write = vi.fn((value: number) => { offset = value; });
  Object.defineProperties(scroller, {
    scrollTop: { get: () => offset, set: write },
    clientHeight: { value: 400 },
    scrollHeight: { value: 2400 },
  });
  scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
  row.getBoundingClientRect = () => new DOMRect(30, originalTop() - 3, 540, height + 18);
  const geometry = (part: HTMLElement, start: number, h: number) => {
    part.dataset.groupLocatePart = '';
    part.style.visibility = 'visible';
    part.getBoundingClientRect = () => new DOMRect(50, originalTop() + start, 330, h);
    part.getClientRects = () => [part.getBoundingClientRect()] as unknown as DOMRectList;
  };
  if (!continued) { geometry(author, 0, 20); row.append(author); }
  geometry(bubble, continued ? 0 : 24, height - (continued ? 0 : 24));
  row.append(overlay, bubble);
  scroller.append(row);
  document.body.append(scroller);
  return { scroller, row, overlay, bubble, write };
}

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('personal mention nearest-edge location', () => {
  it.each([
    ['fully visible', 600, 80, 500],
    ['top clipped', 470, 80, 470],
    ['bottom clipped', 850, 90, 540],
    ['offscreen above', 100, 80, 100],
    ['offscreen below', 1200, 80, 880],
    ['oversized spanning viewport', 400, 600, 500],
    ['oversized above', 0, 450, 50],
    ['oversized below', 1000, 600, 1000],
  ] as const)('reveals %s without adding space or scrolling when the shadow expires', (_case, top, height, expected) => {
    vi.useFakeTimers();
    const { scroller, row, overlay, write } = timeline(top, height);
    expect(locateGroupMessage(scroller, row)).toBe(true);
    expect(scroller.scrollTop).toBe(expected);
    expect(write.mock.calls).toEqual(expected === 500 ? [] : [[expected]]);
    expect(overlay.hidden).toBe(false);
    expect(overlay.style.top).toBe('-1px');
    expect(overlay.style.height).toBe(`${height + 8}px`);
    expect(scroller.childElementCount).toBe(1);
    expect(row.childElementCount).toBe(3);
    const y = row.getBoundingClientRect().top;
    vi.advanceTimersByTime(2001);
    expect(overlay.hidden).toBe(true);
    expect(scroller.scrollTop).toBe(expected);
    expect(row.getBoundingClientRect().top).toBe(y);
    expect(scroller.scrollHeight).toBe(2400);
    expect(write.mock.calls).toEqual(expected === 500 ? [] : [[expected]]);
  });

  it('uses only the original bubble for a continued author and leaves user scroll alone', () => {
    vi.useFakeTimers();
    const { scroller, row, bubble, overlay, write } = timeline(850, 80, true);
    expect(locateGroupMessage(scroller, bubble)).toBe(true);
    expect(overlay.style.height).toBe('88px');
    expect(row.childElementCount).toBe(2);
    scroller.dispatchEvent(new Event('wheel'));
    scroller.scrollTop = 450;
    vi.advanceTimersByTime(2001);
    expect(write.mock.calls).toEqual([[530], [450]]);
    expect(overlay.hidden).toBe(true);
  });

  it('rejects an unavailable original without moving or painting it', () => {
    vi.useFakeTimers();
    const { scroller, row, bubble, overlay, write } = timeline(100, 80);
    row.replaceChildren(overlay, bubble);
    row.getBoundingClientRect = bubble.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    expect(locateGroupMessage(scroller, row)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(overlay.hidden).toBe(true);
  });

  it('centers non-mention targets with the same unified overlay and falls back to scrollIntoView when unmeasured', () => {
    vi.useFakeTimers();
    const { scroller, row, overlay, write } = timeline(1200, 80);
    expect(locateGroupMessage(scroller, row, { align: 'center' })).toBe(true);
    expect(scroller.scrollTop).toBe(1040);
    expect(write.mock.calls).toEqual([[1040]]);
    expect(overlay.hidden).toBe(false);
    expect(overlay.style.top).toBe('-1px');
    expect(overlay.style.height).toBe('88px');
    vi.advanceTimersByTime(2001);
    expect(overlay.hidden).toBe(true);

    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
    const unmeasuredScroller = document.createElement('div');
    const unmeasuredRow = document.createElement('div');
    unmeasuredRow.dataset.botGroupMessageId = 'reply';
    const unmeasuredOverlay = document.createElement('div');
    unmeasuredOverlay.dataset.groupLocateHighlight = '';
    unmeasuredOverlay.hidden = true;
    const article = document.createElement('article');
    article.scrollIntoView = vi.fn();
    unmeasuredRow.append(unmeasuredOverlay, article);
    unmeasuredScroller.append(unmeasuredRow);
    document.body.append(unmeasuredScroller);
    expect(locateGroupMessage(unmeasuredScroller, article, { align: 'center' })).toBe(true);
    expect(unmeasuredOverlay.hidden).toBe(false);
    expect(article.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    vi.unstubAllGlobals();
  });

  describe('while the layout settles', () => {
    function settle(isFollowing?: () => boolean) {
      vi.useFakeTimers();
      let resized = () => {};
      const disconnect = vi.fn();
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback: () => void) { resized = callback; }
        observe() {}
        disconnect() { disconnect(); }
      });
      const view = timeline(1200, 80);
      expect(locateGroupMessage(view.scroller, view.row, { align: 'center', isFollowing })).toBe(true);
      expect(view.scroller.scrollTop).toBe(1040);
      vi.advanceTimersByTime(300);
      const grow = (by: number) => {
        view.row.querySelectorAll<HTMLElement>('[data-group-locate-part]').forEach(part => {
          const before = part.getBoundingClientRect.bind(part);
          part.getBoundingClientRect = () => { const box = before(); return new DOMRect(box.x, box.y + by, box.width, box.height); };
        });
        resized();
      };
      return { ...view, grow, disconnect };
    }
    afterEach(() => { vi.unstubAllGlobals(); });

    it('keeps the target centered after the first frames and lets go with the highlight', () => {
      const { scroller, grow, disconnect } = settle();
      grow(300);
      expect(scroller.scrollTop).toBe(1340);
      vi.advanceTimersByTime(2001);
      expect(disconnect).toHaveBeenCalled();
    });

    it('settles again after the virtual list writes its own offset in the same frame', () => {
      const { scroller, grow } = settle();
      grow(300);
      scroller.scrollTop = 1100;
      vi.advanceTimersByTime(20);
      expect(scroller.scrollTop).toBe(1340);
    });

    it.each([
      ['wheel', () => new Event('wheel')],
      ['pointer or scrollbar', () => new Event('pointerdown')],
      ['scroll key', () => new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })],
    ])('stops on %s input', (_name, event) => {
      const { scroller, grow } = settle();
      scroller.dispatchEvent(event());
      grow(300);
      expect(scroller.scrollTop).toBe(1040);
    });

    it('ignores arrow keys typed into the composer', () => {
      const { scroller, grow } = settle();
      const draft = document.createElement('textarea');
      document.body.append(draft);
      draft.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      grow(300);
      expect(scroller.scrollTop).toBe(1340);
    });

    it('stops the initial correction frames when a jump to the latest reply starts', () => {
      vi.useFakeTimers();
      let following = false;
      const { scroller, row, overlay, write } = timeline(1200, 80);
      expect(locateGroupMessage(scroller, row, { align: 'center', isFollowing: () => following })).toBe(true);
      expect(scroller.scrollTop).toBe(1040);
      vi.advanceTimersByTime(20);
      following = true;
      scroller.scrollTop = 1042;
      write.mockClear();
      vi.advanceTimersByTime(20);
      following = false;
      vi.advanceTimersByTime(200);
      expect(write).not.toHaveBeenCalled();
      expect(scroller.scrollTop).toBe(1042);
      expect(overlay.hidden).toBe(false);
    });

    it('yields to bottom following', () => {
      const { scroller, grow } = settle(() => true);
      grow(300);
      expect(scroller.scrollTop).toBe(1040);
    });
  });
});
