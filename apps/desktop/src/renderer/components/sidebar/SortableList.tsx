import { useEffect, useMemo, useRef, useState, type AriaRole, type ReactNode } from 'react';
import Sortable, { type SortableEvent } from 'sortablejs';

let externalAbortRequested = false;
let lastSortEndedAt = Number.NEGATIVE_INFINITY;
export function isSortableSettling(now: number, settleMs: number): boolean {
  return Sortable.active != null || now - lastSortEndedAt < settleMs;
}

export function isSortableCancellationRequested(): boolean {
  return externalAbortRequested;
}

export function cancelActiveSortable(scope?: string): void {
  const dragged = Sortable.dragged;
  if (!Sortable.active && !dragged) return;
  if (scope && !dragged?.closest(scope)) return;
  externalAbortRequested = true;
  try {
    try {
      document.dispatchEvent(new PointerEvent('pointercancel'));
    } catch {
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    }
    if (dragged && Sortable.active && Sortable.dragged === dragged) {
      dragged.dispatchEvent(new Event('dragend'));
    }
  } finally {
    externalAbortRequested = false;
  }
}

export interface SortableReorderMove {
  movedId: string;
  oldIndex: number;
  newIndex: number;
  newOrderIds: string[];
}

export interface SortableListProps<T> {
  items: readonly T[];
  getId: (item: T) => string;
  onReorder: (newOrderIds: string[]) => void;
  onReorderMove?: (move: SortableReorderMove) => void;
  renderItem?: (item: T, index: number) => ReactNode;
  renderChildren?: (items: readonly T[]) => ReactNode;
  disabled?: boolean;
  sortScope?: string;
  reducedMotion?: boolean;
  handle?: string;
  onDragActiveChange?: (active: boolean) => void;
  filter?: string;
  forceFallback?: boolean;
  revertOnSpill?: boolean;
  fallbackTolerance?: number;
  className?: string;
  rowClassName?: string;
  role?: AriaRole;
  ariaLabel?: string;
}

const DEFAULT_FILTER = 'button, input, textarea, select, a, [data-no-drag]';

const SORTING_BODY_CLASS = 'xdt-sorting';
const SORTABLE_CONTENT_CONTAINER_ID = 'sortable-content';

