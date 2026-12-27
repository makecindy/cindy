import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

type SectionBudget = { extent: number; requested: number };
export type SetSectionBudget = (key: string, budget?: SectionBudget) => void;
const AUTOMATIC_MAX_HEIGHT = '45%';
const MIN_SECTION_HEIGHT = 80;
const SECTION_HEADER = 32 + 12;
const LIST_PADDING = 8;

export function useSidebarSpace(upperRef: RefObject<HTMLDivElement | null> | undefined, owner: string | null) {
  const list = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [budgets, setBudgets] = useState(() => new Map<string, SectionBudget>());
  const setSectionBudget = useCallback<SetSectionBudget>((key, budget) => {
    setBudgets(current => {
      const previous = current.get(key);
      if (previous?.extent === budget?.extent && previous?.requested === budget?.requested) return current;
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
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(upper);
    observer.observe(sections);
    return () => observer.disconnect();
  }, [upperRef, owner]);
  const limit = Math.floor(available * 0.8);
  let manualExtent = LIST_PADDING;
  let requestedHeight = 0;
  for (const budget of budgets.values()) {
    manualExtent += budget.extent;
    requestedHeight = Math.max(requestedHeight, budget.requested);
  }
  const maxHeight = budgets.size && available
    ? `${Math.min(limit, Math.max(requestedHeight, Math.ceil(manualExtent)))}px`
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

function cardChromeHeight(viewport: HTMLElement) {
  const card = viewport.parentElement;
  return card ? Math.max(0, card.getBoundingClientRect().height - viewport.getBoundingClientRect().height) : 0;
}

export function useSidebarSectionSize(key: string, available: number, limit: number, active: boolean, label: string,
  viewportRef?: RefObject<HTMLDivElement | null>, setSectionBudget?: SetSectionBudget) {
  const [ratio, setRatio] = useState(() => readRatio(key));
  const [reservedHeight, setReservedHeight] = useState<number>();
  const latestKey = useRef(key);
  latestKey.current = key;
  const [preview, setPreview] = useState<number>();
  const [measured, setMeasured] = useState(0);
  const [chromeHeight, setChromeHeight] = useState(0);
  const [viewViewport, setViewViewport] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; start: number; height: number; reservedHeight?: number } | null>(null);
  const cancel = useCallback(() => {
    drag.current = null;
    setPreview(undefined);
  }, []);
  useLayoutEffect(() => {
    setRatio(readRatio(key));
    setReservedHeight(undefined);
    cancel();
  }, [key, cancel]);
  const maximum = Math.max(1, limit - SECTION_HEADER - LIST_PADDING);
  const minimum = Math.min(MIN_SECTION_HEIGHT, maximum);
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)));
  const height = available ? preview ?? (ratio === undefined ? undefined : clamp(available * ratio)) : undefined;
  const current = height ?? clamp(measured);
  const autoHeight = height === undefined;
  const resizeStart = (element: HTMLDivElement) => height ?? clamp(visibleBodyHeight(element, viewportRef?.current));
  const reserve = (start: number) => {
    const viewport = viewportRef?.current;
    if (reservedHeight !== undefined) return reservedHeight;
    if (viewViewport && viewport && viewport.scrollHeight > viewport.clientHeight) {
      return viewport.getBoundingClientRect().height - start - cardChromeHeight(viewViewport);
    }
  };
  const remainder = drag.current?.reservedHeight ?? reservedHeight;
  const extent = height === undefined ? undefined : height + chromeHeight + SECTION_HEADER;
  const requested = height === undefined || remainder === undefined ? limit : Math.round(height + remainder + chromeHeight);
  useLayoutEffect(() => {
    if (!active || !viewViewport || extent === undefined || !setSectionBudget) return;
    setSectionBudget(key, { extent, requested });
    return () => setSectionBudget(key);
  }, [active, extent, requested, key, setSectionBudget, viewViewport]);
  useLayoutEffect(() => {
    if (!active || !viewViewport) {
      cancel();
      return;
    }
    const viewport = viewportRef?.current;
    const measureVisible = () => setMeasured(visibleBodyHeight(viewViewport, viewport));
    const measure = () => {
      setChromeHeight(cardChromeHeight(viewViewport));
      if (autoHeight) measureVisible();
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(viewViewport);
    if (viewViewport.parentElement) observer?.observe(viewViewport.parentElement);
    if (autoHeight && viewport) {
      observer?.observe(viewport);
      viewport.addEventListener('scroll', measureVisible, { passive: true });
    }
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener('scroll', measureVisible);
    };
  }, [active, autoHeight, key, viewViewport, viewportRef, cancel]);

  function commit(pixels?: number, remainder?: number) {
    if (!available) return;
    const next = pixels === undefined ? undefined : clamp(pixels) / available;
    setReservedHeight(remainder);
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
          commit(start + (event.key === 'ArrowUp' ? 8 : -8), reserve(start));
        } else if (event.key === 'Home' || event.key === 'End') {
          commit(event.key === 'Home' ? minimum : maximum, reserve(resizeStart(viewViewport)));
        }
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const height = resizeStart(viewViewport);
        drag.current = { pointer: event.pointerId, start: event.clientY, height, reservedHeight: reserve(height) };
      }}
      onPointerMove={event => {
        const origin = drag.current;
        if (origin?.pointer === event.pointerId)
          setPreview(origin.start === event.clientY ? undefined : clamp(origin.height + origin.start - event.clientY));
      }}
      onPointerUp={event => {
        const origin = drag.current;
        if (origin?.pointer !== event.pointerId) return;
        if (origin.start !== event.clientY) commit(origin.height + origin.start - event.clientY, origin.reservedHeight);
        cancel();
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}>
      <span className="h-0.5 w-8 rounded-full bg-sidebar-border group-hover:bg-sidebar-action-icon group-focus-visible:bg-sidebar-action-icon" />
    </div>
  );
  return { viewRef: setViewViewport, height, handle };
}
