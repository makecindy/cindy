import { useCallback, useEffect, useRef, useState } from 'react';

export interface HorizontalResizeOptions {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  rail?: {
    active: boolean;
    threshold: number;
    railWidth: number;
    onChange: (on: boolean) => void;
  };
  invert?: boolean;
  snapPoints?: number[];
}

const SNAP_TOLERANCE = 16;

const RESIZING_PANE_CLASS = 'resizing-pane';

export interface HorizontalResizeResult {
  width: number;
  isDragging: boolean;
  handleDragStart: (e: React.PointerEvent, renderedWidth?: number) => void;
  resetWidth: () => void;
  setWidth: (next: number) => void;
}

function readPersistedWidth(opts: HorizontalResizeOptions): number {
  try {
    const stored = localStorage.getItem(opts.storageKey);
    if (stored !== null) {
      const parsed = Number(stored);
      if (Number.isFinite(parsed) && parsed >= opts.minWidth && parsed <= opts.maxWidth) {
        return parsed;
      }
    }
  } catch {
  }
  return opts.defaultWidth;
}

function persistWidth(storageKey: string, width: number): void {
  try {
    localStorage.setItem(storageKey, String(width));
  } catch {
  }
}

export function useHorizontalResize(opts: HorizontalResizeOptions): HorizontalResizeResult {
  const [width, setWidth] = useState(() => readPersistedWidth(opts));
  const [isDragging, setIsDragging] = useState(false);

  const isDraggingRef = useRef(false);
  const startXRef = useRef(0);
  const startWidthRef = useRef(0);
  const currentWidthRef = useRef(width);

  const railRef = useRef(opts.rail);
  railRef.current = opts.rail;
  const snapPointsRef = useRef(opts.snapPoints);
  snapPointsRef.current = opts.snapPoints;
  const railActiveRef = useRef(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const handlePointerMove = useCallback(
    (e: PointerEvent) => {
      if (!isDraggingRef.current) return;
      const rawDelta = e.clientX - startXRef.current;
      const { invert, minWidth, maxWidth } = optsRef.current;
      const delta = invert ? -rawDelta : rawDelta;
      const raw = startWidthRef.current + delta;
      const rail = railRef.current;
      if (rail) {
        if (raw < rail.threshold && !railActiveRef.current) {
          railActiveRef.current = true;
          rail.onChange(true);
        } else if (raw >= rail.threshold && railActiveRef.current) {
          railActiveRef.current = false;
          rail.onChange(false);
        }
      }
      const lower = rail ? rail.railWidth : minWidth;
      let newWidth = Math.min(maxWidth, Math.max(lower, raw));
      if (!railActiveRef.current) {
        const snaps = snapPointsRef.current;
        if (snaps) {
          for (const point of snaps) {
            if (Math.abs(newWidth - point) <= SNAP_TOLERANCE) {
              newWidth = point;
              break;
            }
          }
        }
      }
      setWidth(newWidth);
      currentWidthRef.current = newWidth;
    },
    [],
  );

  const handlePointerUp = useCallback(() => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    setIsDragging(false);
    document.body.classList.remove(RESIZING_PANE_CLASS);

    if (railActiveRef.current) {
      const restored = readPersistedWidth(optsRef.current);
      setWidth(restored);
      currentWidthRef.current = restored;
    } else {
      const snapped = Math.max(optsRef.current.minWidth, currentWidthRef.current);
      setWidth(snapped);
      currentWidthRef.current = snapped;
      persistWidth(optsRef.current.storageKey, snapped);
    }

    document.removeEventListener('pointermove', handlePointerMove);
    document.removeEventListener('pointerup', handlePointerUp);
  }, [handlePointerMove]);

  const handleDragStart = useCallback(
    (e: React.PointerEvent, renderedWidth?: number) => {
      if (e.button !== 0) return;
      e.preventDefault();

      isDraggingRef.current = true;
      startXRef.current = e.clientX;
      const rail = railRef.current;
      railActiveRef.current = rail?.active ?? false;
      startWidthRef.current = renderedWidth ?? (railActiveRef.current && rail ? rail.railWidth : currentWidthRef.current);
      if (railActiveRef.current && rail) {
        setWidth(rail.railWidth);
        currentWidthRef.current = rail.railWidth;
      }
      setIsDragging(true);
      document.body.classList.add(RESIZING_PANE_CLASS);

      document.addEventListener('pointermove', handlePointerMove);
      document.addEventListener('pointerup', handlePointerUp);
    },
    [handlePointerMove, handlePointerUp],
  );

  const resetWidth = useCallback(() => {
    const rail = railRef.current;
    if (rail?.active) rail.onChange(false);
    railActiveRef.current = false;
    setWidth(opts.defaultWidth);
    currentWidthRef.current = opts.defaultWidth;
    persistWidth(opts.storageKey, opts.defaultWidth);
  }, [opts.defaultWidth, opts.storageKey]);

  const setWidthClamped = useCallback(
    (next: number) => {
      const clamped = Math.min(opts.maxWidth, Math.max(opts.minWidth, next));
      setWidth(clamped);
      currentWidthRef.current = clamped;
      persistWidth(opts.storageKey, clamped);
    },
    [opts.maxWidth, opts.minWidth, opts.storageKey],
  );

  useEffect(() => {
    if (isDraggingRef.current) return;
    if (currentWidthRef.current > opts.maxWidth) {
      setWidth(opts.maxWidth);
      currentWidthRef.current = opts.maxWidth;
    }
  }, [opts.maxWidth]);

  useEffect(() => {
    return () => {
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerup', handlePointerUp);
      if (isDraggingRef.current) {
        isDraggingRef.current = false;
        document.body.classList.remove(RESIZING_PANE_CLASS);
      }
    };
  }, [handlePointerMove, handlePointerUp]);

  return { width, isDragging, handleDragStart, resetWidth, setWidth: setWidthClamped };
}
