import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createLogger } from '@/lib/logger';

export interface SidebarSectionSpace {
  setManual(key: string, manual: boolean): void;
  stageBaseline(hidden: number): void;
  commitBaseline(hidden: number): void;
  syncManual(delta: number): void;
  cancelBaseline(): void;
  resetBaseline(): void;
  refresh(): void;
}
const AUTOMATIC_MAX_HEIGHT = '45%';
const MIN_SECTION_HEIGHT = 80;
const SECTION_CHROME = 32 + 12 + 8;
const log = createLogger('PluginUiSidebarSectionSize');
const STORAGE_FAILURE_LOG_INTERVAL_MS = 60_000;
type Baseline = { available: number; content: number; clip: number };

let lastStorageFailure: { signature: string; at: number } | undefined;

function reportStorageFailure(operation: 'read' | 'write' | 'clear', error: unknown) {
  const record = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : undefined;
  const name = typeof record?.name === 'string' ? record.name.slice(0, 40) : 'Error';
  const code = typeof record?.code === 'number' ? record.code : undefined;
  const signature = `${operation}:${name}:${code ?? ''}`;
  const now = Date.now();
  if (lastStorageFailure?.signature === signature && now - lastStorageFailure.at < STORAGE_FAILURE_LOG_INTERVAL_MS) return;
  lastStorageFailure = { signature, at: now };
  log.warn('sidebar plugin height storage failed', { operation, failure: { name, code } });
}

function effectiveClip(baseline: Baseline | undefined, available: number, content: number) {
  if (!baseline || baseline.available !== available) return 0;
  return Math.max(0, baseline.clip - Math.max(0, baseline.content - content));
}

