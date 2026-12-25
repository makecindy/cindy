import { defaultRangeExtractor, useVirtualizer, type Range, type VirtualItem } from '@tanstack/react-virtual';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import { findThreadMessageElement } from './BotGroupThreadViews';

interface ThreadWindowItem { key: string; messageId?: string; keepMounted?: boolean }
const WINDOW_THRESHOLD = 16;
const ESTIMATED_ROW_HEIGHT = 160;

function measureFullWindow(container: HTMLElement | null, scroller: HTMLElement | null, items: readonly ThreadWindowItem[], scrollMargin: number) {
  const rows = container && scroller ? [...container.querySelectorAll<HTMLElement>('[data-thread-window-row]')] : [];
  const boxes = new Map(rows.map(row => [row.dataset.threadWindowRow!, row.getBoundingClientRect()]));
  const viewportTop = scroller?.getBoundingClientRect().top ?? 0;
  let start = scrollMargin;
  let offset: number | undefined;
  const measurements: VirtualItem[] = [];
  items.forEach(({ key }, index) => {
    const box = boxes.get(key);
    if (box) measurements.push({ key, index, start, size: box.height, end: start + box.height, lane: 0 });
    if (offset === undefined && box && box.bottom > viewportTop) offset = start + viewportTop - box.top;
    start += box?.height ?? ESTIMATED_ROW_HEIGHT;
  });
  return { measurements, offset: Math.max(0, offset ?? 0) };
}

