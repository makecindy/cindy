import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

export interface SidebarSectionSpace {
  setManual(key: string, manual: boolean): void;
  captureBaseline(hidden: number): void;
  refresh(): void;
}
const AUTOMATIC_MAX_HEIGHT = '45%';
const MIN_SECTION_HEIGHT = 80;
const SECTION_CHROME = 32 + 12 + 8;

export function useSidebarSpace(upperRef: RefObject<HTMLDivElement | null> | undefined, owner: string | null) {
  const list = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const [manualKeys, setManualKeys] = useState(() => new Set<string>());
  const [baseline, setBaseline] = useState<{ available: number; clip: number }>();
  const manualRef = useRef(manualKeys);
  const [, setRevision] = useState(0);
  const availableRef = useRef(available);
  availableRef.current = available;
  const setManual = useCallback((key: string, manual: boolean) => {
    const current = manualRef.current;
    if (current.has(key) === manual) return;
    const next = new Set(current);
    if (manual) next.add(key);
    else next.delete(key);
    manualRef.current = next;
    setManualKeys(next);
  }, []);
  const captureBaseline = useCallback((hidden: number) => {
    const element = list.current;
    if (!element) return;
    const currentAvailable = availableRef.current;
    setBaseline(previous => {
      if (previous?.available === currentAvailable) {
        const clip = Math.max(0, previous.clip - hidden);
        return clip === previous.clip ? previous : { available: currentAvailable, clip };
      }
      return { available: currentAvailable, clip: Math.max(0, element.scrollHeight - element.clientHeight - hidden) };
    });
  }, []);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useLayoutEffect(() => {
    if (list.current) setContentHeight(list.current.scrollHeight);
  });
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
  const clip = baseline?.available === available ? baseline.clip : 0;
  const maxHeight = manualKeys.size && available
    ? `${Math.min(limit, contentHeight ? Math.max(0, contentHeight - clip) : limit)}px`
    : AUTOMATIC_MAX_HEIGHT;
  const space = useMemo<SidebarSectionSpace>(() => ({ setManual, captureBaseline, refresh }), [setManual, captureBaseline, refresh]);
  return { list, available, limit, maxHeight, space };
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
  viewportRef?: RefObject<HTMLDivElement | null>, space?: SidebarSectionSpace) {
  const [ratio, setRatio] = useState(() => readRatio(key));
  const latestKey = useRef(key);
  latestKey.current = key;
  const [preview, setPreview] = useState<number>();
  const [measured, setMeasured] = useState(0);
  const [viewViewport, setViewViewport] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; start: number; height: number } | null>(null);
  const cancel = useCallback(() => {
    drag.current = null;
    setPreview(undefined);
  }, []);
  useLayoutEffect(() => {
    setRatio(readRatio(key));
    cancel();
  }, [key, cancel]);
  const maximum = Math.max(1, limit - SECTION_CHROME);
  const minimum = Math.min(MIN_SECTION_HEIGHT, maximum);
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)));
  const height = available ? preview ?? (ratio === undefined ? undefined : clamp(available * ratio)) : undefined;
  const current = height ?? clamp(measured);
  const autoHeight = height === undefined;
  const resizeStart = (element: HTMLDivElement) => height ?? clamp(visibleBodyHeight(element, viewportRef?.current));
  const sidebarSpace = space;
  useLayoutEffect(() => {
    if (active && viewViewport && sidebarSpace) sidebarSpace.refresh();
  }, [active, height, sidebarSpace, viewViewport]);
  useLayoutEffect(() => {
    if (!active || !viewViewport || autoHeight || !sidebarSpace) return;
    sidebarSpace.setManual(key, true);
    return () => sidebarSpace.setManual(key, false);
  }, [active, autoHeight, key, sidebarSpace, viewViewport]);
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

  function commit(pixels?: number, captured = false) {
    if (!available) return;
    if (pixels !== undefined && !captured) {
      const viewport = viewportRef?.current;
      const hidden = autoHeight && viewViewport && viewport
        ? Math.max(0, viewViewport.getBoundingClientRect().height - visibleBodyHeight(viewViewport, viewport))
        : 0;
      sidebarSpace?.captureBaseline(hidden);
    }
    const next = pixels === undefined ? undefined : clamp(pixels) / available;
    setRatio(next);
    try {
      if (next === undefined) localStorage.removeItem(latestKey.current);
      else localStorage.setItem(latestKey.current, String(next));
    } catch { }
  }
  const handle = active && available > 0 && viewViewport !== null && (
    <div role="separator" aria-orientation="horizontal" aria-label={label} tabIndex={0}
      aria-valuemin={Math.round(Math.min(minimum, current) / available * 100)}
      aria-valuemax={Math.round(maximum / available * 100)}
      aria-valuenow={Math.round(current / available * 100)}
      className="group flex h-3 touch-none cursor-row-resize select-none items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      onDoubleClick={() => commit()}
      onKeyDown={event => {
        if (event.key === 'Escape' && drag.current) cancel();
        else if (drag.current) return;
        else if (event.key === 'Enter') commit();
        else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const start = resizeStart(viewViewport);
          commit(start + (event.key === 'ArrowUp' ? 8 : -8));
        } else if (event.key === 'Home' || event.key === 'End') {
          commit(event.key === 'Home' ? minimum : maximum);
        }
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const viewport = viewportRef?.current;
        const hidden = autoHeight && viewport
          ? Math.max(0, viewViewport.getBoundingClientRect().height - visibleBodyHeight(viewViewport, viewport))
          : 0;
        sidebarSpace?.captureBaseline(hidden);
        drag.current = { pointer: event.pointerId, start: event.clientY, height: resizeStart(viewViewport) };
      }}
      onPointerMove={event => {
        const origin = drag.current;
        if (origin?.pointer === event.pointerId)
          setPreview(origin.start === event.clientY ? undefined : clamp(origin.height + origin.start - event.clientY));
      }}
      onPointerUp={event => {
        const origin = drag.current;
        if (origin?.pointer !== event.pointerId) return;
        if (origin.start !== event.clientY) commit(origin.height + origin.start - event.clientY, true);
        cancel();
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}>
      <span className="h-0.5 w-8 rounded-full bg-sidebar-border group-hover:bg-sidebar-action-icon group-focus-visible:bg-sidebar-action-icon" />
    </div>
  );
  return { viewRef: setViewViewport, height, handle };
}
