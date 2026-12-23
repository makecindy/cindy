import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { elementScroll, observeElementOffset, useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual';
import { readPluginCatalogAnchor, restorePluginCatalogAnchor, type PluginCatalogAnchor } from './lib/pluginCatalogAnchor';

export interface PluginGridCache {
  columns: number; measurements: VirtualItem[]; offset?: number;
  restore?: { anchor: PluginCatalogAnchor; index?: number };
}
export const emptyPluginGridCache = (): PluginGridCache => ({ columns: 2, measurements: [] });

export function PluginVirtualGrid({ count, scrollRef, renderItem, onRange, cache, groupAt, renderGroup, active = true }: {
  count: number;
  active?: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  renderItem(index: number): ReactNode;
  onRange?(first: number, last: number): void;
  cache?: PluginGridCache;
  groupAt?(index: number): boolean;
  renderGroup?(index: number): ReactNode;
}) {
  const [grid, setGrid] = useState<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState(cache?.columns ?? 2);
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const element = grid;
    const scroller = scrollRef.current;
    if (!element || !scroller || !active) return;
    const update = () => {
      setColumns((element.parentElement?.clientWidth ?? element.clientWidth) > 584 ? 2 : 1);
      setMargin(element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    observer.observe(scroller);
    if (element.parentElement) observer.observe(element.parentElement);
    return () => observer.disconnect();
  }, [grid, scrollRef, count, active]);
  const groups = useMemo(() => {
    if (!groupAt) return null;
    const result: Array<{ header?: number; items: number[] }> = [];
    let current: number[] = [];
    for (let index = 0; index < count; index++) {
      if (groupAt(index)) {
        if (current.length) result.push({ items: current });
        current = [];
        result.push({ header: index, items: [] });
      }
      current.push(index);
      if (current.length === columns) { result.push({ items: current }); current = []; }
    }
    if (current.length) result.push({ items: current });
    return result;
  }, [groupAt, count, columns]);
  const activity = useRef(active);
  activity.current = active;
  const offsetCallback = useRef<((offset: number, scrolling: boolean) => void) | null>(null);
  const offsetObserver = useCallback((instance: Virtualizer<HTMLElement, HTMLElement>, callback: (offset: number, scrolling: boolean) => void) => {
    offsetCallback.current = callback;
    const stop = observeElementOffset(instance, (offset, scrolling) => { if (activity.current) callback(offset, scrolling); });
    return () => { offsetCallback.current = null; stop?.(); };
  }, []);
  const scrollTo = useCallback((offset: number, options: Parameters<typeof elementScroll>[1], instance: Virtualizer<HTMLElement, HTMLElement>) => {
    if (activity.current) elementScroll(offset, options, instance);
  }, []);
  const measureElement = useCallback(
    (element: HTMLElement, entry: ResizeObserverEntry | undefined, instance: Virtualizer<HTMLElement, HTMLElement>) => {
      const index = instance.indexFromElement(element);
      const fallback = () => instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index);
      if (instance.options.useCachedMeasurements) return fallback();
      const blockSize = entry?.borderBoxSize?.[0]?.blockSize;
      if (blockSize && blockSize > 0) return Math.round(blockSize);
      const height = element.offsetHeight;
      return height > 0 ? height : fallback();
    },
    [],
  );
  const rows = useVirtualizer({ count: groups?.length ?? Math.ceil(count / columns), getScrollElement: () => scrollRef.current,
    observeElementOffset: offsetObserver, scrollToFn: scrollTo, useCachedMeasurements: !active,
    measureElement,
    estimateSize: index => groups?.[index]?.header !== undefined ? 40 : 80, overscan: 2, scrollMargin: margin,
    isScrollingResetDelay: 120,
    initialOffset: cache?.offset ?? 0,
    onChange: instance => { if (active && cache) cache.offset = instance.scrollOffset ?? 0; },
    initialMeasurementsCache: cache?.measurements });
  const pendingMeasureRef = useRef<Set<HTMLDivElement>>(new Set());
  const measureRow = useCallback((element: HTMLDivElement | null) => {
    rows.measureElement(element);
    if (!element || !activity.current) return;
    pendingMeasureRef.current.add(element);
  }, [rows]);
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    const resume = active && !wasActive.current;
    wasActive.current = active;
    const root = scrollRef.current;
    if (!resume || !root) return;
    if (cache?.offset !== undefined) root.scrollTop = cache.offset;
    offsetCallback.current?.(root.scrollTop, false);
  }, [active, cache, scrollRef]);
  const previousColumns = useRef(columns);
  useLayoutEffect(() => {
    if (previousColumns.current !== columns) rows.measure();
    previousColumns.current = columns;
  }, [columns, rows]);
  useLayoutEffect(() => {
    const pending = pendingMeasureRef.current;
    if (pending.size === 0) return;
    const elements = [...pending];
    pending.clear();
    if (!active) return;
    const sizes = elements.map(element =>
      [rows.indexFromElement(element), element.offsetHeight] as const);
    for (const [index, height] of sizes) {
      if (height > 0 && height !== rows.itemSizeCache.get(rows.options.getItemKey(index))) {
        rows.resizeItem(index, height);
      }
    }
  });
  useLayoutEffect(() => {
    if (!active || !grid) return;
    const sizes = [...rows.elementsCache.values()].map(element =>
      [rows.indexFromElement(element), element.offsetHeight] as const);
    for (const [index, height] of sizes) {
      if (height > 0 && height !== rows.itemSizeCache.get(rows.options.getItemKey(index))) {
        rows.resizeItem(index, height);
      }
    }
  }, [active, grid, columns, count, rows]);
  const currentColumns = useRef(columns);
  currentColumns.current = columns;
  useLayoutEffect(() => () => {
    if (cache) {
      cache.columns = currentColumns.current; cache.measurements = rows.takeSnapshot();
      const anchor = scrollRef.current && readPluginCatalogAnchor(scrollRef.current);
      if (anchor) cache.restore = { anchor };
    }
  }, [cache, rows]);
  const visible = rows.getVirtualItems();
  useLayoutEffect(() => {
    const pending = cache?.restore, root = scrollRef.current;
    if (!active || !pending || !root) return;
    if (restorePluginCatalogAnchor(root, pending.anchor)) delete cache!.restore;
    else if (pending.index !== undefined) {
      const row = groups ? groups.findIndex(group => group.items.includes(pending.index!)) : Math.floor(pending.index / columns);
      if (row >= 0) rows.scrollToIndex(row, { align: 'start' });
    }
  });
  const indices = (row: number) => groups?.[row]?.items ?? Array.from({ length: Math.min(columns, count - row * columns) }, (_, column) => row * columns + column);
  const range = useRef(onRange);
  range.current = onRange;
  useLayoutEffect(() => {
    const items = visible.flatMap(row => indices(row.index));
    if (active && items.length) range.current?.(items[0]!, items.at(-1)!);
  }, [active, visible[0]?.index, visible.at(-1)?.index, columns, count, cache]);
  return <div ref={setGrid} className="plugin-catalog-virtual-grid"
    data-plugin-list-scrolling={active && rows.isScrolling ? true : undefined}
    style={{ height: rows.getTotalSize(), position: 'relative' }}>
    {visible.map(row => <div key={row.key} ref={measureRow} data-index={row.index}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${row.start - margin}px)`,
        display: 'grid', gridTemplateColumns: groups?.[row.index]?.header !== undefined ? '1fr' : `repeat(${columns}, minmax(0, 1fr))`, columnGap: 'var(--space-8)', paddingBottom: 'var(--space-2)' }}>
      {groups?.[row.index]?.header !== undefined ? renderGroup?.(groups[row.index]!.header!) : indices(row.index).map(index =>
        <div key={index} className="min-w-0">{renderItem(index)}</div>)}
    </div>)}
  </div>;
}
