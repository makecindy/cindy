import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

type SectionBudget = { autoExtent: number; overflow?: number };
export type SetSectionBudget = (key: string, budget?: SectionBudget) => void;
const AUTOMATIC_MAX_HEIGHT = '45%';
const MIN_SECTION_HEIGHT = 80;
const SECTION_HEADER = 32 + 12;
const LIST_PADDING = 8;

export function useSidebarSpace(upperRef: RefObject<HTMLDivElement | null> | undefined, owner: string | null) {
  const list = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const [budgets, setBudgets] = useState(() => new Map<string, SectionBudget>());
  const setSectionBudget = useCallback<SetSectionBudget>((key, budget) => {
    setBudgets(current => {
      const previous = current.get(key);
      if (previous?.autoExtent === budget?.autoExtent && previous?.overflow === budget?.overflow) return current;
      const next = new Map(current);
      if (budget === undefined) next.delete(key);
      else next.set(key, budget);
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    const sections = list.current;
    const upper = upperRef?.current;
    if (!owner || !sections || !upper) return;
    const measure = () => {
      const height = Math.round(upper.getBoundingClientRect().height + sections.getBoundingClientRect().height);
      if (height > 0) setAvailable(height);
      setContentHeight(sections.scrollHeight);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(upper);
    observer.observe(sections);
    if (sections.firstElementChild) observer.observe(sections.firstElementChild);
    return () => observer.disconnect();
  }, [upperRef, owner]);
  const limit = Math.floor(available * 0.8);
  let autoExtent = 0;
  let overflow = Infinity;
  for (const budget of budgets.values()) {
    autoExtent += budget.autoExtent;
    if (budget.overflow !== undefined) overflow = Math.min(overflow, budget.overflow);
  }
  const manual = overflow !== Infinity;
  const hiddenAuto = manual ? Math.min(overflow, autoExtent) : 0;
  useLayoutEffect(() => {
    if (hiddenAuto && list.current) setContentHeight(list.current.scrollHeight);
  }, [budgets, hiddenAuto]);
  const requestedHeight = hiddenAuto ? Math.max(0, Math.ceil(contentHeight - hiddenAuto)) : limit;
  const maxHeight = manual && available
    ? `${Math.min(limit, requestedHeight)}px`
    : AUTOMATIC_MAX_HEIGHT;
  return { list, available, limit, maxHeight, setSectionBudget };
}

export function readSavedRatio(storage: Pick<Storage, 'getItem'>, key: string) {
  try {
    const ratio = Number(storage.getItem(key));
    if (ratio > 0 && ratio <= 1) return ratio;
  } catch { }
}
const readRatio = (key: string) => readSavedRatio(localStorage, key);

function visibleBodyHeight(element: HTMLElement, viewport?: HTMLElement | null) {
  if (!viewport) return element.clientHeight;
  const bounds = element.getBoundingClientRect();
  const top = viewport.getBoundingClientRect().top + viewport.clientTop;
  const bottomPadding = parseFloat(getComputedStyle(viewport).paddingBottom) || 0;
  const bottom = top + viewport.clientHeight - bottomPadding;
  return Math.max(0, Math.min(bounds.bottom, bottom) - Math.max(bounds.top, top));
}

export function useSidebarSectionSize(key: string, available: number, limit: number, active: boolean, label: string,
  viewportRef?: RefObject<HTMLDivElement | null>, setSectionBudget?: SetSectionBudget) {
  const [ratio, setRatio] = useState(() => readRatio(key));
  const [reservedOverflow, setReservedOverflow] = useState<number>();
  const latestKey = useRef(key);
  latestKey.current = key;
  const [preview, setPreview] = useState<number>();
  const [measured, setMeasured] = useState(0);
  const [bodyExtent, setBodyExtent] = useState(0);
  const [viewViewport, setViewViewport] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; start: number; height: number; overflow: number } | null>(null);
  const cancel = useCallback(() => {
    drag.current = null;
    setPreview(undefined);
  }, []);
  useLayoutEffect(() => {
    setRatio(readRatio(key));
    setReservedOverflow(undefined);
    cancel();
  }, [key, cancel]);
  const maximum = Math.max(1, limit - SECTION_HEADER - LIST_PADDING);
  const minimum = Math.min(MIN_SECTION_HEIGHT, maximum);
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)));
  const height = available ? preview ?? (ratio === undefined ? undefined : clamp(available * ratio)) : undefined;
  const current = height ?? clamp(measured);
  const autoHeight = height === undefined;
  const resizeStart = (element: HTMLDivElement) => height ?? clamp(visibleBodyHeight(element, viewportRef?.current));
  const reserveOverflow = () => {
    if (reservedOverflow !== undefined) return reservedOverflow;
    const viewport = viewportRef?.current;
    if (!viewport || !viewViewport) return 0;
    const hiddenBody = autoHeight ? viewViewport.getBoundingClientRect().height - visibleBodyHeight(viewViewport, viewport) : 0;
    return Math.max(0, Math.round(viewport.scrollHeight - viewport.clientHeight - hiddenBody));
  };
  const autoExtent = autoHeight ? bodyExtent : 0;
  const overflow = autoHeight ? undefined : drag.current?.overflow ?? reservedOverflow ?? 0;
  useLayoutEffect(() => {
    if (!active || !viewViewport || !setSectionBudget) return;
    setSectionBudget(key, { autoExtent, overflow });
    return () => setSectionBudget(key);
  }, [active, autoExtent, overflow, key, setSectionBudget, viewViewport]);
  useLayoutEffect(() => {
    if (!active || !viewViewport) {
      cancel();
      return;
    }
    const viewport = viewportRef?.current;
    const measureVisible = () => setMeasured(visibleBodyHeight(viewViewport, viewport));
    const measure = () => {
      setBodyExtent(viewViewport.getBoundingClientRect().height);
      measureVisible();
    };
    if (!autoHeight) return;
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(viewViewport);
    if (viewViewport.parentElement) observer?.observe(viewViewport.parentElement);
    if (viewport) {
      observer?.observe(viewport);
      viewport.addEventListener('scroll', measureVisible, { passive: true });
    }
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener('scroll', measureVisible);
    };
  }, [active, autoHeight, key, viewViewport, viewportRef, cancel]);

  function commit(pixels?: number, overflow?: number) {
    if (!available) return;
    const next = pixels === undefined ? undefined : clamp(pixels) / available;
    setReservedOverflow(overflow);
    setRatio(next);
    try {
      if (next === undefined) localStorage.removeItem(latestKey.current);
      else localStorage.setItem(latestKey.current, String(next));
    } catch { }
  }
  const handle = active && available > 0 && viewViewport !== null && (
    <div role="separator" aria-orientation="horizontal" aria-label={label} tabIndex={0}
      aria-valuemin={Math.round(Math.min(minimum, current) / available * 100)}
      aria-valuemax={Math.round(maximum / available * 100)} aria-valuenow={Math.round(current / available * 100)}
      className="group flex h-3 touch-none cursor-row-resize select-none items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      onDoubleClick={() => commit()}
      onKeyDown={event => {
        if (event.key === 'Escape' && drag.current) cancel();
        else if (drag.current) return;
        else if (event.key === 'Enter') commit();
        else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const start = resizeStart(viewViewport);
          commit(start + (event.key === 'ArrowUp' ? 8 : -8), reserveOverflow());
        } else if (event.key === 'Home' || event.key === 'End') {
          commit(event.key === 'Home' ? minimum : maximum, reserveOverflow());
        }
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const height = resizeStart(viewViewport);
        drag.current = { pointer: event.pointerId, start: event.clientY, height, overflow: reserveOverflow() };
      }}
      onPointerMove={event => {
        const origin = drag.current;
        if (origin?.pointer === event.pointerId)
          setPreview(origin.start === event.clientY ? undefined : clamp(origin.height + origin.start - event.clientY));
      }}
      onPointerUp={event => {
        const origin = drag.current;
        if (origin?.pointer !== event.pointerId) return;
        if (origin.start !== event.clientY) commit(origin.height + origin.start - event.clientY, origin.overflow);
        cancel();
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}>
      <span className="h-0.5 w-8 rounded-full bg-sidebar-border group-hover:bg-sidebar-action-icon group-focus-visible:bg-sidebar-action-icon" />
    </div>
  );
  return { viewRef: setViewViewport, height, handle };
}
