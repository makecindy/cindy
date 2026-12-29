import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { cancelActiveSortable } from '@/components/sidebar/SortableList';
import { resolveSessionDragPreviewPalette } from '@/features/cc-agent/splitGroupDnd';
import { acquireDragSurface } from '@/lib/dragSurfaceLock';
import { moveTabToGroup } from './moveTab';
import { TAB_GROUP_IDS, type TabGroupId } from './tabGroups';

interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TabDropZone {
  group: TabGroupId;
  rect: RectLike;
}

const LEAVE_STRIP_MARGIN_PX = 14;
const EDGE_BAND_RATIO = 0.22;
const EDGE_BAND_MIN_PX = 72;
const EDGE_BAND_MAX_PX = 180;
const ZONE_INSET_PX = 6;

function bandThickness(size: number): number {
  return Math.min(EDGE_BAND_MAX_PX, Math.max(EDGE_BAND_MIN_PX, size * EDGE_BAND_RATIO));
}

export function computeChatEdgeZones(
  chatRect: RectLike,
  exclude: ReadonlySet<TabGroupId> = new Set(),
): TabDropZone[] {
  if (!(chatRect.width > 0 && chatRect.height > 0)) return [];
  const t = bandThickness(Math.min(chatRect.width, chatRect.height));
  const zones: TabDropZone[] = [];
  const push = (group: TabGroupId, rect: RectLike) => {
    if (!exclude.has(group)) zones.push({ group, rect });
  };
  push('left', { left: chatRect.left, top: chatRect.top, width: t, height: chatRect.height });
  push('right', {
    left: chatRect.left + chatRect.width - t,
    top: chatRect.top,
    width: t,
    height: chatRect.height,
  });
  push('top', { left: chatRect.left, top: chatRect.top, width: chatRect.width, height: t });
  push('bottom', {
    left: chatRect.left,
    top: chatRect.top + chatRect.height - t,
    width: chatRect.width,
    height: t,
  });
  return zones;
}

export function isPointerOutsideWindow(
  clientX: number,
  clientY: number,
  innerWidth: number,
  innerHeight: number,
): boolean {
  return clientX < 0 || clientY < 0 || clientX >= innerWidth || clientY >= innerHeight;
}

export function pickTabDropZone(
  x: number,
  y: number,
  zones: readonly TabDropZone[],
): TabDropZone | null {
  for (const zone of zones) {
    const { left, top, width, height } = zone.rect;
    if (x >= left && x <= left + width && y >= top && y <= top + height) return zone;
  }
  return null;
}

