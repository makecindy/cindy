import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

type SectionBudget = { minimum: number; overflow: number };
export type SetSectionBudget = (key: string, budget?: SectionBudget) => void;
type ResizeReservation = { available: number; overflow: number; outsideBody: number };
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
      if (previous?.minimum === budget?.minimum && previous?.overflow === budget?.overflow) return current;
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
  let minimum = 0;
  let overflow = Infinity;
  for (const budget of budgets.values()) {
    minimum = Math.max(minimum, budget.minimum);
    overflow = Math.min(overflow, budget.overflow);
  }
  const manual = budgets.size > 0;
  useLayoutEffect(() => {
    if (manual && overflow > 0 && list.current) setContentHeight(list.current.scrollHeight);
  }, [budgets, manual, overflow]);
  const requestedHeight = overflow > 0 ? Math.max(minimum, contentHeight - overflow) : limit;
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
  const [reservation, setReservation] = useState<ResizeReservation>();
  const latestKey = useRef(key);
  latestKey.current = key;
  const [preview, setPreview] = useState<number>();
  const [measured, setMeasured] = useState(0);
  const [viewViewport, setViewViewport] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; start: number; height: number; reservation?: ResizeReservation } | null>(null);
  const cancel = useCallback(() => {
    drag.current = null;
    setPreview(undefined);
  }, []);
  useLayoutEffect(() => {
    setRatio(readRatio(key));
    setReservation(undefined);
    cancel();
  }, [key, cancel]);
  useLayoutEffect(() => {
    setReservation(previous => previous?.available === available ? previous : undefined);
    cancel();
  }, [available, cancel]);
  const maximum = Math.max(1, limit - SECTION_HEADER - LIST_PADDING);
  const minimum = Math.min(MIN_SECTION_HEIGHT, maximum);
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)));
  const height = available ? preview ?? (ratio === undefined ? undefined : clamp(available * ratio)) : undefined;
  const current = height ?? clamp(measured);
  const autoHeight = height === undefined;
  const resizeStart = (element: HTMLDivElement) => height ?? clamp(visibleBodyHeight(element, viewportRef?.current));
  const reserve = (start: number): ResizeReservation | undefined => {
    if (reservation?.available === available) return reservation;
    const viewport = viewportRef?.current;
    if (!viewport || !viewViewport) return;
    const hiddenBody = autoHeight ? viewViewport.getBoundingClientRect().height - visibleBodyHeight(viewViewport, viewport) : 0;
    const overflow = Math.round(viewport.scrollHeight - viewport.clientHeight - hiddenBody);
    if (overflow > 0) return { available, overflow, outsideBody: viewport.clientHeight - start };
  };
  const captured = drag.current?.reservation ?? reservation;
  const budget = captured?.available === available ? captured : undefined;
  const overflow = budget?.overflow ?? 0;
  const visibleListHeight = height === undefined || !budget ? 0 : height + budget.outsideBody;
  useLayoutEffect(() => {
    if (!active || !viewViewport || autoHeight || !setSectionBudget) return;
    setSectionBudget(key, { minimum: visibleListHeight, overflow });
    return () => setSectionBudget(key);
  }, [active, autoHeight, visibleListHeight, overflow, key, setSectionBudget, viewViewport]);
  useLayoutEffect(() => {
    if (!active || !viewViewport) {
      cancel();
      return;
    }
    if (!autoHeight) return;
    const viewport = viewportRef?.current;
    const measure = () => setMeasured(visibleBodyHeight(viewViewport, viewport));
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(viewViewport);
    if (viewViewport.parentElement) observer?.observe(viewViewport.parentElement);
    if (viewport) {
      observer?.observe(viewport);
      viewport.addEventListener('scroll', measure, { passive: true });
    }
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener('scroll', measure);
    };
  }, [active, autoHeight, key, viewViewport, viewportRef, cancel]);

  function commit(pixels?: number, reservation?: ResizeReservation) {
    if (!available) return;
    const next = pixels === undefined ? undefined : clamp(pixels) / available;
    setReservation(reservation);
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
        drag.current = { pointer: event.pointerId, start: event.clientY, height, reservation: reserve(height) };
      }}
      onPointerMove={event => {
        const origin = drag.current;
        if (origin?.pointer === event.pointerId)
          setPreview(origin.start === event.clientY ? undefined : clamp(origin.height + origin.start - event.clientY));
      }}
      onPointerUp={event => {
        const origin = drag.current;
        if (origin?.pointer !== event.pointerId) return;
        if (origin.start !== event.clientY) commit(origin.height + origin.start - event.clientY, origin.reservation);
        cancel();
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}>
      <span className="h-0.5 w-8 rounded-full bg-sidebar-border group-hover:bg-sidebar-action-icon group-focus-visible:bg-sidebar-action-icon" />
    </div>
  );
  return { viewRef: setViewViewport, height, handle };
}