function rowIndexForSelectionNode(container: HTMLElement | null, node: Node | null): number | null {
  if (!container || !node || !container.contains(node)) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  const row = element?.closest<HTMLElement>('[data-thread-window-row][data-index]');
  if (!row || !container.contains(row)) return null;
  const parsed = Number(row.dataset.index);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

const ThreadWindowContent = memo(function ThreadWindowContent({ index, renderItem }: {
  index: number; renderItem: (index: number) => ReactNode;
}) {
  return renderItem(index);
});

export function ThreadMessageWindow({ items, renderItem, scrollRef, following, sharing, viewportVisible = true, focus, onLocated }: {
  items: readonly ThreadWindowItem[];
  renderItem: (index: number) => ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  following: MutableRefObject<boolean>;
  sharing: boolean;
  viewportVisible?: boolean;
  focus?: { messageId: string; nonce: number; personalMention?: boolean } | null;
  onLocated: (messageId: string, target: HTMLElement) => boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [selectionBounds, setSelectionBounds] = useState<[number, number] | null>(null);
  const [scrollMargin, setScrollMargin] = useState<number>();
  const virtualized = items.length > WINDOW_THRESHOLD;
  const retained = useMemo(() => {
    const indices = new Set<number>();
    items.forEach((item, index) => {
      if (item.keepMounted || (focus?.personalMention && item.messageId === focus.messageId)) indices.add(index);
    });
    if (selectionBounds) {
      const start = Math.max(0, Math.min(selectionBounds[0], items.length - 1));
      const end = Math.max(start, Math.min(selectionBounds[1], items.length - 1));
      for (let index = start; index <= end; index += 1) indices.add(index);
    }
    return [...indices];
  }, [items, focus, selectionBounds]);
  const rangeExtractor = useCallback((range: Range) => sharing
    ? Array.from({ length: range.count }, (_, index) => index)
    : [...new Set([...defaultRangeExtractor(range), ...retained])].sort((a, b) => a - b), [sharing, retained]);
  const getItemKey = useCallback((index: number) => items[index]!.key, [items]);
  const wasVirtualized = useRef(false);
  const fullWindow = virtualized && !wasVirtualized.current
    ? measureFullWindow(containerRef.current, scrollRef.current, items, scrollMargin ?? 0) : null;
  useLayoutEffect(() => { wasVirtualized.current = virtualized; }, [virtualized]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    initialRect: { width: 448, height: 600 },
    initialOffset: () => following.current ? Math.max(0, items.length * ESTIMATED_ROW_HEIGHT - 600) : fullWindow?.offset ?? 0,
    initialMeasurementsCache: fullWindow?.measurements ?? [],
    overscan: 4,
    enabled: virtualized,
    anchorTo: 'end',
    followOnAppend: following.current,
    scrollEndThreshold: 48,
    scrollMargin: scrollMargin ?? 0,
    rangeExtractor,
  });
  const visible = virtualizer.getVirtualItems();
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller) setScrollMargin(parseFloat(getComputedStyle(scroller).paddingTop) || 0);
  }, [scrollRef]);
  useEffect(() => {
    if (!virtualized || !viewportVisible) {
      setSelectionBounds(null);
      return;
    }
    const onSelection = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed) {
        setSelectionBounds(previous => (previous === null ? previous : null));
        return;
      }
      const anchor = rowIndexForSelectionNode(containerRef.current, selection.anchorNode);
      const focusNodeIndex = rowIndexForSelectionNode(containerRef.current, selection.focusNode);
      if (anchor === null && focusNodeIndex === null) {
        setSelectionBounds(previous => (previous === null ? previous : null));
        return;
      }
      const start = Math.min(anchor ?? focusNodeIndex!, focusNodeIndex ?? anchor!);
      const end = Math.max(anchor ?? focusNodeIndex!, focusNodeIndex ?? anchor!);
      setSelectionBounds(previous => (previous && previous[0] === start && previous[1] === end ? previous : [start, end]));
    };
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, [virtualized, viewportVisible]);

  const located = useRef<number | null>(null);
  const focusIndex = focus ? items.findIndex(item => item.messageId === focus.messageId) : -1;
  useLayoutEffect(() => {
    if (!viewportVisible || !focus || focusIndex < 0 || located.current === focus.nonce) return;
    following.current = false;
    const target = findThreadMessageElement(containerRef.current, focus.messageId);
    if (target) {
      if (onLocated(focus.messageId, target)) {
        located.current = focus.nonce;
        if (virtualized && scrollRef.current) virtualizer.scrollToOffset(scrollRef.current.scrollTop);
      }
    } else if (virtualized && !focus.personalMention) {
      virtualizer.scrollToIndex(focusIndex, { align: 'center' });
    }
  }, [viewportVisible, focus, focusIndex, following, onLocated, virtualized, virtualizer, visible, scrollMargin, scrollRef]);

  const last = visible[visible.length - 1];
  const full = !virtualized || sharing;
  const fallbackIndices = useMemo(() => {
    if (full || visible.length > 0 || items.length === 0) return null;
    const start = following.current ? Math.max(0, items.length - WINDOW_THRESHOLD) : 0;
    const end = Math.min(items.length, start + WINDOW_THRESHOLD);
    const set = new Set<number>(retained);
    for (let index = start; index < end; index += 1) set.add(index);
    return [...set].sort((a, b) => a - b);
  }, [following, full, items.length, retained, visible.length]);
  const virtualLayout = !full && !fallbackIndices;
  const indices = full ? items.map((_, index) => index) : fallbackIndices ?? visible.map(item => item.index);
  return <div ref={containerRef} className="flex min-w-0 flex-col" data-thread-window={virtualized ? 'virtual' : 'full'}>
    {indices.map((index, position) => <Fragment key={items[index]!.key}>
      <div aria-hidden style={{ height: virtualLayout ? Math.max(0, visible[position]!.start - (visible[position - 1]?.end ?? scrollMargin ?? 0)) : 0, flexShrink: 0 }} />
      <div data-index={index} data-thread-window-row={items[index]!.key}
      ref={virtualized ? virtualizer.measureElement : undefined} className="flex min-w-0 flex-col">
      <ThreadWindowContent index={index} renderItem={renderItem} />
      </div>
    </Fragment>)}
    <div aria-hidden style={{ height: virtualLayout && last ? Math.max(0, virtualizer.getTotalSize() - last.end + (scrollMargin ?? 0)) : 0, flexShrink: 0 }} />
  </div>;
}