function rectOf(el: Element): RectLike {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function insetRect(rect: RectLike): RectLike {
  return {
    left: rect.left + ZONE_INSET_PX,
    top: rect.top + ZONE_INSET_PX,
    width: Math.max(0, rect.width - ZONE_INSET_PX * 2),
    height: Math.max(0, rect.height - ZONE_INSET_PX * 2),
  };
}

function collectZones(sourceGroup: TabGroupId): TabDropZone[] {
  const zones: TabDropZone[] = [];
  for (const strip of document.querySelectorAll<HTMLElement>('[data-tab-group-strip]')) {
    const group = strip.getAttribute('data-tab-group-strip');
    if (!group || group === sourceGroup) continue;
    if (!(TAB_GROUP_IDS as readonly string[]).includes(group)) continue;
    const rect = rectOf(strip);
    if (rect.width < 24 || rect.height < 12) continue;
    zones.push({ group: group as TabGroupId, rect });
  }

  if (sourceGroup !== 'right') {
    const sidebar = document.querySelector(
      '[data-panel-drag-root="right-tabs"]:not([aria-hidden="true"])',
    );
    if (sidebar) {
      const rect = rectOf(sidebar);
      if (rect.width > 0 && rect.height > 0) zones.push({ group: 'right', rect });
    }
  }
  const chat = document.querySelector('[data-panel-drag-root="chat-main"]');
  if (chat) zones.push(...computeChatEdgeZones(rectOf(chat), new Set([sourceGroup])));
  return zones;
}

interface DragRenderState {
  label: string;
  zone: TabDropZone | null;
  outside: boolean;
}

interface TabDragControllerProps {
  sessionId: string | null;
  enabled: boolean;
  onPopOut?: (tabId: string, point: { x: number; y: number }) => void;
}

export function TabDragController({
  sessionId,
  enabled,
  onPopOut,
}: TabDragControllerProps): ReactNode {
  const [drag, setDrag] = useState<DragRenderState | null>(null);
  const activeRef = useRef(false);
  const activePointerIdRef = useRef<number | undefined>(undefined);
  const pendingCancelRef = useRef<(() => void) | null>(null);
  const pendingPointerIdRef = useRef<number | undefined>(undefined);
  const swallowCleanupRef = useRef<(() => void) | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const pointRef = useRef({ x: 0, y: 0 });
  const cleanupRef = useRef<(() => void) | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const onPopOutRef = useRef(onPopOut);
  onPopOutRef.current = onPopOut;

  useEffect(() => {
    if (!enabled) return;

    const moveGhost = (x: number, y: number) => {
      pointRef.current = { x, y };
      const node = ghostRef.current;
      if (node) node.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };

    const takeOver = (
      tabId: string,
      sourceGroup: TabGroupId,
      label: string,
      x: number,
      y: number,
      activePointerId?: number,
    ) => {
      const zones = collectZones(sourceGroup);
      const canPopOut = Boolean(onPopOutRef.current);
      if (zones.length === 0 && !canPopOut) return false;
      cancelActiveSortable();
      activeRef.current = true;
      activePointerIdRef.current = activePointerId;
      let current: TabDropZone | null = null;
      let outside = false;
      let lastScreen = { x: 0, y: 0 };
      pointRef.current = { x, y };
      setDrag({ label, zone: null, outside: false });
      const previewApi = canPopOut ? window.electronAPI?.sidebarTabWindow : undefined;
      const palette = previewApi?.beginDragPreview ? resolveSessionDragPreviewPalette() : undefined;
      if (previewApi?.beginDragPreview && palette) {
        void previewApi.beginDragPreview(label, palette).catch(() => undefined);
      }
      const dragSurface = acquireDragSurface();
      window.getSelection()?.removeAllRanges();

      const isForeignPointer = (e: PointerEvent) =>
        activePointerId !== undefined &&
        typeof e.pointerId === 'number' &&
        e.pointerId !== activePointerId;

      const armClickSwallow = () => {
        swallowCleanupRef.current?.();
        let cleared = false;
        let timerId: number | undefined;
        const clear = () => {
          if (cleared) return;
          cleared = true;
          if (timerId !== undefined) window.clearTimeout(timerId);
          window.removeEventListener('click', swallow, { capture: true } as EventListenerOptions);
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
      };

      const onMove = (e: PointerEvent) => {
        if (isForeignPointer(e)) return;
        if (typeof e.buttons === 'number' && e.buttons === 0) {
          finish({ commit: false, suppressClick: false });
          return;
        }
        moveGhost(e.clientX, e.clientY);
        lastScreen = { x: e.screenX, y: e.screenY };
        const nextOutside =
          canPopOut &&
          isPointerOutsideWindow(e.clientX, e.clientY, window.innerWidth, window.innerHeight);
        const next = nextOutside ? null : pickTabDropZone(e.clientX, e.clientY, zones);
        if (next !== current || nextOutside !== outside) {
          current = next;
          outside = nextOutside;
          setDrag({ label, zone: next, outside: nextOutside });
        }
      };
      let finished = false;
      const finish = (opts: { commit: boolean; suppressClick: boolean }) => {
        if (finished) return;
        finished = true;
        activeRef.current = false;
        activePointerIdRef.current = undefined;
        setDrag(null);
        dragSurface.release();
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onPointerCancel);
        document.removeEventListener('visibilitychange', onHidden);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKey, true);
        cleanupRef.current = null;
        try {
          previewApi?.endDragPreview?.();
        } catch {
        }
        if (opts.commit && outside) {
          onPopOutRef.current?.(tabId, lastScreen);
        } else if (opts.commit && current) {
          moveTabToGroup(tabId, current.group, sessionIdRef.current);
        }
        if (opts.suppressClick) {
          armClickSwallow();
        }
      };
      const onUp = (e: PointerEvent) => {
        if (isForeignPointer(e)) return;
        lastScreen = { x: e.screenX, y: e.screenY };
        if (canPopOut) {
          outside = isPointerOutsideWindow(
            e.clientX,
            e.clientY,
            window.innerWidth,
            window.innerHeight,
          );
        }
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
      return true;
    };

    const onPointerDown = (e: PointerEvent) => {
      const downPointerId = typeof e.pointerId === 'number' ? e.pointerId : undefined;
      if (pendingCancelRef.current !== null) {
        const pendingPointerId = pendingPointerIdRef.current;
        if (
          pendingPointerId !== undefined &&
          downPointerId !== undefined &&
          downPointerId !== pendingPointerId
        ) {
          return;
        }
      }
      if (activeRef.current) {
        const activePointerId = activePointerIdRef.current;
        if (activePointerId !== undefined && downPointerId !== undefined && downPointerId !== activePointerId) return;
        cleanupRef.current?.();
      }
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      const pill = target?.closest<HTMLElement>('[data-tab-pill]');
      if (!pill || target?.closest('[data-no-drag]')) return;
      const strip = pill.closest<HTMLElement>('[data-tab-group-strip]');
      const sourceGroup = strip?.getAttribute('data-tab-group-strip');
      if (!strip || !sourceGroup || !(TAB_GROUP_IDS as readonly string[]).includes(sourceGroup))
        return;
      const tabId = pill.getAttribute('data-tab-pill');
      if (!tabId) return;
      pendingCancelRef.current?.();
      const stripRect = strip.getBoundingClientRect();
      const label = pill.textContent?.trim() ?? '';
      const pointerId = typeof e.pointerId === 'number' ? e.pointerId : undefined;

      const isForeignPendingPointer = (pe: PointerEvent) =>
        pointerId !== undefined && typeof pe.pointerId === 'number' && pe.pointerId !== pointerId;

      const onMove = (me: PointerEvent) => {
        if (isForeignPendingPointer(me)) return;
        if (typeof me.buttons === 'number' && me.buttons === 0) {
          stop();
          return;
        }
        const outside =
          me.clientY < stripRect.top - LEAVE_STRIP_MARGIN_PX ||
          me.clientY > stripRect.bottom + LEAVE_STRIP_MARGIN_PX ||
          me.clientX < stripRect.left - LEAVE_STRIP_MARGIN_PX ||
          me.clientX > stripRect.right + LEAVE_STRIP_MARGIN_PX;
        if (!outside) return;
        stop();
        takeOver(tabId, sourceGroup as TabGroupId, label, me.clientX, me.clientY, pointerId);
      };
      const onPendingEnd = (pe: PointerEvent) => {
        if (isForeignPendingPointer(pe)) return;
        stop();
      };
      const onPendingHidden = () => {
        if (document.visibilityState === 'hidden') stop();
      };
      const stop = () => {
        if (pendingCancelRef.current === stop) {
          pendingCancelRef.current = null;
          pendingPointerIdRef.current = undefined;
        }
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onPendingEnd);
        document.removeEventListener('pointercancel', onPendingEnd);
        document.removeEventListener('visibilitychange', onPendingHidden);
        window.removeEventListener('blur', stop);
      };
      pendingCancelRef.current = stop;
      pendingPointerIdRef.current = pointerId;
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onPendingEnd);
      document.addEventListener('pointercancel', onPendingEnd);
      document.addEventListener('visibilitychange', onPendingHidden);
      window.addEventListener('blur', stop);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      pendingCancelRef.current?.();
      pendingCancelRef.current = null;
      pendingPointerIdRef.current = undefined;
      document.removeEventListener('pointerdown', onPointerDown, true);
      cleanupRef.current?.();
      swallowCleanupRef.current?.();
      swallowCleanupRef.current = null;
    };
  }, [enabled]);

  if (!drag) return null;
  const zone = drag.zone ? insetRect(drag.zone.rect) : null;
  if (drag.outside) return null;
  return createPortal(
    <>
      {zone && (
        <div
          aria-hidden
          data-testid="tab-drop-zone"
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
          className="flex h-[30px] max-w-[220px] items-center rounded-lg border px-2.5 text-12 font-medium text-[var(--text-primary)] animate-fade-in"
          style={{
            transform: 'translate(-50%, -140%)',
            background: 'var(--surface-elevated)',
            borderColor: drag.zone ? 'var(--focus-ring)' : 'var(--border-default)',
            boxShadow: 'var(--shadow-menu)',
            opacity: 0.95,
          }}
        >
          <span className="truncate">{drag.label}</span>
        </div>
      </div>
    </>,
    document.body,
  );
}
