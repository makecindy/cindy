/** @vitest-environment jsdom */
import { act, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageViewport, type MessageViewportApi } from '../components/chat/MessageViewport';
import { StreamFadeSpan, StreamFadeListItem } from '../components/chat/StreamFadeSpan';
import { createWordFadeState } from '../components/chat/rehypeStreamWordFade';
import { acquirePageTextAccess, isPageTextAccessActive } from '../lib/pageTextAccess';

let host: HTMLDivElement;
let root: Root;
let frames: Map<number, FrameRequestCallback>;
let sequence: number;
let viewportHeight: number;
let headerHeight: number;
let scrollWrites: number[];
let viewportRenders: number;
// jsdom does not clamp scrollTop like a browser; mocked scrollTop lives here.
const tops = new WeakMap<HTMLElement, number>();
let rowMeasurements: number;
let parentRenders: number;
let notifyResize: () => void;
let syncViewport: () => void;
let reconcileViewport: () => void;
let getViewportTopRow: () => HTMLElement | null;
let setFollowing: (value: boolean) => void;
const entries = Array.from({ length: 80 }, (_, index) => ({ key: String(index), retain: index === 79 }));
const rectangle = (top: number, height: number) => ({ top, bottom: top + height, height, width: 800,
  left: 0, right: 800, x: 0, y: top, toJSON() {} }) as DOMRect;
function Fixture({ disabled = false, restore = false, restoreOffset, onProgrammaticScroll, runProgrammaticScroll, fade = false }: {
  disabled?: boolean; restore?: boolean; restoreOffset?: number; onProgrammaticScroll?: () => void; runProgrammaticScroll?: (write: () => void) => void; fade?: boolean;
}) {
  parentRenders++;
  const fadeState = useRef(createWordFadeState());
  const scrollRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(!restore);
  const apiRef = useRef<MessageViewportApi>(null);
  useLayoutEffect(() => { apiRef.current?.connect(); });
  useLayoutEffect(() => {
    if (restoreOffset !== undefined) scrollRef.current!.scrollTop = 40 * 180 + restoreOffset;
  }, [restoreOffset]);
  setFollowing = value => { followRef.current = value; };
  return <div ref={scrollRef} data-scroll="" onWheel={() => { followRef.current = false; }}>
    <MessageViewport apiRef={apiRef} options={{ entries, scrollRef, itemsRef, followRef, disabled, onProgrammaticScroll, runProgrammaticScroll,
      initialAnchor: restore ? '40' : undefined,
      initialHeights: restore ? Object.fromEntries(entries.map(entry => [entry.key, 180])) : undefined,
    }}>{viewport => {
      viewportRenders++;
      syncViewport = () => apiRef.current!.syncViewport();
      reconcileViewport = () => apiRef.current!.reconcileViewport();
      getViewportTopRow = () => apiRef.current!.getViewportTopRow();
      return <div ref={itemsRef}>{entries.map(entry => viewport.shouldMount(entry)
      ? <div key={entry.key} data-render-item-key={entry.key}><button>Row {entry.key}</button>{fade && <ul><StreamFadeListItem
          wordFadeState={fadeState.current} data-stream-marker
          node={{ type: 'element', tagName: 'li', properties: { dataWfKey: entry.key }, children: [] }}>
          <StreamFadeSpan wordFadeState={fadeState.current} className="stream-word"
            node={{ type: 'element', tagName: 'span', properties: { dataWfKey: entry.key }, children: [] }}>
            Streaming word
          </StreamFadeSpan>
        </StreamFadeListItem></ul>}</div>
      : <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
        style={{ height: viewport.placeholderHeight(entry.key) }} />)}</div>;
    }}</MessageViewport></div>;
}
async function flushFrames() {
  for (let i = 0; i < 5 && frames.size; i++) {
    const pending = [...frames.values()]; frames.clear();
    await act(async () => { pending.forEach(callback => callback(i * 16)); });
  }
}
const scroller = () => host.querySelector<HTMLElement>('[data-scroll]')!;
const row = (key: number) => host.querySelector<HTMLElement>(`[data-render-item-key="${key}"]`)!;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  frames = new Map(); sequence = 0; viewportHeight = 600; headerHeight = 0; scrollWrites = []; rowMeasurements = 0; parentRenders = 0; viewportRenders = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notifyResize = callback; }
    observe() {} unobserve() {} disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('data-render-item-key')) {
      rowMeasurements++;
      let top = headerHeight;
      for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
        if (sibling === this) break;
        top += Number.parseFloat(sibling.style.height) || 180;
      }
      return rectangle(top - scroller().scrollTop, Number.parseFloat(this.style.height) || 180);
    }
    return rectangle(0, viewportHeight);
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewportHeight);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
      .reduce((sum, row) => sum + (Number.parseFloat(row.style.height) || 180), headerHeight);
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return tops.get(this) || 0; });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) {
    scrollWrites.push(value);
    tops.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)));
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.getSelection()?.removeAllRanges();
  host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
