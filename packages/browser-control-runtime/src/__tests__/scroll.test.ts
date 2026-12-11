import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { planDispatch } from '../runtime.js';
import { buildScrollFnSource, resolveScrollDelta, SCROLL_IN_PAGE_FN } from '../scroll.js';

interface FakeNode {
  nodeType: 1;
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  parentElement: FakeNode | null;
  style: { overflowX: string; overflowY: string; direction: 'ltr' | 'rtl' };
  scrollBy(options: { left: number; top: number }): void;
}

function node(scrollHeight: number, overflowY: string, parentElement: FakeNode | null = null): FakeNode {
  return {
    nodeType: 1, scrollLeft: 0, scrollTop: 0, scrollWidth: 100, scrollHeight, clientWidth: 100, clientHeight: 100,
    parentElement, style: { overflowX: 'visible', overflowY, direction: 'ltr' },
    scrollBy({ left, top }) {
      const maxX = this.scrollWidth - this.clientWidth;
      const rtl = this.style.direction === 'rtl';
      this.scrollLeft = Math.max(rtl ? -maxX : 0, Math.min(rtl ? 0 : maxX, this.scrollLeft + left));
      this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top));
    },
  };
}

function page(rootHeight: number) {
  const root = node(rootHeight, 'visible');
  const feed = node(5000, 'auto', root);
  const item = node(40, 'visible', feed);
  const context = {
    document: {
      scrollingElement: root, documentElement: root,
      querySelector: (selector: string) => (selector === '#feed-item' ? item : null),
      elementFromPoint: () => item,
    },
    getComputedStyle: (target: FakeNode) => target.style,
    innerWidth: 800, innerHeight: 600, item,
  };
  return { root, feed, item, context };
}

describe('browser scroll', () => {
  it.each([
    [{}, { direction: 'down', pixels: 600, deltaX: 0, deltaY: 600 }],
    [{ direction: 'up', pixels: 250 }, { direction: 'up', pixels: 250, deltaX: 0, deltaY: -250 }],
    [{ direction: 'left' }, { direction: 'left', pixels: 600, deltaX: -600, deltaY: 0 }],
    [{ deltaY: -80 }, { direction: 'up', pixels: 80, deltaX: 0, deltaY: -80 }],
    [{ deltaX: 1e9 }, { direction: 'right', pixels: 20000, deltaX: 20000, deltaY: 0 }],
  ])('resolves %j into a bounded delta', (input, expected) => {
    expect(resolveScrollDelta(input)).toEqual(expected);
  });

  it('scrolls the page when it can, otherwise the scrollable region under the viewport centre', () => {
    const tall = page(3000);
    expect(runInNewContext(`(${SCROLL_IN_PAGE_FN})(null, null, 0, 700)`, tall.context))
      .toMatchObject({ scrolled: true, target: 'page', scroll: { y: 700, movedY: 700, atTop: false } });
    expect(tall.feed.scrollTop).toBe(0);

    const app = page(100);
    expect(runInNewContext(`(${SCROLL_IN_PAGE_FN})(null, null, 0, 700)`, app.context))
      .toMatchObject({ scrolled: true, target: 'element', scroll: { y: 700, maxY: 4900, atBottom: false } });
    expect(app.feed.scrollTop).toBe(700);
  });

  it('scrolls the region that contains a referenced or selected element, and reports a missing selector', () => {
    const { feed, context } = page(3000);
    expect(runInNewContext(`(${SCROLL_IN_PAGE_FN})(item, null, 0, 300)`, context)).toMatchObject({ target: 'element', scroll: { y: 300 } });
    expect(runInNewContext(`(${SCROLL_IN_PAGE_FN})(null, "#feed-item", 0, -100)`, context)).toMatchObject({ target: 'element', scroll: { y: 200, movedY: -100 } });
    expect(feed.scrollTop).toBe(200);
    expect(() => runInNewContext(`(${SCROLL_IN_PAGE_FN})(null, "#gone", 0, 100)`, context)).toThrow('#gone');
  });

  it.each([
    ['page', 'ltr'], ['page', 'rtl'], ['element', 'ltr'], ['element', 'rtl'],
  ] as const)('reports physical horizontal edges for a %s with %s direction', (area, direction) => {
    const { root, feed, context } = page(3000);
    const target = area === 'page' ? root : feed;
    target.scrollWidth = 300;
    target.style.overflowX = 'auto';
    target.style.direction = direction;
    const rtl = direction === 'rtl';
    const inward = rtl ? -1 : 1;
    const element = area === 'page' ? 'null' : 'item';
    const scroll = (delta: number) => runInNewContext(
      `(${SCROLL_IN_PAGE_FN})(${element}, null, ${delta}, 0)`,
      context,
    );

    expect(scroll(-inward * 50)).toMatchObject({ target: area, scrolled: false,
      scroll: { x: 0, maxX: 200, movedX: 0, atLeft: !rtl, atRight: rtl } });
    expect(scroll(inward * 50)).toMatchObject({ scrolled: true,
      scroll: { x: inward * 50, movedX: inward * 50, atLeft: false, atRight: false } });
    expect(scroll(inward * 200)).toMatchObject({ scroll: { x: inward * 200, movedX: inward * 150, atLeft: rtl, atRight: !rtl } });
  });

  it('preserves selectors containing special characters without inserting them literally into generated code', () => {
    const { item, context } = page(3000);
    const selector = '[data-note="<样例>\u2028\u2029\\\\quoted\\\""]';
    const seen: string[] = [];
    context.document.querySelector = value => {
      seen.push(value);
      return item;
    };
    const plan = planDispatch({ action: 'act', targetId: 't1', request: { kind: 'scroll', selector, deltaY: 75 } });
    const { fn } = plan.body as { fn: string };
    expect(fn).not.toContain('<样例>');
    expect(fn).not.toMatch(/[\u2028\u2029]/u);
    expect(runInNewContext(`(${fn})()`, context)).toMatchObject({ target: 'element', scroll: { y: 75 } });
    expect(seen).toEqual([selector]);
  });

  it('turns non-finite deltas into no movement when constructing the scroll function', () => {
    const { context } = page(3000);
    const fn = buildScrollFnSource({ deltaX: Number.NaN, deltaY: Number.POSITIVE_INFINITY });
    expect(runInNewContext(`(${fn})()`, context)).toMatchObject({ scrolled: false, scroll: { x: 0, y: 0 } });
  });

  it('dispatches scroll on the dedicated browser as a fixed in-page function on the referenced element', () => {
    const plan = planDispatch({ action: 'act', targetId: 't1', request: { kind: 'scroll', direction: 'down', pixels: 450, ref: 'e7' } });
    expect(plan).toMatchObject({ method: 'POST', path: '/act', body: { kind: 'evaluate', ref: 'e7', targetId: 't1' } });
    const body = plan.body as { fn: string; selector?: unknown; direction?: unknown };
    expect(body).not.toHaveProperty('direction');
    const { feed, context } = page(3000);
    expect(runInNewContext(`(${body.fn})(item)`, context)).toMatchObject({ target: 'element', scroll: { y: 450 } });
    expect(feed.scrollTop).toBe(450);

    const bySelector = planDispatch({ action: 'act', targetId: 't1', request: { kind: 'scroll', deltaY: -50, selector: '#feed-item' } });
    expect(bySelector.body).not.toHaveProperty('ref');
    const fn = (bySelector.body as { fn: string }).fn;
    expect(runInNewContext(`(${fn})(undefined)`, context)).toMatchObject({ target: 'element', scroll: { y: 400 } });
  });
});
