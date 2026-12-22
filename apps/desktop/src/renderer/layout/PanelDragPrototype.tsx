import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { findSplitChildByPanelKind } from '../../shared/layoutTree';
import { makeRootSwappedLayout } from './layoutDevTools';

const HANDLE_MOVE_THRESHOLD_PX = 5;
const LONG_PRESS_MS = 600;
const LONG_PRESS_MOVE_TOLERANCE_PX = 8;
const DROP_ZONE_INSET_PX = 6;
const ZONE_ENTER_MARGIN_PX = 12;

export interface TriggerRange {
  left: number;
  right: number;
}

export function computeTriggerRange(
  rectLeft: number,
  rectRight: number,
  sourceIsLeftOfTarget: boolean,
  enterMarginPx: number = ZONE_ENTER_MARGIN_PX,
): TriggerRange {
  return sourceIsLeftOfTarget
    ? { left: rectLeft + enterMarginPx, right: rectRight }
    : { left: rectLeft, right: rectRight - enterMarginPx };
}

export function isPointerInTargetZone(pointerX: number, range: TriggerRange): boolean {
  if (!(range.right > range.left)) return false;
  return pointerX >= range.left && pointerX <= range.right;
}

function sideOfPanelKind(kind: string): 'left' | 'right' | null {
  try {
    const layout = window.electronAPI.layout.getStateSync().layout;
    const ref = findSplitChildByPanelKind(layout, kind);
    if (!ref) return null;
    return ref.childIndex === 0 ? 'left' : 'right';
  } catch {
    return null;
  }
}

interface PanelDragPrototypeProps {
  rowRef: React.RefObject<HTMLDivElement | null>;
  sidebarBlockRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
}

interface ZoneRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface DragGeometry {
  zone: ZoneRect;
  trigger: TriggerRange;
}

interface DragRenderState {
  overTarget: boolean;
}

