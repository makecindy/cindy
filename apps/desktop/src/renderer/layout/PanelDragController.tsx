import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { swapRootSplitChildrenByKind, type LayoutNode } from '../../shared/layoutTree';
import { acquireDragSurface } from '@/lib/dragSurfaceLock';
import { toast } from '@/lib/toast';

const LONG_PRESS_MS = 600;
const LONG_PRESS_MOVE_TOLERANCE_PX = 8;
const DROP_ZONE_INSET_PX = 6;
const ZONE_ENTER_MARGIN_PX = 12;

const LONG_PRESS_EXEMPT_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[contenteditable="true"]',
  '[data-panel-drag-exempt]',
].join(', ');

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

const MIN_DROP_TARGET_SIZE_PX = 40;

export function isDroppableRect(width: number, height: number): boolean {
  return width >= MIN_DROP_TARGET_SIZE_PX && height >= MIN_DROP_TARGET_SIZE_PX;
}

interface PanelDragControllerProps {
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

export type PanelDropIntent = 'swap';

interface RectLike extends ZoneRect {
  right: number;
  bottom: number;
}

function pointInRect(x: number, y: number, rect: RectLike): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

export function computePanelDropIntent(input: {
  pointerX: number;
  pointerY: number;
  paneRect: RectLike;
  sourceRootIndex: number;
  targetRootIndex: number;
}): PanelDropIntent | null {
  if (!pointInRect(input.pointerX, input.pointerY, input.paneRect)) return null;
  return input.sourceRootIndex !== input.targetRootIndex ? 'swap' : null;
}

function insetRect(rect: RectLike): RectLike {
  const left = rect.left + DROP_ZONE_INSET_PX;
  const top = rect.top + DROP_ZONE_INSET_PX;
  const width = Math.max(0, rect.width - DROP_ZONE_INSET_PX * 2);
  const height = Math.max(0, rect.height - DROP_ZONE_INSET_PX * 2);
  return { left, top, width, height, right: left + width, bottom: top + height };
}

export function computePanelDropZone(rootRect: RectLike): ZoneRect {
  const base = insetRect(rootRect);
  return { left: base.left, top: base.top, width: base.width, height: base.height };
}

interface DropTarget {
  kind: string;
  paneRect: RectLike;
  rootRect: RectLike;
  rootIndex: number;
}

interface DragGeometry {
  targets: DropTarget[];
}

interface DragRenderState {
  targetKind: string | null;
  zone: ZoneRect | null;
}

export function PanelDragController({
  rowRef,
  sidebarBlockRef,
  enabled,
}: PanelDragControllerProps): ReactNode {
  const { t } = useTranslation();
  const [drag, setDrag] = useState<DragRenderState | null>(null);
  const dragActiveRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const longPressCancelRef = useRef<(() => void) | null>(null);
  const longPressPointerIdRef = useRef<number | undefined>(undefined);
  const swallowCleanupRef = useRef<(() => void) | null>(null);
  const activePointerIdRef = useRef<number | undefined>(undefined);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const pointRef = useRef({ x: 0, y: 0 });
  const geometryRef = useRef<DragGeometry | null>(null);

  useEffect(() => {
    if (!enabled) return;

    const moveGhost = (x: number, y: number) => {
      pointRef.current = { x, y };
      const node = ghostRef.current;
      if (node) node.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };

    const activateDrag = (
      sourceKind: string,
      startX: number,
      startY: number,
      activePointerId?: number,
    ) => {
      const targets: DropTarget[] = [];
      let sourceRootIndex = -1;
      try {
        const layout = window.electronAPI.layout.getStateSync().layout;
        if (layout.content.type !== 'split' || layout.content.direction !== 'row') return;
        const paneKinds = (node: LayoutNode): string[] =>
          node.type === 'pane'
            ? [node.panelKind]
            : node.children.flatMap((child) => paneKinds(child.node));
        sourceRootIndex = layout.content.children.findIndex((child) =>
          paneKinds(child.node).includes(sourceKind),
        );
        if (sourceRootIndex < 0) return;

        layout.content.children.forEach((rootChild, rootIndex) => {
          const kinds = paneKinds(rootChild.node);
          const rootElement =
            rootChild.node.type === 'split'
              ? document.querySelector(`[data-layout-root-child-id="${rootChild.node.id}"]`)
              : document.querySelector(`[data-panel-drag-root="${rootChild.node.panelKind}"]`);
          const rootDomRect = rootElement?.getBoundingClientRect();
          if (!rootDomRect || !isDroppableRect(rootDomRect.width, rootDomRect.height)) return;
          const rootRect: RectLike = {
            left: rootDomRect.left,
            top: rootDomRect.top,
            width: rootDomRect.width,
            height: rootDomRect.height,
            right: rootDomRect.right,
            bottom: rootDomRect.bottom,
          };
          kinds.forEach((kind) => {
            if (kind === sourceKind) return;
            if (kind.startsWith('tab-group:')) return;
            const el = document.querySelector(`[data-panel-drag-root="${kind}"]`);
            if (!el) return;
            const rect = el.getBoundingClientRect();
            if (!isDroppableRect(rect.width, rect.height)) return;
            targets.push({
              kind,
              paneRect: {
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                right: rect.right,
                bottom: rect.bottom,
              },
              rootRect,
              rootIndex,
            });
          });
        });
      } catch {
        return;
      }
      if (targets.length === 0) return;
      geometryRef.current = { targets };

      dragActiveRef.current = true;
      activePointerIdRef.current = activePointerId;
      let targetKindNow: string | null = null;
      let targetIntentNow: PanelDropIntent | null = null;
      pointRef.current = { x: startX, y: startY };
      setDrag({ targetKind: null, zone: null });
      const dragSurface = acquireDragSurface();
      window.getSelection()?.removeAllRanges();

      const isForeignPointer = (e: PointerEvent) =>
        activePointerId !== undefined &&
        typeof e.pointerId === 'number' &&
        e.pointerId !== activePointerId;

      const onMove = (e: PointerEvent) => {
        if (isForeignPointer(e)) return;
        if (typeof e.buttons === 'number' && e.buttons === 0) {
          finish({ commit: false, suppressClick: false });
          return;
        }
        moveGhost(e.clientX, e.clientY);
        const geo = geometryRef.current;
        if (!geo) return;
        let nextTarget: DropTarget | null = null;
        let nextIntent: PanelDropIntent | null = null;
        for (const target of geo.targets) {
          const intent = computePanelDropIntent({
            pointerX: e.clientX,
            pointerY: e.clientY,
            paneRect: target.paneRect,
            sourceRootIndex,
            targetRootIndex: target.rootIndex,
          });
          if (!intent) continue;
          nextTarget = target;
          nextIntent = intent;
          break;
        }
        const nextKind = nextTarget?.kind ?? null;
        if (nextKind !== targetKindNow || nextIntent !== targetIntentNow) {
          targetKindNow = nextKind;
          targetIntentNow = nextIntent;
          setDrag({
            targetKind: nextKind,
            zone: nextTarget && nextIntent ? computePanelDropZone(nextTarget.rootRect) : null,
          });
        }
      };

      let finished = false;
      const finish = (opts: { commit: boolean; suppressClick: boolean }) => {
        if (finished) return;
        finished = true;
        dragActiveRef.current = false;
        activePointerIdRef.current = undefined;
        geometryRef.current = null;
        setDrag(null);
        dragSurface.release();
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onPointerCancel);
        document.removeEventListener('visibilitychange', onHidden);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKey, true);
        cleanupRef.current = null;
        if (opts.commit && targetKindNow && targetIntentNow) {
          try {
            const layout = window.electronAPI.layout.getStateSync().layout;
            const op = swapRootSplitChildrenByKind(layout, sourceKind, targetKindNow);
            if (op.applied) {
              void window.electronAPI.layout
                .set(op.layout)
                .then((result) =>
                  result.persisted
                    ? toast.success(t('settings.appearance.layout.saved'))
                    : toast.error(t('settings.appearance.layout.saveFailed')),
                )
                .catch(() => toast.error(t('settings.appearance.layout.saveFailed')));
            }
          } catch {
            toast.error(t('settings.appearance.layout.saveFailed'));
          }
        }
        if (opts.suppressClick) {
          swallowCleanupRef.current?.();
          let cleared = false;
          let timerId: number | undefined;
          const clear = () => {
            if (cleared) return;
            cleared = true;
            if (timerId !== undefined) window.clearTimeout(timerId);
            window.removeEventListener('click', swallow, {
              capture: true,
            } as EventListenerOptions);
            if (swallowCleanupRef.current === clear) swallowCleanupRef.current = null;
          };
          const swallow = (ce: MouseEvent) => {
            ce.preventDefault();
            ce.stopPropagation();
            clear();
          };
          swallowCleanupRef.current = clear;
          window.addEventListener('click', swallow, { capture: true, once: true });
          timerId = window.setTimeout(clear, 100);
        }
      };
      const onUp = (e: PointerEvent) => {
        if (isForeignPointer(e)) return;
        finish({ commit: true, suppressClick: true });
      };
      const onPointerCancel = (e: PointerEvent) => {
        if (isForeignPointer(e)) return;
        finish({ commit: false, suppressClick: false });
      };
      const onCancel = () => finish({ commit: false, suppressClick: false });
      const onHidden = () => {
        if (document.visibilityState === 'hidden') finish({ commit: false, suppressClick: false });
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') finish({ commit: false, suppressClick: false });
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onPointerCancel);
      document.addEventListener('visibilitychange', onHidden);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKey, true);
      cleanupRef.current = () => finish({ commit: false, suppressClick: false });
    };

