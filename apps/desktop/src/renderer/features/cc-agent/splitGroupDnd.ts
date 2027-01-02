import { isCompanionChatTarget } from '../bots/companionChatTarget';
import type { DropSide } from './splitGroupStore';
import type { SessionDragPreviewPalette } from '../../../shared/sessionDragPreview';
import { buildSessionDeepLink } from '@/lib/deepLink';
import {
  isSessionLinkDropTarget,
  SESSION_LINK_DROP_MIME,
  SESSION_LINK_DROP_TARGET_SELECTOR,
} from '@/lib/sessionLinkDrop';

export const SPLIT_GROUP_SESSION_MIME = 'application/x-cindy-session-id';
export { SESSION_LINK_DROP_MIME as SPLIT_GROUP_SESSION_LINK_MIME };
export const SPLIT_GROUP_COMPOSER_DROP_TARGET_SELECTOR = SESSION_LINK_DROP_TARGET_SELECTOR;
export const SPLIT_GROUP_DRAG_HANDLE_SELECTOR = '[data-split-group-drag-handle]';
export const SORTABLE_NATIVE_DND_SELECTOR = '[data-sortable-native-dnd="true"]';
export const SPLIT_GROUP_DRAG_INTERACTIVE_SELECTOR =
  'button, input, textarea, select, a[href], [role="menuitem"]';

export interface DropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SplitGroupDragDataTransfer {
  effectAllowed: string;
  clearData?(format?: string): void;
  setData(format: string, data: string): void;
  setDragImage?(image: Element, x: number, y: number): void;
}

interface SessionDragEventLike {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
  dataTransfer: SplitGroupDragDataTransfer;
  preventDefault(): void;
}

interface SessionDragEndEventLike {
  currentTarget: EventTarget | null;
}

let activeSessionDragCancelled = false;
let activeSessionDragCleanup: (() => void) | null = null;

export function resolveSessionDragPreviewPalette(): SessionDragPreviewPalette | undefined {
  if (typeof document === 'undefined' || typeof window === 'undefined') return undefined;
  const parent = document.body ?? document.documentElement;
  if (!parent) return undefined;

  const probe = document.createElement('div');
  probe.dataset.sessionDragPreviewPaletteProbe = 'true';
  probe.style.cssText =
    'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;';
  probe.style.backgroundColor = 'var(--surface-elevated)';
  probe.style.borderTop = '1px solid var(--border-default)';
  probe.style.color = 'var(--text-primary)';
  parent.appendChild(probe);
  try {
    const style = window.getComputedStyle(probe);
    return {
      surface: style.backgroundColor,
      border: style.borderTopColor,
      text: style.color,
    };
  } finally {
    probe.remove();
  }
}

function stopTrackingSessionDrag(): boolean {
  const cancelled = activeSessionDragCancelled;
  activeSessionDragCancelled = false;
  activeSessionDragCleanup?.();
  activeSessionDragCleanup = null;
  return cancelled;
}

