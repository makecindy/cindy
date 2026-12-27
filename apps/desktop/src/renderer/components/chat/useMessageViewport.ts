import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { observeProgrammaticScroll } from './observeProgrammaticScroll';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import { collectTabbables } from '@/lib/focusTraversal';
import { isPageTextAccessActive, subscribePageTextAccess } from '@/lib/pageTextAccess';
import { createLogger } from '@/lib/logger';
import { findViewportRange, MessageViewportGeometry } from './messageViewportGeometry';

export type MessageViewportEntry = { key: string; retain: boolean | 'nearby' };
type Options = {
  entries: readonly MessageViewportEntry[];
  scrollRef: RefObject<HTMLDivElement | null>;
  itemsRef: RefObject<HTMLDivElement | null>;
  followRef: RefObject<boolean>;
  initialAnchor?: string;
  prioritizeViewport?: boolean;
  ownerPositionsEntry?: boolean;
  minimumEntries?: number;
  initialHeights?: Record<string, number>;
  heightCacheKey?: string;
  onProgrammaticScroll?: () => void;
  runProgrammaticScroll?: (write: () => void) => void;
  disabled: boolean;
  connection?: number;
};
const ESTIMATE = 240;
const OVERSCAN = 600;
const UNMOUNT_HYSTERESIS = 64;
// Keep nearby image rows warm across short reversals without retaining the whole history.
const NEARBY_ROWS = 20;
const MAX_SYNC_RECONCILE_PASSES = 8;
const MAX_CACHED_HEIGHT_SESSIONS = 12;
const log = createLogger('MessageViewport');

type ViewportBoundReason = 'SYNC_RECONCILE_LIMIT' | 'BOUNDARY_OSCILLATION_PINNED';

const sessionHeightCache = new Map<string, Map<string, number>>();

function getSessionHeightCache(cacheKey: string | undefined, initialHeights: Record<string, number> | undefined): Map<string, number> {
  let map: Map<string, number>;
  if (cacheKey) {
    const existing = sessionHeightCache.get(cacheKey);
    if (existing) {
      sessionHeightCache.delete(cacheKey);
      sessionHeightCache.set(cacheKey, existing);
      map = existing;
    } else {
      map = new Map<string, number>();
      sessionHeightCache.set(cacheKey, map);
      if (sessionHeightCache.size > MAX_CACHED_HEIGHT_SESSIONS) {
        const oldest = sessionHeightCache.keys().next().value;
        if (oldest !== undefined) sessionHeightCache.delete(oldest);
      }
    }
  } else {
    map = new Map<string, number>();
  }
  if (initialHeights) {
    for (const [key, height] of Object.entries(initialHeights)) {
      if (Number.isFinite(height) && height > 0) map.set(key, height);
    }
  }
  return map;
}

export function clearMessageViewportHeightCache(cacheKey?: string): void {
  if (cacheKey) sessionHeightCache.delete(cacheKey);
  else sessionHeightCache.clear();
}

const hasSameEntryKeys = (keys: readonly string[], entries: readonly MessageViewportEntry[]) =>
  keys.length === entries.length && keys.every((key, index) => key === entries[index].key);