export function useSidebarSpace(upperRef: RefObject<HTMLDivElement | null> | undefined, owner: string | null) {
  const list = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const [manualKeys, setManualKeys] = useState(() => new Set<string>());
  const [baseline, setBaseline] = useState<Baseline>();
  const [pendingBaseline, setPendingBaseline] = useState<Baseline>();
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const pendingBaselineRef = useRef(pendingBaseline);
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
    if (next.size === 0) {
      pendingBaselineRef.current = undefined;
      baselineRef.current = undefined;
      setPendingBaseline(undefined);
      setBaseline(undefined);
    }
  }, []);
  const computeBaseline = useCallback((hidden: number) => {
    const element = list.current;
    if (!element) return undefined;
    const currentAvailable = availableRef.current;
    const currentContent = element.scrollHeight;
    const previous = baselineRef.current;
    if (previous?.available === currentAvailable) {
      return {
        available: currentAvailable,
        content: currentContent,
        clip: Math.max(0, effectiveClip(previous, currentAvailable, currentContent) - hidden),
      };
    }
    return {
      available: currentAvailable,
      content: currentContent,
      clip: Math.max(0, currentContent - element.clientHeight - hidden),
    };
  }, []);
  const stageBaseline = useCallback((hidden: number) => {
    if (pendingBaselineRef.current) return;
    const next = computeBaseline(hidden);
    if (!next) return;
    pendingBaselineRef.current = next;
    setPendingBaseline(next);
  }, [computeBaseline]);
  const commitBaseline = useCallback((hidden: number) => {
    const next = pendingBaselineRef.current ?? computeBaseline(hidden);
    pendingBaselineRef.current = undefined;
    setPendingBaseline(undefined);
    if (!next) return;
    baselineRef.current = next;
    setBaseline(next);
  }, [computeBaseline]);
  const syncManual = useCallback((delta: number) => {
    const element = list.current;
    if (!element || !delta) return;
    const currentAvailable = availableRef.current;
    const currentContent = element.scrollHeight;
    const pending = pendingBaselineRef.current;
    const current = pending ?? baselineRef.current;
    if (!current || current.available !== currentAvailable) return;
    const next = {
      available: currentAvailable,
      content: currentContent,
      clip: effectiveClip(current, currentAvailable, currentContent - delta),
    };
    if (pending) {
      pendingBaselineRef.current = next;
      setPendingBaseline(next);
    } else if (baselineRef.current) {
      baselineRef.current = next;
      setBaseline(next);
    }
  }, []);
  const cancelBaseline = useCallback(() => {
    pendingBaselineRef.current = undefined;
    setPendingBaseline(undefined);
  }, []);
  const resetBaseline = useCallback(() => {
    pendingBaselineRef.current = undefined;
    baselineRef.current = undefined;
    setPendingBaseline(undefined);
    setBaseline(undefined);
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
  const activeBaseline = pendingBaseline ?? baseline;
  const clip = effectiveClip(activeBaseline, available, contentHeight);
  const maxHeight = manualKeys.size && available
    ? `${Math.min(limit, contentHeight ? Math.max(0, contentHeight - clip) : limit)}px`
    : AUTOMATIC_MAX_HEIGHT;
  const space = useMemo<SidebarSectionSpace>(() => ({
    setManual, stageBaseline, commitBaseline, syncManual, cancelBaseline, resetBaseline, refresh,
  }), [setManual, stageBaseline, commitBaseline, syncManual, cancelBaseline, resetBaseline, refresh]);
  return { list, available, limit, maxHeight, space };
}

export function readSavedRatio(storage: Pick<Storage, 'getItem'>, key: string) {
  try {
    const ratio = Number(storage.getItem(key));
    if (ratio > 0 && ratio <= 1) return ratio;
  } catch (error) {
    reportStorageFailure('read', error);
  }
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

function transitionTimeMs(value: string) {
  const time = parseFloat(value);
  if (!Number.isFinite(time)) return 0;
  return value.trim().endsWith('ms') ? time : time * 1000;
}

function maxTransitionMs(element: HTMLElement) {
  const style = getComputedStyle(element);
  const durations = (style.transitionDuration || '').split(',');
  const delays = (style.transitionDelay || '').split(',');
  return Math.max(0, ...durations.map((duration, index) =>
    transitionTimeMs(duration) + transitionTimeMs(delays[index % delays.length] ?? '0')));
}

export function useSidebarSectionSize(key: string, available: number, limit: number, active: boolean, label: string,
  viewportRef?: RefObject<HTMLDivElement | null>, space?: SidebarSectionSpace) {
  const [ratio, setRatio] = useState(() => readRatio(key));
  const latestKey = useRef(key);
  latestKey.current = key;
  const [preview, setPreview] = useState<number>();
  const [commitVersion, setCommitVersion] = useState(0);
  const [measured, setMeasured] = useState(0);
  const [viewViewport, setViewViewport] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; start: number; height: number; hidden: number } | null>(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const baseHeightRef = useRef<number | undefined>(undefined);
  const renderedHeightRef = useRef<number | undefined>(undefined);
  const renderedAvailableRef = useRef(available);
  const wasManualRef = useRef(false);
  const skipSyncRef = useRef(false);
  const resetSyncRef = useRef(false);
  const resetSyncTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sidebarSpace = space;
  const clearPreview = useCallback((revert: boolean) => {
    if (revert && previewRef.current !== undefined && previewRef.current !== baseHeightRef.current) {
      skipSyncRef.current = true;
    }
    setPreview(undefined);
    sidebarSpace?.cancelBaseline();
  }, [sidebarSpace]);
  const cancel = useCallback(() => {
    drag.current = null;
    clearPreview(true);
  }, [clearPreview]);
  const finish = useCallback(() => {
    drag.current = null;
    clearPreview(false);
  }, [clearPreview]);
  const abort = useCallback(() => {
    cancel();
  }, [cancel]);
  useLayoutEffect(() => {
    setRatio(readRatio(key));
    cancel();
  }, [key, cancel]);
  const maximum = Math.max(1, limit - SECTION_CHROME);
  const minimum = Math.min(MIN_SECTION_HEIGHT, maximum);
  const clamp = (value: number) => Math.max(minimum, Math.min(maximum, Math.round(value)));
  const baseHeight = available ? (ratio === undefined ? undefined : clamp(available * ratio)) : undefined;
  const height = available ? preview ?? baseHeight : undefined;
  baseHeightRef.current = baseHeight;
  const current = height ?? clamp(measured);
  const autoHeight = height === undefined;
  const resizeStart = (element: HTMLDivElement) => height ?? clamp(visibleBodyHeight(element, viewportRef?.current));
  const wasActive = useRef(false);
  useLayoutEffect(() => {
    if (active) {
      wasActive.current = true;
      return;
    }
    if (!wasActive.current) return;
    wasActive.current = false;
    sidebarSpace?.resetBaseline();
  }, [active, sidebarSpace]);
  useLayoutEffect(() => {
    if (active && viewViewport && sidebarSpace) sidebarSpace.refresh();
  }, [active, height, sidebarSpace, viewViewport]);
  useLayoutEffect(() => {
    if (!active || !viewViewport) {
      skipSyncRef.current = false;
      return;
    }
    const previousAvailable = renderedAvailableRef.current;
    const previousHeight = renderedHeightRef.current;
    const currentHeight = viewViewport.getBoundingClientRect().height;
    const wasManual = wasManualRef.current;
    const manual = height !== undefined;
    renderedAvailableRef.current = available;
    renderedHeightRef.current = currentHeight;
    const skip = skipSyncRef.current;
    skipSyncRef.current = false;
    if (!skip && previousAvailable === available && sidebarSpace && previousHeight !== undefined &&
        currentHeight !== previousHeight && (manual || wasManualRef.current)) {
      sidebarSpace.syncManual(currentHeight - previousHeight);
    }
    if (!skip && wasManual && !manual && previousAvailable === available && maxTransitionMs(viewViewport) > 0) {
      resetSyncRef.current = true;
    } else if (manual || skip) {
      resetSyncRef.current = false;
    }
    wasManualRef.current = manual;
  }, [active, available, height, sidebarSpace, viewViewport]);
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
    const syncResetHeight = () => {
      if (!resetSyncRef.current || !sidebarSpace) return;
      const currentHeight = viewViewport.getBoundingClientRect().height;
      const previousHeight = renderedHeightRef.current;
      if (previousHeight === undefined || currentHeight === previousHeight) return;
      renderedHeightRef.current = currentHeight;
      sidebarSpace.syncManual(currentHeight - previousHeight);
    };
    const measure = () => {
      setMeasured(visibleBodyHeight(viewViewport, viewport));
      syncResetHeight();
    };
    const onTransitionEnd = (event: Event) => {
      if (event.target !== viewViewport) return;
      resetSyncRef.current = false;
      if (resetSyncTimerRef.current !== undefined) {
        clearTimeout(resetSyncTimerRef.current);
        resetSyncTimerRef.current = undefined;
      }
      measure();
    };
    viewViewport.addEventListener('transitionend', onTransitionEnd);
    if (resetSyncRef.current) {
      resetSyncTimerRef.current = setTimeout(() => {
        resetSyncTimerRef.current = undefined;
        resetSyncRef.current = false;
        measure();
      }, maxTransitionMs(viewViewport) + 100);
    }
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
      viewViewport.removeEventListener('transitionend', onTransitionEnd);
      if (resetSyncTimerRef.current !== undefined) {
        clearTimeout(resetSyncTimerRef.current);
        resetSyncTimerRef.current = undefined;
      }
      resetSyncRef.current = false;
    };
  }, [active, autoHeight, key, viewViewport, viewportRef, cancel, sidebarSpace]);

  function commit(pixels?: number) {
    if (!available) return;
    skipSyncRef.current = false;
    if (viewViewport) renderedHeightRef.current = viewViewport.getBoundingClientRect().height;
    if (pixels !== undefined) {
      const viewport = viewportRef?.current;
      const hidden = autoHeight && viewViewport && viewport
        ? Math.max(0, viewViewport.getBoundingClientRect().height - visibleBodyHeight(viewViewport, viewport))
        : 0;
      sidebarSpace?.commitBaseline(hidden);
    }
    const next = pixels === undefined ? undefined : clamp(pixels) / available;
    setRatio(next);
    if (pixels !== undefined) setCommitVersion(value => value + 1);
    try {
      if (next === undefined) localStorage.removeItem(latestKey.current);
      else localStorage.setItem(latestKey.current, String(next));
    } catch (error) {
      reportStorageFailure(next === undefined ? 'clear' : 'write', error);
    }
  }
  const handle = active && available > 0 && viewViewport !== null && (
    <div role="separator" aria-orientation="horizontal" aria-label={label} tabIndex={0}
      aria-valuemin={Math.round(Math.min(minimum, current) / available * 100)}
      aria-valuemax={Math.round(maximum / available * 100)}
      aria-valuenow={Math.round(current / available * 100)}
      className="group flex h-3 touch-none cursor-row-resize select-none items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      onDoubleClick={() => commit()}
      onKeyDown={event => {
        if (event.key === 'Escape' && drag.current) abort();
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
        skipSyncRef.current = false;
        renderedHeightRef.current = viewViewport.getBoundingClientRect().height;
        const viewport = viewportRef?.current;
        const hidden = autoHeight && viewport
          ? Math.max(0, viewViewport.getBoundingClientRect().height - visibleBodyHeight(viewViewport, viewport))
          : 0;
        drag.current = { pointer: event.pointerId, start: event.clientY, height: resizeStart(viewViewport), hidden };
      }}
      onPointerMove={event => {
        const origin = drag.current;
        if (origin?.pointer === event.pointerId) {
          if (origin.start === event.clientY) {
            clearPreview(true);
            return;
          }
          sidebarSpace?.stageBaseline(origin.hidden);
          setPreview(clamp(origin.height + origin.start - event.clientY));
        }
      }}
      onPointerUp={event => {
        const origin = drag.current;
        if (origin?.pointer !== event.pointerId) return;
        if (origin.start !== event.clientY) commit(origin.height + origin.start - event.clientY);
        finish();
      }}
      onPointerCancel={abort} onLostPointerCapture={abort}>
      <span className="h-0.5 w-8 rounded-full bg-sidebar-border group-hover:bg-sidebar-action-icon group-focus-visible:bg-sidebar-action-icon" />
    </div>
  );
  return { viewRef: setViewViewport, height, previewing: preview !== undefined, commitVersion, handle };
}