export function PanelDragPrototype({
  rowRef,
  sidebarBlockRef,
  enabled,
}: PanelDragPrototypeProps): ReactNode {
  const [drag, setDrag] = useState<DragRenderState | null>(null);
  const dragActiveRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const pointRef = useRef({ x: 0, y: 0 });
  const geometryRef = useRef<DragGeometry | null>(null);

  useEffect(() => {
    if (!import.meta.env.DEV || !enabled) return;

    const moveGhost = (x: number, y: number) => {
      pointRef.current = { x, y };
      const node = ghostRef.current;
      if (node) node.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };

    const activateDrag = (sourceKind: string, startX: number, startY: number) => {
      const sourceSide = sideOfPanelKind(sourceKind);
      if (!sourceSide) return;
      let targetEl: Element | null = null;
      try {
        const layout = window.electronAPI.layout.getStateSync().layout;
        if (layout.content.type !== 'split') return;
        const otherKind = layout.content.children
          .map((c) => (c.node.type === 'pane' ? c.node.panelKind : null))
          .find((k) => k && k !== sourceKind);
        if (!otherKind) return;
        targetEl = document.querySelector(`[data-panel-drag-root="${otherKind}"]`);
      } catch {
        return;
      }
      if (!targetEl) return;
      const targetRect = targetEl.getBoundingClientRect();
      geometryRef.current = {
        zone: {
          left: targetRect.left + DROP_ZONE_INSET_PX,
          top: targetRect.top + DROP_ZONE_INSET_PX,
          width: Math.max(0, targetRect.width - DROP_ZONE_INSET_PX * 2),
          height: Math.max(0, targetRect.height - DROP_ZONE_INSET_PX * 2),
        },
        trigger: computeTriggerRange(targetRect.left, targetRect.right, sourceSide === 'left'),
      };

      dragActiveRef.current = true;
      let overTargetNow = false;
      pointRef.current = { x: startX, y: startY };
      setDrag({ overTarget: false });
      document.body.classList.add('resizing-pane');
      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'grabbing';
      window.getSelection()?.removeAllRanges();

      const onMove = (e: PointerEvent) => {
        moveGhost(e.clientX, e.clientY);
        const geo = geometryRef.current;
        if (!geo) return;
        const nextOver = isPointerInTargetZone(e.clientX, geo.trigger);
        if (nextOver !== overTargetNow) {
          overTargetNow = nextOver;
          setDrag({ overTarget: nextOver });
        }
      };

      const finish = (opts: { commit: boolean; suppressClick: boolean }) => {
        dragActiveRef.current = false;
        geometryRef.current = null;
        setDrag(null);
        document.body.classList.remove('resizing-pane');
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey, true);
        cleanupRef.current = null;
        if (opts.commit && overTargetNow) {
          try {
            const layout = window.electronAPI.layout.getStateSync().layout;
            const swapped = makeRootSwappedLayout(layout);
            if (swapped) void window.electronAPI.layout.set(swapped).catch(() => undefined);
          } catch {
          }
        }
        if (opts.suppressClick) {
          const swallow = (ce: MouseEvent) => {
            ce.preventDefault();
            ce.stopPropagation();
          };
          window.addEventListener('click', swallow, { capture: true, once: true });
          window.setTimeout(
            () => window.removeEventListener('click', swallow, { capture: true } as EventListenerOptions),
            100,
          );
        }
      };
      const onUp = () => finish({ commit: true, suppressClick: true });
      const onCancel = () => finish({ commit: false, suppressClick: false });
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') finish({ commit: false, suppressClick: false });
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey, true);
      cleanupRef.current = () => finish({ commit: false, suppressClick: false });
    };

    const onPointerDown = (e: PointerEvent) => {
      if (dragActiveRef.current) return;
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const root = target.closest('[data-panel-drag-root]');
      if (!root) return;
      const sourceKind = root.getAttribute('data-panel-drag-root');
      if (!sourceKind) return;
      if (target.closest('[data-rsb-resize-handle]')) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const onHandleSurface = !!target.closest('[data-panel-drag-handle]');

      if (onHandleSurface) {
        if (target.closest('button, a, input, textarea, select, [role="menuitem"]')) return;
        const onMove = (me: PointerEvent) => {
          if (
            Math.abs(me.clientX - startX) > HANDLE_MOVE_THRESHOLD_PX ||
            Math.abs(me.clientY - startY) > HANDLE_MOVE_THRESHOLD_PX
          ) {
            stop();
            activateDrag(sourceKind, me.clientX, me.clientY);
          }
        };
        const stop = () => {
          document.removeEventListener('pointermove', onMove);
          document.removeEventListener('pointerup', stop);
          document.removeEventListener('pointercancel', stop);
        };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', stop);
        document.addEventListener('pointercancel', stop);
        return;
      }

      if (target.closest('input, textarea, [contenteditable="true"]')) return;
      const timer = window.setTimeout(() => {
        stop();
        activateDrag(sourceKind, startX, startY);
      }, LONG_PRESS_MS);
      const onMove = (me: PointerEvent) => {
        if (
          Math.abs(me.clientX - startX) > LONG_PRESS_MOVE_TOLERANCE_PX ||
          Math.abs(me.clientY - startY) > LONG_PRESS_MOVE_TOLERANCE_PX
        ) {
          stop();
        }
      };
      const stop = () => {
        window.clearTimeout(timer);
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', stop);
        document.removeEventListener('pointercancel', stop);
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', stop);
      document.addEventListener('pointercancel', stop);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      cleanupRef.current?.();
    };
  }, [enabled, rowRef, sidebarBlockRef]);

  if (!drag) return null;
  const zone = drag.overTarget ? geometryRef.current?.zone : null;
  return createPortal(
    <>
      {zone && (
        <div
          aria-hidden
          className="pointer-events-none fixed z-[9998] rounded-xl border animate-fade-in"
          style={{
            left: zone.left,
            top: zone.top,
            width: zone.width,
            height: zone.height,
            background: 'color-mix(in srgb, var(--focus-ring) 10%, transparent)',
            borderColor: 'color-mix(in srgb, var(--focus-ring) 55%, transparent)',
          }}
        />
      )}
      <div
        aria-hidden
        ref={(node) => {
          ghostRef.current = node;
          if (node) {
            node.style.transform = `translate3d(${pointRef.current.x}px, ${pointRef.current.y}px, 0)`;
          }
        }}
        className="pointer-events-none fixed left-0 top-0 z-fullscreen will-change-transform"
      >
        <div
          className="h-[110px] w-[170px] rounded-xl border animate-fade-in"
          style={{
            transform: 'translate(-50%, -58%) rotate(-2deg)',
            background: 'var(--surface-elevated)',
            borderColor: drag.overTarget ? 'var(--focus-ring)' : 'var(--border-default)',
            boxShadow: 'var(--shadow-menu)',
            opacity: 0.92,
          }}
        >
          <div className="mx-2 mt-2 h-[14px] w-[70%] rounded-md bg-[var(--surface-chip)]" />
          <div className="mx-2 mt-2 h-[10px] w-[85%] rounded bg-[var(--surface-chip)] opacity-70" />
          <div className="mx-2 mt-1.5 h-[10px] w-[60%] rounded bg-[var(--surface-chip)] opacity-70" />
        </div>
      </div>
    </>,
    document.body,
  );
}