export function SortableList<T>({
  items,
  getId,
  onReorder,
  onReorderMove,
  renderItem,
  renderChildren,
  disabled = false,
  sortScope,
  reducedMotion = false,
  handle,
  onDragActiveChange,
  filter,
  forceFallback = true,
  revertOnSpill = false,
  fallbackTolerance = 4,
  className,
  rowClassName,
  role,
  ariaLabel,
}: SortableListProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sortableRef = useRef<Sortable | null>(null);

  const itemsRef = useRef(items);
  const getIdRef = useRef(getId);
  const onReorderRef = useRef(onReorder);
  const onReorderMoveRef = useRef(onReorderMove);
  const onDragActiveChangeRef = useRef(onDragActiveChange);
  itemsRef.current = items;
  getIdRef.current = getId;
  onReorderRef.current = onReorder;
  onReorderMoveRef.current = onReorderMove;
  onDragActiveChangeRef.current = onDragActiveChange;

  const abortNextEndRef = useRef(false);
  const nativeDropDispositionRef = useRef<'internal' | 'external' | null>(null);
  const dragStartItemsRef = useRef<readonly T[] | null>(null);
  const nativeDragStartedRef = useRef(false);
  const [dragFrozen, setDragFrozen] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const instance = Sortable.create(el, {
      animation: reducedMotion ? 0 : 150,
      disabled,
      handle,
      filter: filter ?? DEFAULT_FILTER,
      preventOnFilter: false,
      ghostClass: 'xdt-sortable-ghost',
      chosenClass: '',
      dragClass: 'xdt-sortable-drag',
      forceFallback,
      revertOnSpill,
      fallbackOnBody: true,
      fallbackTolerance,
      setData: (dataTransfer, dragEl) => {
        dataTransfer.setData('Text', '');
        const rect = dragEl.getBoundingClientRect();
        dataTransfer.setDragImage(
          dragEl,
          Math.min(24, Math.max(0, rect.width / 2)),
          Math.min(24, Math.max(0, rect.height / 2)),
        );
      },
      onStart: () => {
        nativeDropDispositionRef.current = null;
        dragStartItemsRef.current = itemsRef.current;
        setDragFrozen(true);
        document.body.classList.add(SORTING_BODY_CLASS);
        onDragActiveChangeRef.current?.(true);
      },
      onEnd: (evt: SortableEvent) => {
        const dragStartItems = dragStartItemsRef.current;
        dragStartItemsRef.current = null;
        const nativeDragStarted = nativeDragStartedRef.current;
        nativeDragStartedRef.current = false;
        setDragFrozen(false);
        lastSortEndedAt = performance.now();
        document.body.classList.remove(SORTING_BODY_CLASS);
        onDragActiveChangeRef.current?.(false);

        const aborted = abortNextEndRef.current || externalAbortRequested;
        abortNextEndRef.current = false;
        const dropDisposition = nativeDropDispositionRef.current;
        nativeDropDispositionRef.current = null;

        const oldIndex = evt.oldIndex;
        const newIndex = evt.newIndex;

        const parent = evt.from;
        if (parent && evt.item && oldIndex != null) {
          evt.item.parentNode?.removeChild(evt.item);
          const refNode = parent.children[oldIndex] ?? null;
          parent.insertBefore(evt.item, refNode);
        }

        const nativeGesture = nativeDragStarted || dropDisposition !== null;
        if (aborted || (!forceFallback && nativeGesture && dropDisposition !== 'internal')) return;
        if (oldIndex == null || newIndex == null || oldIndex === newIndex) return;

        const currentItems = dragStartItems ?? itemsRef.current;
        const idOf = getIdRef.current;
        if (oldIndex >= currentItems.length || newIndex >= currentItems.length) return;

        const nextIds = currentItems.map((it) => idOf(it));
        const [moved] = nextIds.splice(oldIndex, 1);
        if (moved == null) return;
        nextIds.splice(newIndex, 0, moved);
        if (onReorderMoveRef.current) {
          onReorderMoveRef.current({ movedId: moved, oldIndex, newIndex, newOrderIds: nextIds });
        } else {
          onReorderRef.current(nextIds);
        }
      },
    });
    sortableRef.current = instance;

    const markDropDisposition = (event: Event) => {
      if (Sortable.active !== instance) return;
      const target = event.target;
      nativeDropDispositionRef.current =
        target instanceof Node && el.contains(target) ? 'internal' : 'external';
    };
    const markNativeDragStart = () => {
      if (Sortable.active !== instance) return;
      nativeDragStartedRef.current = true;
    };
    document.addEventListener('dragstart', markNativeDragStart, true);
    document.addEventListener('drop', markDropDisposition, true);

    const abortIfActive = () => {
      if (Sortable.active !== instance) return;
      abortNextEndRef.current = true;
      try {
        document.dispatchEvent(new PointerEvent('pointercancel'));
      } catch {
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') abortIfActive();
    };
    window.addEventListener('blur', abortIfActive);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('blur', abortIfActive);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('dragstart', markNativeDragStart, true);
      document.removeEventListener('drop', markDropDisposition, true);
      if (!Sortable.active || Sortable.active === instance) {
        document.body.classList.remove(SORTING_BODY_CLASS);
      }
      dragStartItemsRef.current = null;
      setDragFrozen(false);
      onDragActiveChangeRef.current?.(false);
      instance.destroy();
      sortableRef.current = null;
    };
  }, []);

  useEffect(() => {
    const sortable = sortableRef.current;
    if (!sortable) return;
    sortable.option('disabled', disabled);
    sortable.option('animation', reducedMotion ? 0 : 150);
    sortable.option('handle', handle ?? '');
    sortable.option('filter', filter ?? DEFAULT_FILTER);
    sortable.option('fallbackTolerance', fallbackTolerance);
  }, [disabled, reducedMotion, handle, filter, fallbackTolerance]);

  const renderedItems = dragFrozen ? dragStartItemsRef.current ?? items : items;
  const children = useMemo(
    () => {
      if (renderChildren) return renderChildren(renderedItems);
      return renderedItems.map((item, index) => {
        const id = getId(item);
        return (
          <div
            key={id}
            data-sortable-id={id}
            className={rowClassName ? `xdt-sortable-row ${rowClassName}` : 'xdt-sortable-row'}
          >
            {renderItem ? renderItem(item, index) : null}
          </div>
        );
      });
    },
    [renderedItems, getId, renderItem, renderChildren, rowClassName],
  );

  return (
    <div
      ref={containerRef}
      data-sortable-scope={sortScope}
      data-sortable-id={renderChildren ? SORTABLE_CONTENT_CONTAINER_ID : undefined}
      data-sortable-native-dnd={forceFallback ? undefined : 'true'}
      role={role}
      aria-label={ariaLabel}
      className={className}
    >
      {children}
    </div>
  );
}