describe('message viewport content virtualization', () => {
  // #12504: ordinary commits and clicks caused synchronous browser layout.
  // Count the browser API calls at the real viewport boundary in jsdom.
  it('reuses the mounted window on an unchanged commit without reading layout', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get');
    height.mockClear();
    await act(async () => root.render(<Fixture restore />));
    expect(height).not.toHaveBeenCalled();
    expect(row(40).querySelector('button')).not.toBeNull();
  });

  it('does not query native selection on an ordinary pointer or focus change', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture restore />));
    const selection = vi.spyOn(document, 'getSelection');
    await act(async () => {
      row(40).dispatchEvent(new Event('pointerdown', { bubbles: true }));
      row(40).dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.runOnlyPendingTimers();
    });
    expect(selection).not.toHaveBeenCalled();
  });
  // A thread root lives before items and can resize without any row mutation.
  // Keep scrollTop fixed to model reading after a header layout change.
  it.each([{ height: 0, anchor: 42 }, { height: 720, anchor: 38 }])(
    'refreshes the reading anchor when the preceding header becomes $height pixels tall', async ({ height, anchor }) => {
      headerHeight = 360;
      await act(async () => root.render(<Fixture restore />));
      await flushFrames();
      expect(getViewportTopRow()).toBe(row(40));
      headerHeight = height;
      expect(getViewportTopRow()).toBe(row(anchor));
    },
  );

  // Regression: reading-position snapshots scanned the entire expanded history
  // on every wheel frame despite virtualization already owning a geometry index.
  // Unit layout fixture checks both the actual anchor and the DOM-read budget;
  // browser scrolling/performance is covered by the transcript-scroll UI page.
  it('finds the reading anchor without measuring preceding history on each scroll', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    rowMeasurements = 0;
    for (let index = 0; index < 10; index++) {
      scroller().scrollTop = 40 * 180 + index;
      expect(getViewportTopRow()).toBe(row(40));
    }
    // One origin-row read per query, independent of preceding history length.
    expect(rowMeasurements).toBeLessThanOrEqual(10);
  });

  it('refreshes an anchor after a synchronous row resize before observer delivery', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const previous = row(39);
    previous.style.height = '540px';
    // takeRecords must see the pending mutation in this same task. The reading
    // position now intersects row 39, even before ResizeObserver has fired.
    expect(getViewportTopRow()).toBe(previous);
    await flushFrames();
  });

  it.each(['observer', 'synchronous scroll'] as const)('does not remeasure rows for completed fades via %s', async delivery => {
    await act(async () => root.render(<Fixture restore fade />));
    await flushFrames();
    const visible = row(40);
    const top = visible.getBoundingClientRect().top;
    rowMeasurements = 0;
    await act(async () => {
      for (const [selector, name] of [['span', 'stream-word-in'], ['li', 'stream-marker-in']]) {
        const event = new Event('webkitAnimationEnd', { bubbles: true });
        Object.defineProperty(event, 'animationName', { value: name });
        visible.querySelector(selector)!.dispatchEvent(event);
      }
      if (delivery === 'synchronous scroll') syncViewport();
    });
    await flushFrames();
    expect(visible.querySelector('.stream-word')).toBeNull();
    expect(visible.querySelector('[data-stream-marker]')).toBeNull();
    expect(rowMeasurements).toBe(0);
    expect(visible.getBoundingClientRect().top).toBe(top);
    // A real size change in the same row must still invalidate geometry.
    rowMeasurements = 0;
    await act(async () => { visible.style.height = '360px'; });
    await flushFrames();
    expect(rowMeasurements).toBeGreaterThan(0);
    expect(visible.getBoundingClientRect().height).toBe(360);
  });
  it('still measures a class change batched with fade completion', async () => {
    await act(async () => root.render(<Fixture restore fade />));
    await flushFrames();
    rowMeasurements = 0;
    await act(async () => {
      const word = row(40).querySelector('span')!;
      word.classList.remove('stream-word');
      word.classList.add('text-xl');
    });
    await flushFrames();
    expect(rowMeasurements).toBeGreaterThan(0);
  });

  it('initializes before the owner restores a precise reading offset', async () => {
    await act(async () => root.render(<Fixture restore restoreOffset={97} />));
    await flushFrames();
    expect(row(40).getBoundingClientRect().top).toBe(-97);
    await act(async () => root.render(<Fixture restore restoreOffset={97} />));
    await flushFrames();
    expect(row(40).getBoundingClientRect().top).toBe(-97);
  });
  it('changes the mounted range without rerendering the owning thread or measuring every row', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const before = parentRenders;
    rowMeasurements = 0;
    await act(async () => { scroller().scrollTop = 1800; syncViewport(); });
    await flushFrames();
    expect(row(10).querySelector('button')).not.toBeNull();
    expect(row(40).hasAttribute('data-message-placeholder')).toBe(true);
    expect(parentRenders).toBe(before);
    expect(rowMeasurements).toBeLessThan(entries.length);
  });
  it('reuses the measured interval for small scrolls without reading every row again', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const mountedBefore = host.querySelectorAll('button').length;
    rowMeasurements = 0;
    await act(async () => {
      scroller().scrollTop += 16;
      syncViewport();
      scroller().dispatchEvent(new Event('scroll'));
    });
    expect(rowMeasurements).toBe(0);
    expect(host.querySelectorAll('button').length).toBe(mountedBefore);
    expect(row(40).querySelector('button')).not.toBeNull();
  });

  it('coalesces the scroll event following an already committed script jump', async () => {
    await act(async () => root.render(<Fixture restore />));
    await act(async () => { scroller().scrollTop = 1800; syncViewport(); });
    await flushFrames();
    expect(row(10).querySelector('button')).not.toBeNull();
    rowMeasurements = 0;
    await act(async () => {
      scroller().dispatchEvent(new Event('scroll'));
      syncViewport();
      reconcileViewport();
    });
    expect(rowMeasurements).toBe(0);
  });

  it('does not repeat a committed measurement when resize delivery catches up', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    await act(async () => { scroller().scrollTop = 1800; syncViewport(); });
    await flushFrames();
    rowMeasurements = 0;
    await act(async () => notifyResize());
    await flushFrames();
    expect(rowMeasurements).toBe(0);
  });

  it('invalidates the interval when nested rows redistribute height without changing the total', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const total = scroller().scrollHeight;
    rowMeasurements = 0;
    await act(async () => {
      row(39).style.height = '270px';
      row(40).style.height = '90px';
      expect(scroller().scrollHeight).toBe(total);
      // Before MutationObserver delivery: synchronous navigation must also see it.
      syncViewport();
    });
    await flushFrames();
    expect(rowMeasurements).toBeGreaterThan(0);
    expect(row(39).querySelector('button')).not.toBeNull();
    expect(row(40).querySelector('button')).not.toBeNull();
  });

  it('invalidates an unchanged scroll position when the viewport grows', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    expect(row(48).querySelector('button')).toBeNull();
    await act(async () => { viewportHeight = 1600; syncViewport(); });
    await flushFrames();
    expect(row(48).querySelector('button')).not.toBeNull();
  });

  it('exposes every loaded body immediately when accessibility support is already enabled', async () => {
    vi.stubGlobal('electronAPI', { accessibilitySupport: { getSync: () => true, onChanged: () => () => {} } });
    await act(async () => root.render(<Fixture restore />));
    expect(host.querySelectorAll('button').length).toBe(80);
    expect(host.querySelectorAll('[data-message-placeholder]').length).toBe(0);
  });

  it('handles accessibility changes after subscription without changing logical rows or the reading anchor', async () => {
    let notify: (enabled: boolean) => void = () => {};
    const unsubscribe = vi.fn();
    vi.stubGlobal('electronAPI', { accessibilitySupport: {
      getSync: () => false,
      onChanged: (callback: typeof notify) => { notify = callback; return unsubscribe; },
    } });
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const before = row(40).getBoundingClientRect().top;
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
    await act(async () => notify(true));
    expect(host.querySelectorAll('button').length).toBe(80);
    expect(row(40).getBoundingClientRect().top).toBe(before);
    await act(async () => notify(false));
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
    expect(row(40).getBoundingClientRect().top).toBe(before);
    expect(host.querySelectorAll('[data-render-item-key]').length).toBe(80);
    await act(async () => root.render(null));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('exposes only the logical window for page text consumers and restores virtualization on release', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const before = row(40).getBoundingClientRect().top;
    let release = () => {};
    let releaseSecond = () => {};
    try {
      await act(async () => { release = acquirePageTextAccess(); releaseSecond = acquirePageTextAccess(); });
      expect(host.querySelectorAll('button').length).toBe(80);
      expect(row(40).getBoundingClientRect().top).toBe(before);
      await act(async () => { release(); release(); });
      expect(isPageTextAccessActive()).toBe(true);
      expect(host.querySelectorAll('button').length).toBe(80);
      await act(async () => releaseSecond());
      expect(isPageTextAccessActive()).toBe(false);
      expect(host.querySelectorAll('button').length).toBeLessThan(20);
      expect(row(40).getBoundingClientRect().top).toBe(before);
      expect(host.querySelectorAll('[data-render-item-key]').length).toBe(80);
    } finally { await act(async () => { release(); releaseSecond(); }); }
  });
  it.each([{ ctrlKey: true }, { metaKey: true }])('exposes page text before native select-all with BODY focused: %j', async modifiers => {
    // jsdom does not perform native select-all. Inspect the keydown commit
    // before the later settlement task checks the browser's resulting selection.
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture />));
    await flushFrames();
    expect(document.activeElement).toBe(document.body);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'a', bubbles: true, ...modifiers,
    })));
    expect(host.querySelectorAll('button').length).toBe(80);
    expect(scroller().scrollHeight - scroller().scrollTop - viewportHeight).toBe(0);
    await act(async () => vi.runOnlyPendingTimers());
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  it.each(['input', 'textarea'])('leaves select-all in an editable %s alone', async tag => {
    await act(async () => root.render(<Fixture />));
    await flushFrames();
    const input = host.appendChild(document.createElement(tag));
    input.focus();
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })));
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  // BWG3 regression (unit): Tab must reach virtual controls in either direction
  // without synchronously mounting every row. Earlier tests required 80 mounts.
  it.each([false, true])('reveals only the next Tab destination (reverse: %s), then releases on exit', async shiftKey => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture restore />));
    const outside = document.createElement('input');
    if (shiftKey) host.append(outside); else host.prepend(outside);
    outside.focus();
    expect(row(0).querySelector('button')).toBeNull();
    await act(async () => {
      outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }));
      // jsdom does not move native focus: inspect the destination before
      // emulating the browser, then traverse into the next virtual row.
      const first = shiftKey ? 79 : 0;
      expect(row(first).querySelector('button')).not.toBeNull();
      row(first).querySelector('button')!.focus();
      row(first).querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }));
      const second = shiftKey ? 78 : 1;
      expect(row(second).querySelector('button')).not.toBeNull();
      row(second).querySelector('button')!.focus();
      vi.runOnlyPendingTimers();
    });
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
    await act(async () => { outside.focus(); vi.runOnlyPendingTimers(); });
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
    // The row that was actually used keeps its state; untouched rows can unmount.
    expect(row(shiftKey ? 78 : 1).querySelector('button')).not.toBeNull();
    expect(row(shiftKey ? 1 : 78).hasAttribute('data-message-placeholder')).toBe(true);
  });
  it('does not expand messages for a Tab between unrelated controls', async () => {
    await act(async () => root.render(<Fixture restore />));
    const first = document.createElement('input');
    const second = document.createElement('input');
    host.append(first, second);
    first.focus();
    const before = host.querySelectorAll('button').length;
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => first.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(host.querySelectorAll('button').length).toBe(before);
    expect(row(0).querySelector('button')).toBeNull();
  });
  it('releases a prevented external Tab that leaves focus outside the messages', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture restore />));
    const outside = host.appendChild(document.createElement('input'));
    outside.focus();
    outside.addEventListener('keydown', event => event.preventDefault());
    await act(async () => outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })));
    await act(async () => vi.runOnlyPendingTimers());
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  it('releases select-all on selection collapse without moving the reading anchor', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture restore />));
    const before = row(40).getBoundingClientRect().top;
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
      const range = document.createRange(); range.selectNodeContents(scroller());
      document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      vi.runOnlyPendingTimers();
    });
    expect(host.querySelectorAll('button')).toHaveLength(80);
    await act(async () => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')); });
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
    expect(row(40).getBoundingClientRect().top).toBe(before);
  });
  it('preserves selections starting outside the stream and releases when they move outside', async () => {
    await act(async () => root.render(<Fixture restore />));
    const outside = document.createElement('span'); outside.textContent = 'Outside'; host.prepend(outside);
    await act(async () => {
      const range = document.createRange(); range.setStart(outside.firstChild!, 0); range.setEndAfter(row(40));
      document.getSelection()!.addRange(range); document.dispatchEvent(new Event('selectionchange'));
    });
    expect(host.querySelectorAll('button')).toHaveLength(80);
    await act(async () => {
      const range = document.createRange(); range.selectNodeContents(outside);
      document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  it('keeps just the selected rows available across scrolling without rereading on pointer or focus', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture restore />));
    const outside = host.appendChild(document.createElement('button'));
    const selection = document.getSelection()!;
    await act(async () => {
      const range = document.createRange();
      range.setStart(row(40).querySelector('button')!.firstChild!, 0);
      range.setEndAfter(row(42).querySelector('button')!);
      selection.addRange(range);
      vi.runOnlyPendingTimers();
    });
    expect(scroller().querySelectorAll('button').length).toBeLessThan(20);
    await act(async () => {
      scroller().scrollTop = 0;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(row(0).querySelector('button')).not.toBeNull();
    expect(selection.toString()).toBe('Row 40Row 41Row 42');
    const readSelection = vi.spyOn(document, 'getSelection');
    await act(async () => {
      outside.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      // jsdom collapses the selection when focus() is called, unlike a
      // Chromium focus change that leaves the page selection intact.
      outside.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.runOnlyPendingTimers();
    });
    // #12504: selection getters can synchronously flush Chromium layout.
    expect(readSelection).not.toHaveBeenCalled();
    expect(scroller().querySelectorAll('button').length).toBeLessThan(20);
    await act(async () => {
      selection.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      vi.runOnlyPendingTimers();
    });
    await flushFrames();
    expect(row(40).querySelector('button')).toBeNull();
    expect(scroller().querySelectorAll('button').length).toBeLessThan(20);
  });
  it('keeps page-text access active when a selection ends, then releases independently', async () => {
    await act(async () => root.render(<Fixture restore />));
    let release = () => {};
    try {
      await act(async () => { release = acquirePageTextAccess(); });
      await act(async () => document.dispatchEvent(new Event('selectionchange')));
      expect(host.querySelectorAll('button')).toHaveLength(80);
      await act(async () => release());
      expect(host.querySelectorAll('button').length).toBeLessThan(20);
    } finally { await act(async () => release()); }
  });
  it('mounts the bottom viewport and preserves full row geometry on first paint', async () => {
    await act(async () => root.render(<Fixture />));
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
    expect(row(79).querySelector('button')).not.toBeNull();
    expect(scroller().scrollHeight - scroller().scrollTop - 600).toBeLessThan(1);
  });
  it('mounts rows reached by a large scroll and remembers heights when they leave', async () => {
    await act(async () => root.render(<Fixture />));
    await act(async () => { scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true })); scroller().scrollTop = 0; scroller().dispatchEvent(new Event('scroll')); });
    // The destination must be mounted by this frame's rAF callbacks, which run
    // before this frame paints. Otherwise fast wheel/scrollbar input can paint
    // a viewport of placeholders.
    await flushFrames();
    expect(row(0).querySelector('button')).not.toBeNull();
    expect(scroller().scrollTop).toBe(0);
    expect(row(77).hasAttribute('data-message-placeholder')).toBe(true);
    expect(row(77).style.height).toBe('180px');
    expect(row(79).querySelector('button')).not.toBeNull();
  });
  it('starts around a restored reading anchor with remembered row heights', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    expect(row(40).querySelector('button')).not.toBeNull();
    expect(row(40).getBoundingClientRect().top).toBe(0);
    expect(row(0).style.height).toBe('180px');
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  it('commits a programmatic jump in the same frame before paint', async () => {
    await act(async () => root.render(<Fixture restore />));
    await act(async () => {
      scroller().scrollTop = 1800;
      syncViewport();
    });
    // The window commits once, in the pending frame callback before paint;
    // a scroll event arriving later describes an already mounted destination.
    await flushFrames();
    expect(row(10).querySelector('button')).not.toBeNull();
    expect(row(10).getBoundingClientRect().top).toBe(0);
  });
  it('coalesces a burst of scroll and resize signals into one window commit', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const rendersBefore = viewportRenders;
    await act(async () => {
      // Move between scroll events without a programmatic write (tops mocks
      // the native position), the way several scroll events can arrive before
      // one frame renders.
      tops.set(scroller(), 3600);
      scroller().dispatchEvent(new Event('scroll'));
      tops.set(scroller(), 0);
      scroller().dispatchEvent(new Event('scroll'));
      tops.set(scroller(), 1800);
      scroller().dispatchEvent(new Event('scroll'));
      viewportHeight = 1600;
      notifyResize();
    });
    await flushFrames();
    // Scroll dispatches before this frame's rAF callbacks, so the burst must
    // settle in a single window render before paint, not one forced commit per event.
    expect(viewportRenders - rendersBefore).toBe(1);
    expect(row(10).querySelector('button')).not.toBeNull();
    expect(row(48).querySelector('button')).toBeNull();
  });
  it('mounts a direct animation-frame write at its microtask checkpoint without a scroll event', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    expect(row(10).querySelector('button')).toBeNull();
    await act(async () => {
      requestAnimationFrame(() => { scroller().scrollTop = 1800; });
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback(16));
      await new Promise<void>(resolve => queueMicrotask(resolve));
      // No scroll event or next animation frame has been delivered.
      expect(row(10).querySelector('button')).not.toBeNull();
      expect(row(10).getBoundingClientRect().top).toBe(0);
    });
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  it('lets a new tail-follow intent supersede a queued reading anchor', async () => {
    await act(async () => root.render(<Fixture restore />));
    await act(async () => {
      scroller().scrollTop = 1800;
      reconcileViewport();
      setFollowing(true);
      scroller().scrollTop = scroller().scrollHeight;
    });
    expect(scroller().scrollHeight - scroller().scrollTop - viewportHeight).toBe(0);
    expect(row(78).querySelector('button')).not.toBeNull();
  });
  it('preserves a script jump away from the tail before scroll can clear the old follow flag', async () => {
    await act(async () => root.render(<Fixture />));
    await flushFrames();
    await act(async () => {
      scroller().scrollTop = 0;
      await new Promise<void>(resolve => queueMicrotask(resolve));
      expect(scroller().scrollTop).toBe(0);
      expect(row(0).querySelector('button')).not.toBeNull();
    });
    expect(host.querySelectorAll('button').length).toBeLessThan(20);
  });
  it('updates the owner before DOM observers can compensate toward a stale reading position', async () => {
    let savedTop = 40 * 180;
    const observeScroll = vi.fn(() => { savedTop = scroller().scrollTop; });
    await act(async () => root.render(<Fixture restore onProgrammaticScroll={observeScroll} />));
    await flushFrames();
    // Model the owner's existing content-height compensator: a DOM replacement
    // restores its last known reading point unless a scroll updated that point.
    const compensator = new MutationObserver(() => {
      if (scroller().scrollTop !== savedTop) scroller().scrollTop = savedTop;
    });
    compensator.observe(scroller(), { childList: true, subtree: true });
    try {
      await act(async () => {
        scroller().scrollTop = 1800;
        await new Promise<void>(resolve => queueMicrotask(resolve));
      });
      expect(observeScroll).toHaveBeenCalled();
      expect(scroller().scrollTop).toBe(1800);
      expect(row(10).querySelector('button')).not.toBeNull();
    } finally { compensator.disconnect(); }
  });
  it('does not rewrite an already aligned position when the mounted range changes', async () => {
    await act(async () => root.render(<Fixture restore />));
    await act(async () => {
      scroller().scrollTop = 1800;
      scrollWrites.length = 0;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(row(10).querySelector('button')).not.toBeNull();
    expect(scrollWrites).toEqual([]);
  });
  it('compensates the first scroll even when the initial mounted range already fits', async () => {
    viewportHeight = 1100;
    await act(async () => root.render(<Fixture />));
    expect(host.querySelectorAll('button').length).toBe(10);
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      scroller().scrollTop = 50 * 240 + 30;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(row(50).querySelector('button')).not.toBeNull();
    expect(row(50).getBoundingClientRect().top).toBe(-30);
  });
  it('retains an interacted row after scrolling away', async () => {
    await act(async () => root.render(<Fixture />));
    await act(async () => row(77).querySelector('button')!.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    await act(async () => { scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true })); scroller().scrollTop = 0; scroller().dispatchEvent(new Event('scroll')); });
    await flushFrames();
    expect(row(77).querySelector('button')).not.toBeNull();
  });
  it('exposes loaded rows for sharing and keyboard selection', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture disabled />));
    expect(host.querySelectorAll('button').length).toBe(80);
    await act(async () => root.render(<Fixture />));
    await act(async () => scroller().dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })));
    expect(host.querySelectorAll('button').length).toBe(80);
  });

  // Unit regression: content growing at the tail while following must keep
  // pinning through runProgrammaticScroll and never invoke onProgrammaticScroll
  // (which routes into MessageStream.handleScroll and would falsely unpin).
  it('keeps pinning on tail growth without firing onProgrammaticScroll', async () => {
    const observeScroll = vi.fn();
    const guardedWrites: number[] = [];
    const runProgrammaticScroll = vi.fn((write: () => void) => {
      write();
      guardedWrites.push(scroller().scrollTop);
    });
    await act(async () => root.render(
      <Fixture onProgrammaticScroll={observeScroll} runProgrammaticScroll={runProgrammaticScroll} />,
    ));
    await flushFrames();
    observeScroll.mockClear();
    runProgrammaticScroll.mockClear();
    guardedWrites.length = 0;

    // Grow row 77 by 1400px (beyond viewport + overscan) before the owner's
    // ResizeObserver pins, pushing row 78 out of overscan so reconcile commits
    // a new mounted window while followRef is still true.
    await act(async () => {
      row(77).style.height = '1580px';
      notifyResize();
    });
    await flushFrames();
    await act(async () => { await new Promise<void>(resolve => queueMicrotask(resolve)); });

    expect(scroller().scrollHeight - scroller().scrollTop - viewportHeight).toBe(0);
    expect(runProgrammaticScroll).toHaveBeenCalled();
    expect(observeScroll).not.toHaveBeenCalled();
  });

  // Unit regression: anchor-preservation scrollTop adjustments during non-follow
  // remounts must run inside runProgrammaticScroll and skip onProgrammaticScroll.
  it('guards internal anchor-preservation scrollTop writes from triggering owner scroll handling', async () => {
    const observeScroll = vi.fn();
    const runProgrammaticScroll = vi.fn((write: () => void) => write());
    // Default mount (without initialHeights) leaves offscreen placeholders at
    // 240px while mounted rows are 180px, so mounting rows above the anchor
    // shrinks them and forces connectViewport's scrollTop += delta write.
    await act(async () => root.render(
      <Fixture onProgrammaticScroll={observeScroll} runProgrammaticScroll={runProgrammaticScroll} />,
    ));
    await flushFrames();
    observeScroll.mockClear();
    runProgrammaticScroll.mockClear();

    await act(async () => {
      scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      tops.set(scroller(), 10 * 240);
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    await act(async () => { await new Promise<void>(resolve => queueMicrotask(resolve)); });

    expect(row(10).querySelector('button')).not.toBeNull();
    expect(runProgrammaticScroll).toHaveBeenCalled();
    expect(observeScroll).not.toHaveBeenCalled();
  });

  // Regression (CN-FFWA-VSGT / GLOBAL-YA75-YENM / GLOBAL-JD9E-3YD5): repeated
  // scrollTop writes in the same microtask must skip redundant scrollTop reads,
  // and unchanged mounted windows must not invoke flushSync (which would
  // synchronously flush unrelated batched state updates from onProgrammaticScroll).
  it('skips redundant scrollTop reads on coalesced writes and avoids flushSync when mounted window is unchanged', async () => {
    let bumpParent!: () => void;
    let rendersDuringMicrotask = 0;
    function BatchedOwner() {
      const [tick, setTick] = useState(0);
      bumpParent = () => setTick(value => value + 1);
      return <div data-owner-tick={tick}><Fixture onProgrammaticScroll={() => bumpParent()} /></div>;
    }
    await act(async () => root.render(<BatchedOwner />));
    await flushFrames();
    const bottom = scroller().scrollTop;
    const topGetter = vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get');
    topGetter.mockClear();

    await act(async () => {
      // Three programmatic writes in the same tick; land at bottom - 20 (inside
      // overscan so needsReconcile runs, yet the mounted row set stays identical).
      const rendersBefore = parentRenders;
      scroller().scrollTop = bottom - 30;
      scroller().scrollTop = bottom - 25;
      scroller().scrollTop = bottom - 20;
      await new Promise<void>(resolve => queueMicrotask(resolve));
      // Before the act boundary flushes batched React updates, an unchanged
      // reconcile must not have called flushSync and flushed BatchedOwner.
      rendersDuringMicrotask = parentRenders - rendersBefore;
    });
    expect(topGetter.mock.calls.length).toBeLessThanOrEqual(4);
    expect(rendersDuringMicrotask).toBe(0);
  });

  it('ignores --wf-* word-fade style writes without triggering row re-measurement', async () => {
    await act(async () => root.render(<Fixture fade />));
    await flushFrames();
    const span = row(79).querySelector<HTMLElement>('[data-wf-key].stream-word')!;
    expect(span).not.toBeNull();
    rowMeasurements = 0;

    await act(async () => {
      span.style.setProperty('--wf-delay', '12ms');
      span.style.setProperty('--wf-duration', '180ms');
      await new Promise<void>(resolve => queueMicrotask(resolve));
    });
    await flushFrames();
    expect(rowMeasurements).toBe(0);

    // Non-fade layout style writes must still invalidate row geometry.
    await act(async () => {
      span.style.display = 'inline-block';
      await new Promise<void>(resolve => queueMicrotask(resolve));
    });
    await flushFrames();
    expect(rowMeasurements).toBeGreaterThan(0);
  });
});
