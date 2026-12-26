import { hasReadableGroupMention } from '@cindy/maker-shared/botGroupMentions';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';

type RowBounds = { top: number; bottom: number };
type MeasurableList = {
  data: readonly { key: string }[];
  elementAtIndex?: (index: number) => { getBoundingClientRect?: () => RowBounds | undefined } | undefined;
};

export function measuredMessageRowVisible(
  state: MeasurableList | undefined, key: string, index: number, viewport: RowBounds | undefined,
  topInset: number, bottomInset: number, threshold: number,
): boolean | undefined {
  if (!state) return undefined;
  if (state.data[index]?.key !== key) return false;
  if (!state.elementAtIndex) return undefined;
  const view = state.elementAtIndex(index);
  if (!view) return false;
  if (!viewport) return undefined;
  const bounds = view.getBoundingClientRect?.();
  if (!bounds) return undefined;
  const top = Math.max(bounds.top, viewport.top + Math.max(0, topInset));
  const bottom = Math.min(bounds.bottom, viewport.bottom - Math.max(0, bottomInset));
  const size = Math.min(bounds.bottom - bounds.top, viewport.bottom - viewport.top);
  return size > 0 && bottom > top && (bottom - top) * 100 >= size * threshold;
}

export class MessageListVisibility {
  private readonly viewportListeners = new Set<() => void>();
  constructor(readonly viewport?: () => { top: number; bottom: number } | undefined) {}

  onViewportChange(listener: () => void): () => void {
    this.viewportListeners.add(listener);
    return () => { this.viewportListeners.delete(listener); };
  }

  viewportChanged(): void {
    for (const listener of this.viewportListeners) listener();
  }

  private readonly oversized = new Set<string>();

  updateOversized(key: string, onScreen: boolean): void {
    if (onScreen === this.oversized.has(key)) return;
    if (onScreen) this.oversized.add(key);
    else this.oversized.delete(key);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  isOnScreen(key: string): boolean {
    return this.isVisible(key) || this.oversized.has(key);
  }

  private visibleKeys: Set<string> | undefined;
  private listeners = new Map<string, Set<() => void>>();

  visibilityOf(key: string): boolean | undefined {
    return this.visibleKeys?.has(key);
  }

  isVisible(key: string): boolean {
    return this.visibilityOf(key) ?? false;
  }

  subscribe(key: string, listener: () => void): () => void {
    let listeners = this.listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  update(viewableItems: readonly { key: string; isViewable: boolean }[]): void {
    const next = new Set(viewableItems.filter(item => item.isViewable).map(item => item.key));
    const changed = new Set(this.visibleKeys ? [...this.visibleKeys, ...next] : this.listeners.keys());
    for (const key of changed) {
      if (this.visibleKeys?.has(key) === next.has(key)) changed.delete(key);
    }
    this.visibleKeys = next;
    for (const key of changed) {
      for (const listener of this.listeners.get(key) ?? []) listener();
    }
  }
}

export const MessageListVisibilityContext = createContext<MessageListVisibility | null>(null);
export const MessageListItemViewableContext = createContext<boolean | null>(null);
export const MessageListItemInViewportContext = createContext<boolean | null>(null);

export function useMessageListItemVisible(key: string, override?: MessageListVisibility | null): boolean {
  const parent = useContext(MessageListVisibilityContext);
  return useRowVisibilitySnapshot(override ?? parent, key, false) === true;
}

export function useRowVisibilitySnapshot(store: MessageListVisibility | null, key: string, initial?: boolean): boolean | undefined {
  const subscribe = useCallback((listener: () => void) => store?.subscribe(key, listener) ?? (() => {}), [store, key]);
  const getSnapshot = useCallback(() => store?.visibilityOf(key) ?? initial, [store, key, initial]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

type ScrollMessageLayout = { y: number; height: number };

export class ScrollViewMessageVisibility extends MessageListVisibility {
  private readable = new MessageListVisibility();
  isReadable(key: string): boolean { return this.readable.isVisible(key); }
  subscribeReadable(key: string, listener: () => void): () => void { return this.readable.subscribe(key, listener); }
  layoutFor(key: string) { return this.layouts.get(key); }

  private layouts = new Map<string, ScrollMessageLayout>();
  private offsetY = 0;
  private height = 0;
  private active = true;
  private topInset = 0;

  setActive(active: boolean, topInset = 0): void {
    this.topInset = topInset;
    this.active = active;
    this.refresh();
  }

  setViewport(offsetY: number, height: number): void {
    this.offsetY = offsetY;
    this.height = height;
    this.viewportChanged();
    this.refresh();
  }

  setHeight(height: number): void {
    this.height = height;
    this.viewportChanged();
    this.refresh();
  }

  setLayout(key: string, layout: ScrollMessageLayout): void {
    this.layouts.set(key, layout);
    this.refresh();
  }

  retain(keys: readonly string[]): void {
    const retained = new Set(keys);
    for (const key of this.layouts.keys()) if (!retained.has(key)) this.layouts.delete(key);
    this.refresh();
  }

  private viewableLayouts(test: (layout: ScrollMessageLayout) => boolean) {
    const viewable: { key: string; isViewable: true }[] = [];
    if (!this.active) return viewable;
    this.layouts.forEach((layout, key) => {
      if (layout.height > 0 && test(layout)) viewable.push({ key, isViewable: true });
    });
    return viewable;
  }

  private refresh(): void {
    this.readable.update(this.viewableLayouts(layout => hasReadableGroupMention(
      Math.max(0, Math.min(this.offsetY + this.height, layout.y + layout.height) - Math.max(this.offsetY + this.topInset, layout.y)),
      layout.height, this.height - this.topInset,
    )));
    this.update(this.viewableLayouts(layout => this.height > this.topInset
      && layout.y < this.offsetY + this.height && layout.y + layout.height > this.offsetY + this.topInset));
  }
}

export function useScrollViewMessageVisibility(scope: string, keys: readonly string[], active = true, topInset = 0): ScrollViewMessageVisibility {
  const store = useMemo(() => new ScrollViewMessageVisibility(), [scope]);
  useLayoutEffect(() => {
    store.setActive(active, topInset);
    return () => store.setActive(false);
  }, [store, active, topInset]);
  useEffect(() => store.retain(keys), [store, keys]);
  return store;
}