export function useMessageViewport(options: Options) {
  const small = options.entries.length < (options.minimumEntries ?? 0);
  const latest = useRef(options);
  latest.current = options;
  const loggedBoundReasons = useRef(new Set<ViewportBoundReason>());
  const logViewportBound = (reason: ViewportBoundReason) => {
    if (loggedBoundReasons.current.has(reason)) return;
    loggedBoundReasons.current.add(reason);
    log.warn('viewport reconcile bounded', { stage: 'viewport-reconcile', code: reason });
  };
  const [heightCache] = useState(() => getSessionHeightCache(options.heightCacheKey, options.initialHeights));
  const heights = useRef(heightCache);
  const connectedNodes = useRef<{ root: HTMLElement; items: HTMLElement } | null>(null);
  const retained = useRef(new Set<string>());
  const selectedRows = useRef(new Set<string>());
  const [accessibilitySupport, setAccessibilitySupport] = useState(
    () => window.electronAPI?.accessibilitySupport?.getSync() ?? false,
  );
  const accessibilitySupportRef = useRef(accessibilitySupport);
  const [keyboardOrSelection, setKeyboardOrSelection] = useState(false);
  const keyboardOrSelectionRef = useRef(false);
  const [keyboardRows, setKeyboardRows] = useState<ReadonlySet<string>>(() => new Set());
  const [pageTextAccess, setPageTextAccess] = useState(isPageTextAccessActive);
  const pageTextAccessRef = useRef(pageTextAccess);
  const virtualizationActive = !small && !options.disabled && !accessibilitySupport && !pageTextAccess && !keyboardOrSelection;
  const virtualizationActiveRef = useRef(virtualizationActive);
  virtualizationActiveRef.current = virtualizationActive;
  const forceReconcileRef = useRef(false);
  const wasVirtualizationActiveRef = useRef(virtualizationActive);
  const [initialWindow] = useState(() => {
    const { entries, initialAnchor, followRef } = options;
    const anchor = initialAnchor ? entries.findIndex(entry => entry.key === initialAnchor) : -1;
    const visibleOnly = virtualizationActive && !!options.prioritizeViewport && entries.length > 3 &&
      (initialAnchor ? anchor >= 0 : followRef.current);
    if (visibleOnly) {
      const start = initialAnchor ? anchor : entries.length - 3;
      return { start, end: start + 3, visibleOnly };
    }
    const index = initialAnchor ? Math.max(0, anchor) : Math.max(0, entries.length - 8);
    return { start: Math.max(0, index - 2), end: index + 8, visibleOnly };
  });
  const viewportOnly = useRef(initialWindow.visibleOnly);
  const [mounted, setMounted] = useState(() =>
    new Set(options.entries.slice(initialWindow.start, initialWindow.end).map(entry => entry.key)));
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const pendingAnchor = useRef<{
    key: string; offset: number; wasFollowing: boolean; atBottom: boolean; fromReconcile?: boolean;
  } | null>(null);
  const syncSettle = useRef<{
    passes: number; removed: Set<string>;
  } | null>(null);
  const stabilized = useRef<{
    keys: Set<string>; entryKeys: readonly string[]; top: number; width: number; height: number; viewportOnly: boolean;
  } | null>(null);
  const firstLayout = useRef(true);
  const internalScrollWrites = useRef(0);
  const lastSettledScroll = useRef<{ top: number; atBottom: boolean } | null>(null);
  const writeScrollTop = (root: HTMLElement, value: number) => {
    const apply = () => {
      internalScrollWrites.current += 1;
      try {
        root.scrollTop = value;
      } finally {
        internalScrollWrites.current -= 1;
      }
    };
    if (latest.current.runProgrammaticScroll) latest.current.runProgrammaticScroll(apply);
    else apply();
  };
  const measurement = useRef<{
    entries: readonly MessageViewportEntry[]; top: number; width: number; height: number; scrollHeight: number;
    itemsWidth: number; itemsHeight: number;
    lower: number; upper: number;
  } | null>(null);
  const mutations = useRef<MutationObserver | null>(null);
  const [geometry] = useState(() => new MessageViewportGeometry());
  const renderedVirtualizationActiveRef = useRef(virtualizationActive);
  if (renderedVirtualizationActiveRef.current !== virtualizationActive) {
    renderedVirtualizationActiveRef.current = virtualizationActive;
    syncSettle.current = null;
    stabilized.current = null;
    if (virtualizationActive) {
      const root = options.scrollRef.current;
      const items = options.itemsRef.current;
      if (root && items && root.clientHeight) geometry.refresh(root, items, heights.current);
      geometry.markStructurePending();
      measurement.current = null;
    }
  }
  const getViewportTopRow = useCallback(() => {
    const root = latest.current.scrollRef.current;
    const items = latest.current.itemsRef.current;
    if (!root || !items) return null;
    const records = mutations.current?.takeRecords();
    if (records?.length) geometry.mutations(records, items);
    if (geometry.invalid) measurement.current = null;
    const previousOrigin = geometry.origin;
    geometry.refresh(root, items, heights.current);
    if (geometry.origin !== previousOrigin) measurement.current = null;
    return geometry.range(root.scrollTop, root.clientHeight, 0).anchorElement;
  }, [geometry]);
  const needsReconcileRef = useRef<() => boolean>(() => true);
  const reconcileRef = useRef<(preserveAnchor?: boolean, sync?: boolean, target?: HTMLElement) => void>(() => {});
  const frame = useRef(0);
  const reconcileViewport = useCallback((target?: HTMLElement) => reconcileRef.current(true, false, target), []);
  const scheduleViewportReconcile = useCallback(() => {
    if (frame.current || !virtualizationActiveRef.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (viewportOnly.current && !firstLayout.current) {
        viewportOnly.current = false;
        measurement.current = null;
        stabilized.current = null;
      }
      reconcileRef.current(true, true);
    });
  }, []);
  const writeOwnedScrollTop = useCallback((value: number) => {
    const root = latest.current.scrollRef.current;
    if (!root) return;
    internalScrollWrites.current += 1;
    try {
      root.scrollTop = value;
    } finally {
      internalScrollWrites.current -= 1;
    }
  }, []);
  const syncViewport = useCallback(() => {
    reconcileRef.current(true, true);
  }, []);
  useEffect(() => () => {
    if (frame.current) cancelAnimationFrame(frame.current);
  }, []);

  const preserveTextAccessAnchor = useCallback(() => {
    const { scrollRef, itemsRef, followRef } = latest.current;
    const root = scrollRef.current;
    const items = itemsRef.current;
    if (!root || !items) return;
    const top = root.getBoundingClientRect().top;
    const row = Array.from(items.children).find(element => {
      const rect = element.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > top;
    }) as HTMLElement | undefined;
    if (row?.dataset.renderItemKey) pendingAnchor.current = {
      key: row.dataset.renderItemKey, offset: row.getBoundingClientRect().top - top,
      wasFollowing: followRef.current,
      atBottom: Math.abs(root.scrollHeight - root.scrollTop - root.clientHeight) <= 1,
    };
  }, []);

  useLayoutEffect(() => window.electronAPI?.accessibilitySupport?.onChanged(enabled => {
    if (enabled === accessibilitySupportRef.current) return;
    accessibilitySupportRef.current = enabled;
    preserveTextAccessAnchor();
    setAccessibilitySupport(enabled);
  }), [preserveTextAccessAnchor]);

  useLayoutEffect(() => {
    const update = () => {
      const next = isPageTextAccessActive();
      if (next === pageTextAccessRef.current) return;
      pageTextAccessRef.current = next;
      preserveTextAccessAnchor();
      setPageTextAccess(next);
    };
    const unsubscribe = subscribePageTextAccess(update);
    update();
    return unsubscribe;
  }, [preserveTextAccessAnchor]);

  useLayoutEffect(() => {
    if (wasVirtualizationActiveRef.current === virtualizationActive) return;
    wasVirtualizationActiveRef.current = virtualizationActive;
    if (!virtualizationActive) return;
    measurement.current = null;
    preserveTextAccessAnchor();
    scheduleViewportReconcile();
  }, [virtualizationActive, preserveTextAccessAnchor, scheduleViewportReconcile]);

  const connectViewport = () => {
    const root = options.scrollRef.current;
    const items = options.itemsRef.current;
    if (small || !root || !items) {
      syncSettle.current = null;
      stabilized.current = null;
      reconcileRef.current = () => {};
      return;
    }
    const initial = firstLayout.current;
    const positionEntry = () => {
      firstLayout.current = false;
      if (options.ownerPositionsEntry) return;
      if (options.followRef.current) writeScrollTop(root, root.scrollHeight);
      else if (options.initialAnchor) {
        const row = Array.from(items.children).find(e => (e as HTMLElement).dataset.renderItemKey === options.initialAnchor);
        if (row) writeScrollTop(root, root.scrollTop + row.getBoundingClientRect().top - root.getBoundingClientRect().top);
      }
    };
    if (initial && (!viewportOnly.current || root.clientHeight)) positionEntry();
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (anchor) {
      forceReconcileRef.current = true;
      if (options.followRef.current && (!anchor.wasFollowing || anchor.atBottom)) {
        if (Math.abs(root.scrollHeight - root.scrollTop - root.clientHeight) > 1) writeScrollTop(root, root.scrollHeight);
        lastSettledScroll.current = { top: root.scrollTop, atBottom: true };
      }
      else {
        const row = Array.from(items.children).find(e => (e as HTMLElement).dataset.renderItemKey === anchor.key);
        const delta = row ? row.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset : 0;
        if (Math.abs(delta) > 1) writeScrollTop(root, root.scrollTop + delta);
        lastSettledScroll.current = {
          top: root.scrollTop,
          atBottom: Math.abs(root.scrollHeight - root.scrollTop - root.clientHeight) <= 1,
        };
      }
      if (anchor.fromReconcile && stabilized.current) stabilized.current.top = root.scrollTop;
    }
    const needsReconcile = () => {
      const records = mutations.current?.takeRecords();
      if (records?.length) {
        geometry.mutations(records, items);
        if (geometry.invalid) measurement.current = null;
      }
      const cached = measurement.current;
      const position = root.scrollTop;
      return !cached || geometry.invalid || cached.entries !== latest.current.entries ||
        cached.width !== root.clientWidth || cached.height !== root.clientHeight ||
        cached.itemsWidth !== items.clientWidth || cached.itemsHeight !== items.clientHeight ||
        cached.scrollHeight !== root.scrollHeight ||
        !(position === cached.top || (position > cached.lower && position < cached.upper));
    };
    needsReconcileRef.current = needsReconcile;
    const reconcile = (preserveAnchor = true, sync = false, target?: HTMLElement, continuingSync = false) => {
      if (!virtualizationActiveRef.current) {
        if (!forceReconcileRef.current) {
          syncSettle.current = null;
          return;
        }
        forceReconcileRef.current = false;
      }
      if (!root.clientHeight || !needsReconcile()) {
        syncSettle.current = null;
        return;
      }
      if (firstLayout.current) positionEntry();
      const current = latest.current;
      const prevSettled = lastSettledScroll.current;
      const position = root.scrollTop;
      geometry.refresh(root, items, heights.current);
      const overscan = viewportOnly.current ? 0 : OVERSCAN;
      const { keys, lower, upper, anchor: viewportAnchor } = geometry.range(position, root.clientHeight, overscan);
      if (viewportOnly.current) scheduleViewportReconcile();
      const firstVisible = viewportOnly.current && viewportAnchor ? keys.indexOf(viewportAnchor.key) : 0;
      const next = new Set(firstVisible > 0 ? keys.slice(firstVisible) : keys);
      const relative = position - geometry.origin;
      const keepRange = findViewportRange(
        geometry.tops,
        geometry.bottoms,
        relative - overscan - UNMOUNT_HYSTERESIS,
        relative + root.clientHeight + overscan + UNMOUNT_HYSTERESIS,
      );
      for (let index = keepRange.start; index < keepRange.end; index++) {
        const key = geometry.keys[index];
        if (key && mountedRef.current.has(key)) next.add(key);
      }
      const pin = stabilized.current;
      if (
        pin && (
          !hasSameEntryKeys(pin.entryKeys, current.entries) ||
          pin.width !== root.clientWidth ||
          pin.height !== root.clientHeight ||
          pin.viewportOnly !== viewportOnly.current ||
          Math.abs(pin.top - position) > UNMOUNT_HYSTERESIS
        )
      ) {
        stabilized.current = null;
      }
      const domKeys = new Set(geometry.keys);
      for (const key of selectedRows.current) next.add(key);
      for (let index = 0; index < current.entries.length; index++) {
        const entry = current.entries[index]!;
        if (
          entry.retain === true ||
          (entry.retain === 'nearby' && !viewportOnly.current &&
            index >= keepRange.start - NEARBY_ROWS && index < keepRange.end + NEARBY_ROWS) ||
          retained.current.has(entry.key) ||
          stabilized.current?.keys.has(entry.key) ||
          (mountedRef.current.has(entry.key) && !domKeys.has(entry.key))
        ) {
          next.add(entry.key);
        }
      }
      const activeSettle = continuingSync && syncSettle.current ? syncSettle.current : null;
      let pinnedBoundary = false;
      const pinKey = (key: string) => {
        if (!stabilized.current) {
          stabilized.current = {
            keys: new Set(),
            entryKeys: current.entries.map(entry => entry.key),
            top: position,
            width: root.clientWidth,
            height: root.clientHeight,
            viewportOnly: viewportOnly.current,
          };
        }
        stabilized.current.keys.add(key);
        pinnedBoundary = true;
      };
      if (activeSettle && activeSettle.passes > 0) {
        for (const key of activeSettle.removed) {
          if (next.has(key)) pinKey(key);
        }
      }
      if (pinnedBoundary) logViewportBound('BOUNDARY_OSCILLATION_PINNED');
      measurement.current = { entries: current.entries, top: position,
        width: root.clientWidth, height: root.clientHeight, scrollHeight: root.scrollHeight,
        itemsWidth: items.clientWidth, itemsHeight: items.clientHeight,
        lower, upper };
      const nowAtBottom = Math.abs(root.scrollHeight - position - root.clientHeight) <= 1;
      const wasAtBottomBeforeGrowth = Boolean(
        prevSettled && prevSettled.atBottom && position === prevSettled.top,
      );
      lastSettledScroll.current = { top: position, atBottom: nowAtBottom };
      if (next.size === mountedRef.current.size && [...next].every(key => mountedRef.current.has(key))) {
        syncSettle.current = null;
        return;
      }
      const settle = activeSettle ?? { passes: 0, removed: new Set<string>() };
      const previousMounted = mountedRef.current;
      for (const key of previousMounted) if (!next.has(key)) settle.removed.add(key);
      settle.passes += 1;
      const anchor = target?.dataset.renderItemKey && target.parentElement === items
        ? { key: target.dataset.renderItemKey, offset: target.getBoundingClientRect().top - root.getBoundingClientRect().top }
        : viewportAnchor;
      if (preserveAnchor && anchor) {
        pendingAnchor.current = {
          ...anchor,
          wasFollowing: current.followRef.current,
          atBottom: nowAtBottom || wasAtBottomBeforeGrowth,
          fromReconcile: true,
        };
        syncSettle.current = settle;
      } else {
        syncSettle.current = null;
      }
      mountedRef.current = next;
      if (sync) flushSync(() => setMounted(next));
      else setMounted(next);
    };
    reconcileRef.current = (preserveAnchor = true, sync = false, target?: HTMLElement) =>
      reconcile(preserveAnchor, sync, target, false);
    if ((initial && !options.ownerPositionsEntry) || anchor) {
      const continuing = Boolean(anchor?.fromReconcile);
      if (continuing && syncSettle.current && syncSettle.current.passes >= MAX_SYNC_RECONCILE_PASSES) {
        logViewportBound('SYNC_RECONCILE_LIMIT');
        syncSettle.current = null;
        measurement.current = null;
        scheduleViewportReconcile();
      } else {
        reconcile(!initial || (viewportOnly.current && options.followRef.current), false, undefined, continuing);
      }
    } else {
      syncSettle.current = null;
      scheduleViewportReconcile();
    }
  };
  useLayoutEffect(connectViewport);

  useLayoutEffect(() => {
    const root = options.scrollRef.current;
    const items = options.itemsRef.current;
    if (small || !root || !items) return;
    connectedNodes.current = { root, items };
    const stopObservingWrites = observeProgrammaticScroll(root, () => {
      latest.current.onProgrammaticScroll?.();
      reconcileRef.current(true, true);
    }, () => internalScrollWrites.current > 0);
    const schedule = scheduleViewportReconcile;
    const onScroll = () => scheduleViewportReconcile();
    const retainInteraction = (event: Event) => {
      const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-render-item-key]') : null;
      if (row && items.contains(row) && row.dataset.renderItemKey) {
        retained.current.add(row.dataset.renderItemKey);
        measurement.current = null;
      }
    };
    let keyboardRowsTimer: ReturnType<typeof setTimeout> | undefined;
    let selectAllTimer: ReturnType<typeof setTimeout> | undefined;
    const setTextAccess = (enabled: boolean) => {
      if (keyboardOrSelectionRef.current === enabled) return;
      keyboardOrSelectionRef.current = enabled;
      preserveTextAccessAnchor();
      setKeyboardOrSelection(enabled);
    };
    const rowAt = (node: Node) => {
      const element = node instanceof Element ? node : node.parentElement;
      const row = element?.closest<HTMLElement>('[data-render-item-key]');
      return row?.parentElement === items ? row : null;
    };
    let firstSelected: HTMLElement | null = null;
    let lastSelected: HTMLElement | null = null;
    const updateSelection = () => {
      const value = document.getSelection();
      let first: HTMLElement | null = null;
      let last: HTMLElement | null = null;
      let fullAccess = false;
      if (value && !value.isCollapsed) {
        for (let index = 0; index < value.rangeCount; index++) {
          const range = value.getRangeAt(index);
          if (!range.intersectsNode(items)) continue;
          first = rowAt(range.startContainer);
          last = rowAt(range.endContainer);
          fullAccess = !first || !last || value.rangeCount > 1;
          break;
        }
      }
      if (fullAccess) first = last = null;
      if (first !== firstSelected || last !== lastSelected) {
        firstSelected = first;
        lastSelected = last;
        selectedRows.current.clear();
        for (let row: Element | null = first; row; row = row.nextElementSibling) {
          const key = row.getAttribute('data-render-item-key');
          if (key) selectedRows.current.add(key);
          if (row === last) break;
        }
        measurement.current = null;
        schedule();
      }
      setTextAccess(fullAccess);
    };
    const clearKeyboardRowsOutside = () => {
      if (!root.contains(document.activeElement)) setKeyboardRows(previous => previous.size ? new Set() : previous);
    };
    const settleKeyboardRows = () => {
      clearTimeout(keyboardRowsTimer);
      keyboardRowsTimer = setTimeout(clearKeyboardRowsOutside, 0);
    };
    const updateTextAccess = () => {
      updateSelection();
      clearKeyboardRowsOutside();
    };
    const onSelectionChange = (event: Event) => {
      if (event.target !== document) return;
      clearTimeout(selectAllTimer);
      updateTextAccess();
    };
    const prepareTabDestination = (reverse: boolean) => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return;
      for (let remaining = latest.current.entries.length; remaining > 0; remaining--) {
        const candidates = collectTabbables(document, element =>
          items.contains(element) && element.hasAttribute('data-message-placeholder'));
        candidates.sort((a, b) => (a.tabIndex > 0 ? a.tabIndex : Infinity) -
          (b.tabIndex > 0 ? b.tabIndex : Infinity));
        const index = candidates.indexOf(active);
        const next = index >= 0 ? candidates[index + (reverse ? -1 : 1)] :
          (reverse ? [...candidates].reverse() : candidates).find(element =>
            Boolean(active.compareDocumentPosition(element) &
              (reverse ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING)));
        if (!next || !items.contains(next) || !next.hasAttribute('data-message-placeholder')) return;
        const key = next.dataset.renderItemKey;
        if (!key) return;
        flushSync(() => {
          preserveTextAccessAnchor();
          setKeyboardRows(previous => new Set([...previous, key]));
        });
      }
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Tab') {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        prepareTabDestination(event.shiftKey);
        settleKeyboardRows();
        return;
      }
      if (event.altKey || !(event.ctrlKey || event.metaKey)
        || event.key.toLowerCase() !== 'a' || isEditableKeyboardTarget(event.target)) return;
      flushSync(() => setTextAccess(true));
      clearTimeout(selectAllTimer);
      selectAllTimer = setTimeout(updateTextAccess, 0);
    };
    const invalidate = (records: MutationRecord[]) => {
      geometry.mutations(records, items);
      if (!geometry.invalid) return;
      measurement.current = null;
      schedule();
    };
    const observer = new ResizeObserver(entries => {
      for (const entry of entries ?? []) {
        if (entry.target !== root && entry.target !== items) {
          geometry.resize(entry.target as HTMLElement, entry.borderBoxSize?.[0]?.blockSize);
        }
      }
      if (needsReconcileRef.current()) schedule();
    });
    observer.observe(items);
    observer.observe(root);
    geometry.observe(observer);
    const mutationObserver = new MutationObserver(invalidate);
    mutations.current = mutationObserver;
    mutationObserver.observe(items, { subtree: true, childList: true, characterData: true });
    root.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('pointerdown', retainInteraction, true);
    root.addEventListener('focusin', retainInteraction);
    root.addEventListener('keydown', retainInteraction, true);
    window.addEventListener('keydown', keyboard);
    window.addEventListener('pointerdown', settleKeyboardRows, true);
    document.addEventListener('focusin', settleKeyboardRows);
    document.addEventListener('focusout', settleKeyboardRows);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      connectedNodes.current = null;
      geometry.markStructurePending();
      stopObservingWrites();
      selectedRows.current.clear();
      clearTimeout(keyboardRowsTimer);
      clearTimeout(selectAllTimer);
      observer.disconnect();
      geometry.observe(null);
      mutationObserver.disconnect();
      mutations.current = null;
      measurement.current = null;
      syncSettle.current = null;
      stabilized.current = null;
      root.removeEventListener('scroll', onScroll);
      root.removeEventListener('pointerdown', retainInteraction, true);
      root.removeEventListener('focusin', retainInteraction);
      root.removeEventListener('keydown', retainInteraction, true);
      window.removeEventListener('keydown', keyboard);
      window.removeEventListener('pointerdown', settleKeyboardRows, true);
      document.removeEventListener('focusin', settleKeyboardRows);
      document.removeEventListener('focusout', settleKeyboardRows);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [options.scrollRef, options.itemsRef, options.connection, small, preserveTextAccessAnchor, scheduleViewportReconcile, geometry]);

  const isConnectedTo = useCallback(
    (root: HTMLElement, items: HTMLElement) =>
      connectedNodes.current?.root === root && connectedNodes.current?.items === items,
    [],
  );

  return {
    isConnectedTo,
    getViewportTopRow,
    connectViewport,
    reconcileViewport,
    syncViewport,
    writeOwnedScrollTop,
    shouldMount: (entry: MessageViewportEntry) => small || options.disabled || accessibilitySupport || pageTextAccess || keyboardOrSelection || entry.retain === true ||
      retained.current.has(entry.key) || selectedRows.current.has(entry.key) || keyboardRows.has(entry.key) || mounted.has(entry.key),
    placeholderHeight: (key: string) => heights.current.get(key) ?? ESTIMATE,
  };
}