    const onPointerDown = (e: PointerEvent) => {
      const pointerId = typeof e.pointerId === 'number' ? e.pointerId : undefined;
      if (longPressCancelRef.current !== null) {
        const pendingPointerId = longPressPointerIdRef.current;
        if (pendingPointerId !== undefined && pointerId !== undefined && pointerId !== pendingPointerId) return;
        longPressCancelRef.current();
      }
      if (dragActiveRef.current) {
        const activePointerId = activePointerIdRef.current;
        if (activePointerId !== undefined && pointerId !== undefined && pointerId !== activePointerId) return;
        cleanupRef.current?.();
      }
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const root = target.closest('[data-panel-drag-root]');
      if (!root) return;
      const sourceKind = root.getAttribute('data-panel-drag-root');
      if (!sourceKind) return;
      if (sourceKind.startsWith('tab-group:')) return;
      if (target.closest('[data-rsb-resize-handle]')) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const onHandleSurface = !!target.closest('[data-panel-drag-handle]');

      if (onHandleSurface) {
        if (
          target.closest(
            'button, a, input, textarea, select, [role="menuitem"], [role="tab"], [data-tab-pill]',
          )
        )
          return;
        activateDrag(sourceKind, startX, startY, pointerId);
        return;
      }

      if (target.closest(LONG_PRESS_EXEMPT_SELECTOR)) return;
      const isForeignPendingPointer = (pe: PointerEvent) =>
        pointerId !== undefined && typeof pe.pointerId === 'number' && pe.pointerId !== pointerId;
      const timer = window.setTimeout(() => {
        longPressCancelRef.current = null;
        longPressPointerIdRef.current = undefined;
        stop();
        activateDrag(sourceKind, startX, startY, pointerId);
      }, LONG_PRESS_MS);
      const onMove = (me: PointerEvent) => {
        if (isForeignPendingPointer(me)) return;
        if (typeof me.buttons === 'number' && me.buttons === 0) {
          stop();
          return;
        }
        if (
          Math.abs(me.clientX - startX) > LONG_PRESS_MOVE_TOLERANCE_PX ||
          Math.abs(me.clientY - startY) > LONG_PRESS_MOVE_TOLERANCE_PX
        ) {
          stop();
        }
      };
      const onPendingEnd = (pe: PointerEvent) => {
        if (isForeignPendingPointer(pe)) return;
        stop();
      };
      const onPendingHidden = () => {
        if (document.visibilityState === 'hidden') stop();
      };
      const stop = () => {
        window.clearTimeout(timer);
        if (longPressCancelRef.current === stop) {
          longPressCancelRef.current = null;
          longPressPointerIdRef.current = undefined;
        }
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onPendingEnd);
        document.removeEventListener('pointercancel', onPendingEnd);
        document.removeEventListener('visibilitychange', onPendingHidden);
        window.removeEventListener('blur', stop);
      };
      longPressCancelRef.current = stop;
      longPressPointerIdRef.current = pointerId;
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onPendingEnd);
      document.addEventListener('pointercancel', onPendingEnd);
      document.addEventListener('visibilitychange', onPendingHidden);
      window.addEventListener('blur', stop);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      longPressCancelRef.current?.();
      longPressCancelRef.current = null;
      longPressPointerIdRef.current = undefined;
      document.removeEventListener('pointerdown', onPointerDown, true);
      cleanupRef.current?.();
      swallowCleanupRef.current?.();
      swallowCleanupRef.current = null;
    };
  }, [enabled, rowRef, sidebarBlockRef, t]);

  if (!drag) return null;
  const zone = drag.zone;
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
            borderColor: drag.targetKind ? 'var(--focus-ring)' : 'var(--border-default)',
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
