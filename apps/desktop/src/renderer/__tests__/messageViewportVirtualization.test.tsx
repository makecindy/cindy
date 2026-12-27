/** @vitest-environment jsdom */
import { act, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageViewport, type MessageViewportApi } from '../components/chat/MessageViewport';
import { clearMessageViewportHeightCache } from '../components/chat/useMessageViewport';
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
function Fixture({ disabled = false, restore = false, restoreOffset, onProgrammaticScroll, runProgrammaticScroll, fade = false, prioritizeViewport, onFirstMount }: {
  prioritizeViewport?: boolean;
  onFirstMount?: (keys: string[]) => void;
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
      prioritizeViewport,
      initialAnchor: restore ? '40' : undefined,
      initialHeights: restore ? Object.fromEntries(entries.map(entry => [entry.key, 180])) : undefined,
    }}>{viewport => {
      viewportRenders++;
      if (viewportRenders === 1) onFirstMount?.(entries.filter(viewport.shouldMount).map(entry => entry.key));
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
    observed = new Set<HTMLElement>();
    callback: ((entries: Array<{ target: HTMLElement; borderBoxSize: Array<{ blockSize: number }> }>) => void) | null = null;
    constructor(callback: () => void) {
      this.callback = callback;
      notifyResize = () => this.deliver();
    }
    observe(target: HTMLElement) { this.observed.add(target); }
    unobserve(target: HTMLElement) { this.observed.delete(target); }
    disconnect() { this.observed.clear(); }
    deliver() {
      if (!this.callback) return;
      this.callback(Array.from(this.observed, target => ({
        target,
        borderBoxSize: [{ blockSize: Number.parseFloat(target.style.height) || 180 }],
      })));
    }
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
  it('fills the visible tail before prefetching and stays at the bottom as estimates change', async () => {
    const mounted = vi.fn();
    await act(async () => root.render(<Fixture prioritizeViewport onFirstMount={mounted} />));
    expect(mounted).toHaveBeenCalledWith(['77', '78', '79']);
    expect(row(76).querySelector('button')).not.toBeNull();
    expect(row(74).querySelector('button')).toBeNull();
    expect(scroller().scrollTop + viewportHeight).toBe(scroller().scrollHeight);
    await flushFrames();
    expect(row(74).querySelector('button')).not.toBeNull();
    expect(scroller().scrollTop + viewportHeight).toBe(scroller().scrollHeight);
  });
  it('keeps the anchor, mandatory rows and the first user scroll during prefetch', async () => {
    const mounted = vi.fn();
    await act(async () => root.render(<Fixture prioritizeViewport restore onFirstMount={mounted} />));
    expect(mounted).toHaveBeenCalledWith(['40', '41', '42', '79']);
    expect(row(40).getBoundingClientRect().top).toBe(0);
    expect(row(43).querySelector('button')).not.toBeNull();
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      scroller().scrollTop = 0;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(scroller().scrollTop).toBe(0);
    expect(row(0).querySelector('button')).not.toBeNull();
    expect(row(79).querySelector('button')).not.toBeNull();
  });
  it('waits for a nonzero viewport before finishing the initial measurement', async () => {
    viewportHeight = 0;
    await act(async () => root.render(<Fixture prioritizeViewport />));
    await flushFrames();
    expect(host.querySelectorAll('button')).toHaveLength(3);
    viewportHeight = 900;
    await act(async () => notifyResize());
    await flushFrames();
    expect(row(75).querySelector('button')).not.toBeNull();
    expect(scroller().scrollTop + viewportHeight).toBe(scroller().scrollHeight);
  });
  it('preserves the precise owner offset when expanding a prioritized window', async () => {
    await act(async () => root.render(<Fixture prioritizeViewport restore restoreOffset={97} />));
    expect(row(39).hasAttribute('data-message-placeholder')).toBe(true);
    await flushFrames();
    expect(row(40).getBoundingClientRect().top).toBe(-97);
    expect(row(39).querySelector('button')).not.toBeNull();
  });
  it('does not trim required rows for sharing or full text access', async () => {
    await act(async () => root.render(<Fixture prioritizeViewport disabled />));
    expect(host.querySelectorAll('button')).toHaveLength(entries.length);
    let release!: () => void;
    await act(async () => { release = acquirePageTextAccess(); });
    try {
      await act(async () => root.render(<Fixture key="text" prioritizeViewport />));
      expect(host.querySelectorAll('button')).toHaveLength(entries.length);
    } finally { await act(async () => release()); }
  });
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

  it('finds the reading anchor without measuring preceding history on each scroll', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    rowMeasurements = 0;
    for (let index = 0; index < 10; index++) {
      scroller().scrollTop = 40 * 180 + index;
      expect(getViewportTopRow()).toBe(row(40));
    }
    expect(rowMeasurements).toBeLessThanOrEqual(10);
  });

  it('refreshes an anchor when resize delivery reports a row change before the next frame', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const previous = row(39);
    previous.style.height = '540px';
    notifyResize();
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
    rowMeasurements = 0;
    await act(async () => { visible.style.height = '360px'; notifyResize(); });
    await flushFrames();
    expect(rowMeasurements).toBeGreaterThan(0);
    expect(visible.getBoundingClientRect().height).toBe(360);
  });
  it('measures a row when a real size change is batched with fade completion', async () => {
    await act(async () => root.render(<Fixture restore fade />));
    await flushFrames();
    rowMeasurements = 0;
    await act(async () => {
      const word = row(40).querySelector('span')!;
      word.classList.remove('stream-word');
      word.classList.add('text-xl');
      row(40).style.height = '260px';
      notifyResize();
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
      notifyResize();
      expect(scroller().scrollHeight).toBe(total);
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
  it.each([false, true])('reveals only the next Tab destination (reverse: %s), then releases on exit', async shiftKey => {
    vi.useFakeTimers();
    await act(async () => root.render(<Fixture restore />));
    const outside = document.createElement('input');
    if (shiftKey) host.append(outside); else host.prepend(outside);
    outside.focus();
    expect(row(0).querySelector('button')).toBeNull();
    await act(async () => {
      outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }));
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
      outside.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.runOnlyPendingTimers();
    });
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
    await flushFrames();
    expect(row(10).querySelector('button')).not.toBeNull();
    expect(row(10).getBoundingClientRect().top).toBe(0);
  });
  it('coalesces a burst of scroll and resize signals into one window commit', async () => {
    await act(async () => root.render(<Fixture restore />));
    await flushFrames();
    const rendersBefore = viewportRenders;
    await act(async () => {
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

  it('guards internal anchor-preservation scrollTop writes from triggering owner scroll handling', async () => {
    const observeScroll = vi.fn();
    const runProgrammaticScroll = vi.fn((write: () => void) => write());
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
      const rendersBefore = parentRenders;
      scroller().scrollTop = bottom - 30;
      scroller().scrollTop = bottom - 25;
      scroller().scrollTop = bottom - 20;
      await new Promise<void>(resolve => queueMicrotask(resolve));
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
      notifyResize();
      await new Promise<void>(resolve => queueMicrotask(resolve));
    });
    await flushFrames();
    expect(rowMeasurements).toBe(0);

    await act(async () => {
      row(79).style.height = '220px';
      notifyResize();
      await new Promise<void>(resolve => queueMicrotask(resolve));
    });
    await flushFrames();
    expect(rowMeasurements).toBeGreaterThan(0);
  });

  it('captures refreshed heights when virtualization reinstates after a full-mount period', async () => {
    await act(async () => root.render(<Fixture disabled />));
    await flushFrames();
    expect(row(40).hasAttribute('data-message-placeholder')).toBe(false);
    row(40).style.height = '360px';

    await act(async () => root.render(<Fixture />));
    await flushFrames();
    expect(row(40).hasAttribute('data-message-placeholder')).toBe(true);
    expect(row(40).style.height).toBe('360px');
    expect(row(60).hasAttribute('data-message-placeholder')).toBe(true);
  });

  it('stabilizes boundary sub-pixel height oscillation during prioritized tail mount without exceeding update depth', async () => {
    const rowHeight = (element: HTMLElement) => {
      const key = element.dataset.renderItemKey;
      if (key === '77' || key === '78' || key === '79') return 199.9;
      if (key === '76') {
        const base = Number.parseFloat(element.style.height) || 240;
        return element.hasAttribute('data-message-placeholder') ? base + 0.6 : 240;
      }
      return Number.parseFloat(element.style.height) || 240;
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          if (sibling === this) break;
          top += rowHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, rowHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + rowHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    await act(async () => root.render(<Fixture prioritizeViewport />));
    expect(viewportRenders).toBeLessThanOrEqual(12);
    expect(row(76).querySelector('button')).not.toBeNull();
    expect(Math.abs(scroller().scrollHeight - scroller().scrollTop - viewportHeight)).toBeLessThanOrEqual(1);
    const rendersBeforeFrames = viewportRenders;
    await flushFrames();
    expect(viewportRenders - rendersBeforeFrames).toBeLessThanOrEqual(4);
    expect(frames.size).toBe(0);
    expect(row(74).querySelector('button')).not.toBeNull();
  });

  it('stabilizes boundary margin oscillation during anchor restore without exceeding update depth', async () => {
    const rowOffset = (element: HTMLElement) => (
      element.dataset.renderItemKey === '46' && !element.hasAttribute('data-message-placeholder') ? 4 : 0
    );
    const rowHeight = (element: HTMLElement) => Number.parseFloat(element.style.height) || 200;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          top += rowOffset(sibling);
          if (sibling === this) break;
          top += rowHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, rowHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + rowOffset(element) + rowHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function RestoreFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(false);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries, scrollRef, itemsRef, followRef, disabled: false,
          initialAnchor: '40',
          initialHeights: Object.fromEntries(entries.map(entry => [entry.key, 200])),
        }}>{viewport => {
          viewportRenders++;
          syncViewport = () => apiRef.current!.syncViewport();
          return <div ref={itemsRef}>{entries.map(entry => viewport.shouldMount(entry)
            ? <div key={entry.key} data-render-item-key={entry.key} style={{ height: 200 }}><button>Row {entry.key}</button></div>
            : <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
              style={{ height: viewport.placeholderHeight(entry.key) }} />)}</div>;
        }}</MessageViewport></div>;
    }

    await act(async () => root.render(<RestoreFixture />));
    await flushFrames();
    expect(viewportRenders).toBeLessThanOrEqual(12);
    expect(frames.size).toBe(0);
    expect(row(40).getBoundingClientRect().top).toBe(0);
    expect(row(46).querySelector('button')).not.toBeNull();
  });

  it('pins large-displacement boundary oscillation and unmounts it once the user scrolls away', async () => {
    const rowOffset = (element: HTMLElement) => (
      element.dataset.renderItemKey === '46' && !element.hasAttribute('data-message-placeholder') ? 100 : 0
    );
    const rowHeight = (element: HTMLElement) => Number.parseFloat(element.style.height) || 200;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          top += rowOffset(sibling);
          if (sibling === this) break;
          top += rowHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, rowHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + rowOffset(element) + rowHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function LargeShiftFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(false);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries, scrollRef, itemsRef, followRef, disabled: false,
          initialAnchor: '40',
          initialHeights: Object.fromEntries(entries.map(entry => [entry.key, 200])),
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{entries.map(entry => viewport.shouldMount(entry)
            ? <div key={entry.key} data-render-item-key={entry.key} style={{ height: 200 }}><button>Row {entry.key}</button></div>
            : <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
              style={{ height: viewport.placeholderHeight(entry.key) }} />)}</div>;
        }}</MessageViewport></div>;
    }

    const logToMain = vi.fn();
    vi.stubGlobal('electronAPI', { logToMain });
    await act(async () => root.render(<LargeShiftFixture />));
    await flushFrames();
    expect(viewportRenders).toBeLessThanOrEqual(12);
    expect(frames.size).toBe(0);
    expect(row(46).querySelector('button')).not.toBeNull();
    expect(logToMain).toHaveBeenCalledWith('warn', 'MessageViewport',
      'viewport reconcile bounded {"stage":"viewport-reconcile","code":"BOUNDARY_OSCILLATION_PINNED"}');

    await act(async () => {
      scroller().scrollTop = 0;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(frames.size).toBe(0);
    expect(row(0).querySelector('button')).not.toBeNull();
    expect(row(46).hasAttribute('data-message-placeholder')).toBe(true);
  });

  it('keeps a mounted entry that renders null from oscillating with its placeholder', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function NullRowFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(false);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries, scrollRef, itemsRef, followRef, disabled: false,
          initialAnchor: '10',
          initialHeights: Object.fromEntries(entries.map(entry => [entry.key, 180])),
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{entries.map(entry => {
            if (!viewport.shouldMount(entry)) {
              return <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
                style={{ height: viewport.placeholderHeight(entry.key) }} />;
            }
            if (entry.key === '41') return null;
            return <div key={entry.key} data-render-item-key={entry.key}><button>Row {entry.key}</button></div>;
          })}</div>;
        }}</MessageViewport></div>;
    }

    await act(async () => root.render(<NullRowFixture />));
    await flushFrames();
    await act(async () => {
      scroller().scrollTop = 40 * 180;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(viewportRenders).toBeLessThanOrEqual(16);
    expect(frames.size).toBe(0);
    expect(host.querySelector('[data-render-item-key="41"]')).toBeNull();
    expect(row(40).querySelector('button')).not.toBeNull();
    expect(row(42).querySelector('button')).not.toBeNull();
  });

  it('bounds synchronous passes when opening a long session of short rows with prioritizeViewport', async () => {
    viewportHeight = 900;
    const shortEntries = Array.from({ length: 160 }, (_, index) => ({ key: String(index), retain: index === 159 }));
    const shortHeight = (element: HTMLElement) => (
      element.hasAttribute('data-message-placeholder') ? Number.parseFloat(element.style.height) || 240 : 8
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          if (sibling === this) break;
          top += shortHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, shortHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + shortHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function ShortRowsFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(true);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries: shortEntries, scrollRef, itemsRef, followRef, disabled: false,
          prioritizeViewport: true,
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{shortEntries.map(entry => viewport.shouldMount(entry)
            ? <div key={entry.key} data-render-item-key={entry.key}><button>Row {entry.key}</button></div>
            : <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
              style={{ height: viewport.placeholderHeight(entry.key) }} />)}</div>;
        }}</MessageViewport></div>;
    }

    const logToMain = vi.fn();
    vi.stubGlobal('electronAPI', { logToMain });
    await act(async () => root.render(<ShortRowsFixture />));
    expect(viewportRenders).toBeLessThanOrEqual(12);
    expect(scroller().scrollTop + viewportHeight).toBe(scroller().scrollHeight);
    for (let index = 0; index < 3 && frames.size; index++) await flushFrames();
    expect(frames.size).toBe(0);
    expect(scroller().scrollTop + viewportHeight).toBe(scroller().scrollHeight);
    expect(row(159).querySelector('button')).not.toBeNull();
    expect(row(48).querySelector('button')).not.toBeNull();
    expect(logToMain).toHaveBeenCalledWith('warn', 'MessageViewport',
      'viewport reconcile bounded {"stage":"viewport-reconcile","code":"SYNC_RECONCILE_LIMIT"}');
  });

  it('keeps boundary rows mounted without teardown across Windows-scale sub-pixel height jitter', async () => {
    let jitter = -0.5;
    let boundaryMounts = 0;
    let boundaryUnmounts = 0;
    const rowHeight = (element: HTMLElement) => (
      element.dataset.renderItemKey === '45' ? 200 + jitter : Number.parseFloat(element.style.height) || 200
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          if (sibling === this) break;
          top += rowHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, rowHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + rowHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function TrackedBoundaryChild({ itemKey }: { itemKey: string }) {
      useEffect(() => {
        boundaryMounts++;
        return () => { boundaryUnmounts++; };
      }, []);
      return <button>Row {itemKey}</button>;
    }

    function SubpixelJitterFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(false);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries, scrollRef, itemsRef, followRef, disabled: false,
          initialAnchor: '40',
          initialHeights: Object.fromEntries(entries.map(entry => [entry.key, 200])),
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{entries.map(entry => {
            if (!viewport.shouldMount(entry)) {
              return <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
                style={{ height: viewport.placeholderHeight(entry.key) }} />;
            }
            return <div key={entry.key} data-render-item-key={entry.key} style={{ height: 200 }}>
              {entry.key === '46' ? <TrackedBoundaryChild itemKey={entry.key} /> : <button>Row {entry.key}</button>}
            </div>;
          })}</div>;
        }}</MessageViewport></div>;
    }

    await act(async () => root.render(<SubpixelJitterFixture />));
    await flushFrames();
    expect(boundaryMounts).toBe(1);
    expect(boundaryUnmounts).toBe(0);
    const rendersAfterInitial = viewportRenders;

    for (const nextJitter of [0.8, -0.6, 0.9, -0.5]) {
      jitter = nextJitter;
      await act(async () => {
        row(45).style.height = `${200 + jitter}px`;
        notifyResize();
      });
      await flushFrames();
    }

    expect(boundaryMounts).toBe(1);
    expect(boundaryUnmounts).toBe(0);
    expect(viewportRenders).toBe(rendersAfterInitial);
    expect(frames.size).toBe(0);
  });

  it('keeps a null-rendering mounted entry from falling back to a placeholder after scrolling past hysteresis', async () => {
    let nullRowMounts = 0;
    let nullRowUnmounts = 0;
    let placeholderRendersAfterMount = 0;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function TrackedNullRow() {
      useEffect(() => {
        nullRowMounts++;
        return () => { nullRowUnmounts++; };
      }, []);
      return null;
    }

    function PersistentNullRowFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(false);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries, scrollRef, itemsRef, followRef, disabled: false,
          initialAnchor: '10',
          initialHeights: Object.fromEntries(entries.map(entry => [entry.key, 180])),
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{entries.map(entry => {
            if (!viewport.shouldMount(entry)) {
              if (entry.key === '41' && nullRowMounts > 0) placeholderRendersAfterMount++;
              return <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
                style={{ height: viewport.placeholderHeight(entry.key) }} />;
            }
            if (entry.key === '41') return <TrackedNullRow key={entry.key} />;
            return <div key={entry.key} data-render-item-key={entry.key}><button>Row {entry.key}</button></div>;
          })}</div>;
        }}</MessageViewport></div>;
    }

    await act(async () => root.render(<PersistentNullRowFixture />));
    await flushFrames();
    await act(async () => {
      scroller().scrollTop = 40 * 180;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(nullRowMounts).toBe(1);
    expect(nullRowUnmounts).toBe(0);
    expect(placeholderRendersAfterMount).toBe(0);

    await act(async () => {
      scroller().scrollTop = 40 * 180 + 100;
      scroller().dispatchEvent(new Event('scroll'));
    });
    await flushFrames();
    expect(nullRowMounts).toBe(1);
    expect(nullRowUnmounts).toBe(0);
    expect(placeholderRendersAfterMount).toBe(0);
    expect(frames.size).toBe(0);
  });

  it('preserves stabilized oscillation pins across unmemoized entries arrays with unchanged keys', async () => {
    let pinUnmounts = 0;
    const rowOffset = (element: HTMLElement) => (
      element.dataset.renderItemKey === '46' && !element.hasAttribute('data-message-placeholder') ? 100 : 0
    );
    const rowHeight = (element: HTMLElement) => Number.parseFloat(element.style.height) || 200;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          top += rowOffset(sibling);
          if (sibling === this) break;
          top += rowHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, rowHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + rowOffset(element) + rowHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    function TrackedPinnedChild({ itemKey }: { itemKey: string }) {
      useEffect(() => () => { pinUnmounts++; }, []);
      return <button>Row {itemKey}</button>;
    }

    let rerenderSameKeys!: () => void;
    let insertBeforeBoundary!: () => void;
    function UnmemoizedEntriesFixture() {
      const [items, setItems] = useState(entries);
      const [, setTick] = useState(0);
      rerenderSameKeys = () => setTick(value => value + 1);
      insertBeforeBoundary = () => setItems(previous => [
        ...previous.slice(0, 41),
        { key: '40b', retain: false },
        ...previous.slice(41),
      ]);
      const freshEntries = items.map(entry => ({ ...entry }));
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(false);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries: freshEntries, scrollRef, itemsRef, followRef, disabled: false,
          initialAnchor: '40',
          initialHeights: Object.fromEntries(freshEntries.map(entry => [entry.key, 200])),
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{freshEntries.map(entry => {
            if (!viewport.shouldMount(entry)) {
              return <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
                style={{ height: viewport.placeholderHeight(entry.key) }} />;
            }
            return <div key={entry.key} data-render-item-key={entry.key} style={{ height: 200 }}>
              {entry.key === '46' ? <TrackedPinnedChild itemKey={entry.key} /> : <button>Row {entry.key}</button>}
            </div>;
          })}</div>;
        }}</MessageViewport></div>;
    }

    await act(async () => root.render(<UnmemoizedEntriesFixture />));
    await flushFrames();
    expect(row(46).querySelector('button')).not.toBeNull();
    const unmountsBeforeRerender = pinUnmounts;
    const rendersBeforeRerender = viewportRenders;

    await act(async () => rerenderSameKeys());
    await flushFrames();
    expect(pinUnmounts).toBe(unmountsBeforeRerender);
    expect(viewportRenders - rendersBeforeRerender).toBe(1);
    expect(row(46).querySelector('button')).not.toBeNull();

    await act(async () => insertBeforeBoundary());
    await flushFrames();
    expect(row(46).hasAttribute('data-message-placeholder')).toBe(true);
    expect(frames.size).toBe(0);
  });

  it('unmounts rows legitimately pushed outside the window by a taller sibling during settle', async () => {
    const rowHeight = (element: HTMLElement) => {
      if (element.hasAttribute('data-message-placeholder')) return Number.parseFloat(element.style.height) || 240;
      return element.dataset.renderItemKey === '11' ? 1400 : 240;
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-render-item-key')) {
        rowMeasurements++;
        let top = headerHeight;
        for (const sibling of Array.from(this.parentElement!.children) as HTMLElement[]) {
          if (sibling === this) break;
          top += rowHeight(sibling);
        }
        return rectangle(top - scroller().scrollTop, rowHeight(this));
      }
      return rectangle(0, viewportHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Array.from(this.querySelectorAll<HTMLElement>('[data-render-item-key]'))
        .reduce((sum, element) => sum + rowHeight(element), headerHeight);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll') ? viewportHeight : this.scrollHeight;
    });

    await act(async () => root.render(<Fixture />));
    await flushFrames();
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      scroller().scrollTop = 10 * 240;
      syncViewport();
    });
    await flushFrames();
    expect(row(10).querySelector('button')).not.toBeNull();
    expect(row(11).querySelector('button')).not.toBeNull();
    expect(row(15).hasAttribute('data-message-placeholder')).toBe(true);
    expect(frames.size).toBe(0);
  });

  it('reuses cached session row heights across remounts when heightCacheKey is provided', async () => {
    clearMessageViewportHeightCache('cached-session-test');
    const cacheEntries = Array.from({ length: 40 }, (_, index) => ({ key: String(index), retain: index === 39 }));
    function CachedFixture() {
      const scrollRef = useRef<HTMLDivElement>(null);
      const itemsRef = useRef<HTMLDivElement>(null);
      const followRef = useRef(true);
      const apiRef = useRef<MessageViewportApi>(null);
      useLayoutEffect(() => { apiRef.current?.connect(); });
      return <div ref={scrollRef} data-scroll="">
        <MessageViewport apiRef={apiRef} options={{
          entries: cacheEntries,
          scrollRef,
          itemsRef,
          followRef,
          disabled: false,
          prioritizeViewport: true,
          heightCacheKey: 'cached-session-test',
        }}>{viewport => {
          viewportRenders++;
          return <div ref={itemsRef}>{cacheEntries.map(entry => viewport.shouldMount(entry)
            ? <div key={entry.key} data-render-item-key={entry.key}><button>Row {entry.key}</button></div>
            : <div key={entry.key} data-render-item-key={entry.key} data-message-placeholder=""
              style={{ height: viewport.placeholderHeight(entry.key) }} />)}</div>;
        }}</MessageViewport></div>;
    }
    try {
      await act(async () => root.render(<CachedFixture key="first" />));
      await flushFrames();
      viewportRenders = 0;
      await act(async () => root.render(<CachedFixture key="second" />));
      expect(row(36).getAttribute('data-message-placeholder')).toBeNull();
      expect(viewportRenders).toBeLessThanOrEqual(4);
    } finally {
      clearMessageViewportHeightCache('cached-session-test');
    }
  });
});
