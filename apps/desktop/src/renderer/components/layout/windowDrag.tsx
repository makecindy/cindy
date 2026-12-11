import { useCallback, useEffect, useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';

export const WINDOW_DRAG_STYLE = { WebkitAppRegion: 'drag' } as CSSProperties;

export const WINDOW_NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as CSSProperties;

interface InvisibleWindowDragStripProps {
  height?: number;
}

export function InvisibleWindowDragStrip({ height = 50 }: InvisibleWindowDragStripProps) {
  return (
    <div
      aria-hidden
      className="absolute inset-x-0 top-0 z-raised"
      style={{ height, pointerEvents: 'none', ...WINDOW_DRAG_STYLE }}
    />
  );
}

const MANUAL_DRAG_DEAD_ZONE_PX = 4;

interface ManualWindowDragHandlers {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
}

export function useManualWindowDrag(): ManualWindowDragHandlers {
  const stateRef = useRef<{
    pointerId: number;
    startScreenX: number;
    startScreenY: number;
    dragging: boolean;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (stateRef.current?.dragging) window.electronAPI.windowDragMoveStop();
      stateRef.current = null;
    };
  }, []);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    stateRef.current = {
      pointerId: e.pointerId,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
      dragging: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const state = stateRef.current;
    if (!state || state.pointerId !== e.pointerId || state.dragging) return;
    const dx = e.screenX - state.startScreenX;
    const dy = e.screenY - state.startScreenY;
    if (Math.hypot(dx, dy) < MANUAL_DRAG_DEAD_ZONE_PX) return;
    state.dragging = true;
    window.electronAPI.windowDragMoveStart();
  }, []);

  const endDrag = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const state = stateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    stateRef.current = null;
    if (state.dragging) window.electronAPI.windowDragMoveStop();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  };
}