function startTrackingSessionDrag(
  label: string,
  sessionId: string,
  deviceId: string | null | undefined,
  dragImageCleanup: () => void,
  onNativeDragEnd: () => void,
): void {
  stopTrackingSessionDrag();
  activeSessionDragCancelled = false;
  if (typeof window === 'undefined') {
    return;
  }
  const beginPreview = window.electronAPI?.maker?.beginSessionDragPreview;
  if (beginPreview) {
    const palette = resolveSessionDragPreviewPalette();
    if (palette) {
      void beginPreview(label, sessionId, deviceId, palette).catch(() => undefined);
    }
  }
  let previewEndSent = false;
  const signalPreviewEnd = () => {
    if (previewEndSent) return;
    previewEndSent = true;
    const endPreview = window.electronAPI?.maker?.endSessionDragPreview;
    try {
      endPreview?.(Date.now());
    } catch {
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    activeSessionDragCancelled = true;
    signalPreviewEnd();
  };
  const onDragEnd = () => onNativeDragEnd();
  const onPointerUp = () => onNativeDragEnd();
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('dragend', onDragEnd, true);
  const hasNativeMouseUpPath = window.electronAPI?.platform === 'darwin';
  if (!hasNativeMouseUpPath) {
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('mouseup', onPointerUp, true);
  }
  activeSessionDragCleanup = () => {
    signalPreviewEnd();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('dragend', onDragEnd, true);
    if (!hasNativeMouseUpPath) {
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('mouseup', onPointerUp, true);
    }
    dragImageCleanup();
  };
}

interface SplitGroupDragOptions {
  deviceId?: string | null;
}

export function writeSplitGroupSessionDragData(
  dataTransfer: SplitGroupDragDataTransfer,
  sessionIdInput: string,
  options?: SplitGroupDragOptions,
): boolean {
  const sessionId = sessionIdInput.trim();
  if (!sessionId) return false;
  dataTransfer.effectAllowed = 'copyMove';
  dataTransfer.clearData?.();
  dataTransfer.setData(SPLIT_GROUP_SESSION_MIME, sessionId);
  if (!isCompanionChatTarget(sessionId)) {
    dataTransfer.setData(SESSION_LINK_DROP_MIME, buildSessionDeepLink(sessionId, { deviceId: options?.deviceId }));
  }
  return true;
}

function installSessionDragPreview(dataTransfer: SplitGroupDragDataTransfer): () => void {
  if (typeof document === 'undefined' || !dataTransfer.setDragImage) return () => undefined;

  const transparentPreview = document.createElement('canvas');
  transparentPreview.width = 1;
  transparentPreview.height = 1;
  transparentPreview.dataset.sessionDragPreviewTransparent = 'true';
  transparentPreview.style.cssText =
    'position:fixed;left:0;top:0;width:1px;height:1px;pointer-events:none;';
  document.body?.appendChild(transparentPreview);
  try {
    dataTransfer.setDragImage(transparentPreview, 0, 0);
  } catch {
  }
  return () => transparentPreview.remove();
}

export function startSessionDrag(
  event: SessionDragEventLike,
  options: {
    sessionId: string;
    deviceId?: string | null;
    enabled: boolean;
    needsDedicatedHandle: boolean;
    label?: string;
    dragStartTarget?: Element | null;
  },
): boolean {
  const currentTarget =
    typeof Element !== 'undefined' && event.currentTarget instanceof Element
      ? event.currentTarget
      : null;
  const target =
    options.dragStartTarget ??
    (typeof Element !== 'undefined' && event.target instanceof Element ? event.target : null);
  const startedOnDedicatedHandle = Boolean(target?.closest(SPLIT_GROUP_DRAG_HANDLE_SELECTOR));
  const interactiveTarget = target?.closest(SPLIT_GROUP_DRAG_INTERACTIVE_SELECTOR);
  const startedOnInteractiveElement = Boolean(
    target &&
    currentTarget &&
    target !== currentTarget &&
    interactiveTarget && interactiveTarget !== currentTarget,
  );

  const nativeSortableOwnsGesture =
    !options.enabled &&
    !startedOnInteractiveElement &&
    currentTarget?.closest(SORTABLE_NATIVE_DND_SELECTOR) != null;

  if (
    !shouldStartSplitGroupDrag({
      enabled: options.enabled,
      needsDedicatedHandle: options.needsDedicatedHandle,
      startedOnDedicatedHandle,
      startedOnInteractiveElement,
    })
  ) {
    if (!nativeSortableOwnsGesture) event.preventDefault();
    return false;
  }

  if (
    !writeSplitGroupSessionDragData(event.dataTransfer, options.sessionId, {
      deviceId: options.deviceId,
    })
  ) {
    event.preventDefault();
    return false;
  }

  currentTarget?.setAttribute('data-session-dragging', 'true');
  const dragImageCleanup = installSessionDragPreview(event.dataTransfer);
  startTrackingSessionDrag(
    options.label || options.sessionId,
    options.sessionId,
    options.deviceId,
    dragImageCleanup,
    () => {
      finishSessionDrag({ currentTarget }, options.sessionId, options.deviceId);
    },
  );
  return true;
}

export function finishSessionDrag(
  event: SessionDragEndEventLike,
  sessionId: string,
  deviceId?: string | null,
): void {
  const currentTarget =
    typeof Element !== 'undefined' && event.currentTarget instanceof Element
      ? event.currentTarget
      : null;
  const wasSessionDrag = currentTarget?.getAttribute('data-session-dragging') === 'true';
  currentTarget?.removeAttribute('data-session-dragging');
  const cancelled = stopTrackingSessionDrag();
  if (!wasSessionDrag) return;
  if (cancelled) return;

  const openOutside = window.electronAPI?.maker?.openSessionInNewWindowIfDroppedOutside;
  if (!openOutside) return;
  void openOutside(sessionId, deviceId).catch(() => undefined);
}

export function hasSplitGroupSessionType(types: ArrayLike<string>): boolean {
  return Array.from(types).includes(SPLIT_GROUP_SESSION_MIME);
}

export function isSplitGroupComposerDropTarget(target: EventTarget | null): boolean {
  return isSessionLinkDropTarget(target);
}

export interface SplitDragSourceContext {
  editing: boolean;
  orcaRole?: string | null;
  inSortableContainer: boolean;
  sortableDragBlocked?: boolean;
  nativeSortable?: boolean;
  hasDedicatedHandle?: boolean;
}

export function needsDedicatedSplitGroupDragHandle(
  context: Pick<
    SplitDragSourceContext,
    'inSortableContainer' | 'sortableDragBlocked' | 'nativeSortable'
  >,
): boolean {
  return (
    context.inSortableContainer &&
    context.sortableDragBlocked !== true &&
    context.nativeSortable !== true
  );
}

export function isSplitGroupDragSource(context: SplitDragSourceContext): boolean {
  return (
    !context.editing &&
    context.orcaRole !== 'worker' &&
    (!needsDedicatedSplitGroupDragHandle(context) || context.hasDedicatedHandle === true)
  );
}

export interface SplitDragStartContext {
  enabled: boolean;
  needsDedicatedHandle: boolean;
  startedOnDedicatedHandle: boolean;
  startedOnInteractiveElement: boolean;
}

export function shouldStartSplitGroupDrag(context: SplitDragStartContext): boolean {
  if (!context.enabled || context.startedOnInteractiveElement) return false;
  return !context.needsDedicatedHandle || context.startedOnDedicatedHandle;
}

export function resolveSplitDropSide(
  rect: DropRect,
  clientX: number,
  clientY: number,
): DropSide | null {
  if (!(rect.width > 0 && rect.height > 0)) return null;
  const relativeX = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const relativeY = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  const horizontalSide: DropSide = relativeX < 0.5 ? 'left' : 'right';
  const verticalSide: DropSide = relativeY < 0.5 ? 'top' : 'bottom';
  const horizontalEdgeDistance = Math.min(relativeX, 1 - relativeX);
  const verticalEdgeDistance = Math.min(relativeY, 1 - relativeY);
  return horizontalEdgeDistance <= verticalEdgeDistance ? horizontalSide : verticalSide;
}
