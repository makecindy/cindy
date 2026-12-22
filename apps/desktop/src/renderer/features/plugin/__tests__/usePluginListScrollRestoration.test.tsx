/**
 * Regression coverage for Plugin catalog row sizing, list/detail restoration and keyboard focus.
 * Scroll-end work must finish before the jsdom window is torn down.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { emptyPluginGridCache, PluginVirtualGrid } from '../PluginVirtualGrid';
import { restorePluginCatalogAnchor } from '../lib/pluginCatalogAnchor';

import {
  usePluginListScrollRestoration,
  type PluginListScrollRestoration,
} from '../lib/usePluginListScrollRestoration';

let restoration: PluginListScrollRestoration;

function Harness({
  listVisible,
  items = ['plugin-a', 'plugin-b'],
  virtualized = false,
  active = true,
}: {
  listVisible: boolean;
  items?: string[];
  virtualized?: boolean;
  active?: boolean;
}) {
  restoration = usePluginListScrollRestoration(listVisible);
  const gridCache = useRef(emptyPluginGridCache());
  const renderItem = (index: number) => <div tabIndex={0} data-plugin-id={items[index]} data-testid={`plugin-${items[index]}`} />;
  return listVisible ? (
    <main data-testid="plugin-list" ref={restoration.listRef} onScroll={restoration.onListScroll}>
      {virtualized ? items.length > 0 && (
        <PluginVirtualGrid active={active} count={items.length} scrollRef={restoration.listRef}
          cache={gridCache.current} renderItem={renderItem} />
      ) : items.map((item) => (
        <div key={item} tabIndex={0} data-plugin-id={item} data-testid={`plugin-${item}`} />
      ))}
    </main>
  ) : (
    <div data-testid="plugin-detail" />
  );
}

function setScrollTop(element: HTMLElement, value: number) {
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    writable: true,
    value,
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('usePluginListScrollRestoration', () => {
  it('does not inspect later cards when the preferred anchor is already visible', () => {
    const root = document.createElement('main');
    const wanted = document.createElement('button');
    const later = document.createElement('button');
    wanted.dataset.pluginId = 'primary plugin';
    later.dataset.pluginId = 'following-plugin';
    root.append(wanted, later);
    const laterVisibility = vi.spyOn(later, 'closest');
    const laterPosition = vi.spyOn(later, 'getBoundingClientRect');
    vi.spyOn(wanted, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 80, 100, 30));
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 25, 250, 200));

    expect(restorePluginCatalogAnchor(root, {
      id: 'primary plugin', top: 10, following: ['following-plugin'],
    })).toBe(true);
    expect(root.scrollTop).toBe(45);
    expect(laterVisibility).not.toHaveBeenCalled();
    expect(laterPosition).not.toHaveBeenCalled();
  });

  it('honors saved fallback order, ignores hidden ancestors and uses the first visible duplicate', () => {
    const root = document.createElement('main');
    const hidden = document.createElement('section');
    hidden.hidden = true;
    function card(id: string, top: number, parent: HTMLElement = root) {
      const node = document.createElement('button');
      node.dataset.pluginId = id;
      vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 100, 30));
      parent.append(node);
      return node;
    }
    card('primary', 10, hidden);
    card('first-fallback', 20, hidden);
    root.append(hidden);
    const laterPriority = card('second-fallback', 41);
    const firstVisible = card('first-fallback', 75);
    const duplicate = card('first-fallback', 114);
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 15, 250, 200));

    expect(restorePluginCatalogAnchor(root, {
      id: 'primary', top: -5, following: ['lost', 'first-fallback', 'second-fallback', 'first-fallback'],
    })).toBe(true);
    expect(root.scrollTop).toBe(65);
    expect(firstVisible.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(laterPriority.getBoundingClientRect).not.toHaveBeenCalled();
    expect(duplicate.getBoundingClientRect).not.toHaveBeenCalled();
  });

  it('restores keyboard focus when the selected card is mounted later', async () => {
    const view = render(<Harness listVisible={false} />);
    act(() => {
      restoration.capture('plugin-late');
      restoration.requestRestore();
    });
    view.rerender(<Harness listVisible items={['plugin-other']} />);
    expect(document.activeElement).not.toBe(screen.getByTestId('plugin-plugin-other'));

    await act(async () => { view.rerender(<Harness listVisible items={['plugin-other', 'plugin-late']} />); });
    expect(document.activeElement).toBe(screen.getByTestId('plugin-plugin-late'));
  });

  it('replaces stale cached row sizes with live heights when remounting', () => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'MAIN' ? 600 : 80;
    });
    const staleCache = emptyPluginGridCache();
    staleCache.measurements = [
      { index: 0, key: 0, start: 0, size: 150, end: 150, lane: 0 },
      { index: 1, key: 1, start: 150, size: 80, end: 230, lane: 0 },
      { index: 2, key: 2, start: 230, size: 80, end: 310, lane: 0 },
      { index: 3, key: 3, start: 310, size: 150, end: 460, lane: 0 },
    ];
    function StaleHarness() {
      const listRef = useRef<HTMLElement | null>(null);
      return (
        <main data-testid="stale-list" ref={listRef}>
          <PluginVirtualGrid
            count={10}
            scrollRef={listRef}
            cache={staleCache}
            renderItem={(index) => <div data-testid={`stale-${index}`} />}
          />
        </main>
      );
    }
    const view = render(<StaleHarness />);
    const rows = screen.getByTestId('stale-list').querySelectorAll<HTMLElement>('[data-index]');
    expect(rows[1]!.style.transform).toBe('translateY(80px)');
    expect(rows[4]!.style.transform).toBe('translateY(320px)');
    view.unmount();
    act(() => { vi.runOnlyPendingTimers(); });
  });

  it('measures visible rows when a cached grid is activated again', () => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'MAIN' ? 600 : 88;
    });
    const items = Array.from({ length: 20 }, (_, index) => `row-${index}`);
    const view = render(<Harness listVisible virtualized active={false} items={items} />);
    view.rerender(<Harness listVisible virtualized items={items} />);
    const rows = screen.getByTestId('plugin-list').querySelectorAll<HTMLElement>('[data-index]');
    expect(rows[1]!.style.transform).toBe('translateY(88px)');
    view.unmount();
    act(() => { vi.runOnlyPendingTimers(); });
  });

  it('uses the real height of rows appended during scrolling', () => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'MAIN' ? 380 : 92;
    });
    const items = Array.from({ length: 16 }, (_, index) => `item-${index}`);
    const view = render(<Harness listVisible virtualized items={items.slice(0, 10)} />);
    const list = screen.getByTestId('plugin-list');
    setScrollTop(list, 150);
    fireEvent.scroll(list);
    view.rerender(<Harness listVisible virtualized items={items} />);

    expect(screen.getByTestId('plugin-item-12').closest<HTMLElement>('[data-index]')?.style.transform)
      .toBe('translateY(552px)');
    view.unmount();
    act(() => { vi.runOnlyPendingTimers(); });
  });

  it('uses the next surviving card when the saved anchor is removed', () => {
    let items = Array.from({ length: 12 }, (_, index) => `card-${index}`);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.pluginId;
      const top = id ? items.indexOf(id) * 100 - (this.closest('main')?.scrollTop ?? 0) : 0;
      return new DOMRect(0, top, 400, id ? 100 : 200);
    });
    const view = render(<Harness listVisible items={items} />);
    fireEvent.scroll(screen.getByTestId('plugin-list'), { target: { scrollTop: 640 } });
    screen.getByTestId('plugin-card-6').focus();
    act(() => { restoration.capture(); restoration.requestRestore(); });
    view.rerender(<Harness listVisible={false} items={items} />);
    items = items.filter(id => !['card-1', 'card-6'].includes(id));
    view.rerender(<Harness listVisible items={items} />);
    expect(screen.getByTestId('plugin-card-7').getBoundingClientRect().top).toBe(-40);
    expect(screen.getByTestId('plugin-list').scrollTop).toBe(540);
    expect(document.activeElement).toBe(screen.getByTestId('plugin-card-7'));
  });

  it('keeps the anchor card at the same viewport position when rows are inserted above it', () => {
    let items = Array.from({ length: 12 }, (_, index) => `card-${index}`);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.pluginId;
      const top = id ? items.indexOf(id) * 100 - (this.closest('main')?.scrollTop ?? 0) : 0;
      return new DOMRect(0, top, 400, id ? 100 : 200);
    });
    const view = render(<Harness listVisible items={items} />);
    fireEvent.scroll(screen.getByTestId('plugin-list'), { target: { scrollTop: 640 } });
    act(() => { restoration.capture(); restoration.requestRestore(); });
    view.rerender(<Harness listVisible={false} items={items} />);
    items = ['added-a', 'added-b', ...items];
    view.rerender(<Harness listVisible items={items} />);
    expect(screen.getByTestId('plugin-list').scrollTop).toBe(840);
    expect(screen.getByTestId('plugin-card-6').getBoundingClientRect().top).toBe(-40);
  });
  it.each([true, false])('restores a virtualized list and keeps later items reachable after returning from detail: initially active=%s', async initiallyActive => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'plugin-list' ? 300 : 150;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.tagName === 'MAIN' ? 0 : -(this.closest('main')?.scrollTop ?? 0);
      return new DOMRect(0, top, 800, this.offsetHeight);
    });
    const items = Array.from({ length: 40 }, (_, index) => `item-${index}`);
    const view = render(<Harness listVisible virtualized active={initiallyActive} items={[]} />);
    view.rerender(<Harness listVisible virtualized active={initiallyActive} items={items} />);
    if (!initiallyActive) view.rerender(<Harness listVisible virtualized items={items} />);
    const list = screen.getByTestId('plugin-list');
    setScrollTop(list, 600);
    fireEvent.scroll(list);
    act(() => { vi.runOnlyPendingTimers(); });
    expect(screen.getByTestId('plugin-item-8')).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    screen.getByTestId('plugin-item-8').focus();

    act(() => {
      restoration.capture();
      restoration.requestRestore();
    });
    view.rerender(<Harness listVisible={false} virtualized items={items} />);
    await act(async () => { view.rerender(<Harness listVisible virtualized items={items} />); });

    const restoredList = screen.getByTestId('plugin-list');
    expect(restoredList.scrollTop).toBe(600);
    expect(document.activeElement).toBe(screen.getByTestId('plugin-item-8'));
    setScrollTop(restoredList, 1500);
    fireEvent.scroll(restoredList);
    act(() => { vi.runOnlyPendingTimers(); });
    expect(screen.getByTestId('plugin-item-20')).toBeTruthy();
    expect(screen.queryByTestId('plugin-item-0')).toBeNull();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores the captured catalog position when the list is mounted again', () => {
    const view = render(<Harness listVisible />);
    const list = screen.getByTestId('plugin-list');
    setScrollTop(list, 640);

    act(() => {
      restoration.capture();
      restoration.requestRestore();
    });
    view.rerender(<Harness listVisible={false} />);
    view.rerender(<Harness listVisible />);

    expect(screen.getByTestId('plugin-list').scrollTop).toBe(640);
  });

  it('keeps the captured pixel position when catalog items change during detail', () => {
    const view = render(<Harness listVisible items={['plugin-a', 'plugin-b', 'plugin-c']} />);
    const list = screen.getByTestId('plugin-list');
    setScrollTop(list, 640);
    fireEvent.scroll(list);

    act(() => {
      restoration.capture();
      restoration.requestRestore();
    });
    view.rerender(<Harness listVisible={false} items={['plugin-a', 'plugin-b', 'plugin-c']} />);
    view.rerender(
      <Harness listVisible={false} items={['plugin-new', 'plugin-a', 'plugin-b', 'plugin-c']} />,
    );
    view.rerender(
      <Harness listVisible items={['plugin-new', 'plugin-a', 'plugin-b', 'plugin-c']} />,
    );

    expect(screen.getByTestId('plugin-plugin-new')).toBeTruthy();
    expect(screen.getByTestId('plugin-list').scrollTop).toBe(640);
  });

  it('does not restore a position unless the return path requests it', () => {
    const view = render(<Harness listVisible />);
    const list = screen.getByTestId('plugin-list');
    setScrollTop(list, 320);
    fireEvent.scroll(list);

    view.rerender(<Harness listVisible={false} />);
    view.rerender(<Harness listVisible />);

    expect(screen.getByTestId('plugin-list').scrollTop).toBe(0);
  });

  it('can cancel a pending restore when the owning catalog changes', () => {
    const view = render(<Harness listVisible />);
    const list = screen.getByTestId('plugin-list');
    setScrollTop(list, 280);
    fireEvent.scroll(list);

    act(() => {
      restoration.requestRestore();
      restoration.clearPendingRestore();
    });
    view.rerender(<Harness listVisible={false} />);
    view.rerender(<Harness listVisible />);

    expect(screen.getByTestId('plugin-list').scrollTop).toBe(0);
  });
});
