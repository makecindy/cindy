import { CONTENT_HEADER_HEIGHT_PX } from '@/components/layout/ContentHeader';

/** Keep the floating bar clear of the 46px Electron titlebar / traffic lights / Windows controls. */
export const FLOATING_VOICE_TOP_CHROME_INSET_PX = CONTENT_HEADER_HEIGHT_PX + 8;
export const FLOATING_VOICE_EDGE_MARGIN_PX = 12;
export const FLOATING_VOICE_DEFAULT_EDGE_OFFSET_PX = 16;
export const FLOATING_VOICE_DEFAULT_WIDTH_PX = 520;
export const FLOATING_VOICE_DEFAULT_HEIGHT_PX = 64;
export const FLOATING_VOICE_DRAG_THRESHOLD_PX = 6;
export const FLOATING_VOICE_HANDLE_DRAG_THRESHOLD_PX = 2;
export const FLOATING_VOICE_KEYBOARD_STEP_PX = 16;
export const FLOATING_VOICE_KEYBOARD_LARGE_STEP_PX = 48;

export type FloatingVoiceAnchor = 'top-center' | 'bottom-right';
export type FloatingVoicePopoverSide = 'top' | 'bottom';

export interface FloatingVoicePoint {
  x: number;
  y: number;
}

export interface FloatingVoiceViewport {
  width: number;
  height: number;
}

export interface FloatingVoiceSize {
  width: number;
  height: number;
}

export interface FloatingVoiceBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface FloatingVoiceDragEligibility {
  allowed: boolean;
  thresholdPx: number;
}

/** Routes rendered inside SettingsSidebar's full-window frame (including top-left Back button). */
export function isVoiceSettingsOverlayRoute(pathname: string): boolean {
  return (
    pathname === '/settings' ||
    pathname === '/cloud-settings' ||
    pathname === '/device-settings'
  );
}

/**
 * Default resting anchor when the user has not manually moved the floating bar:
 * - Settings routes: bottom-right, staying clear of the top-left exit button, sidebar,
 *   window controls, bottom-left update banner, and the top settings cards.
 * - Other routes (chats, inbox, bots): top-center below the 46px titlebar, staying clear
 *   of the bottom composer and left sidebar.
 */
export function resolveDefaultFloatingAnchor(pathname: string): FloatingVoiceAnchor {
  return isVoiceSettingsOverlayRoute(pathname) ? 'bottom-right' : 'top-center';
}

function normalizePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveEffectiveSize(
  viewport: FloatingVoiceViewport,
  size: FloatingVoiceSize,
): FloatingVoiceSize {
  const vw = Math.max(0, Number.isFinite(viewport.width) ? viewport.width : 0);
  const maxWidth = Math.max(0, vw - FLOATING_VOICE_EDGE_MARGIN_PX * 2);
  const fallbackWidth = maxWidth > 0 ? Math.min(FLOATING_VOICE_DEFAULT_WIDTH_PX, maxWidth) : FLOATING_VOICE_DEFAULT_WIDTH_PX;
  return {
    width: normalizePositive(size.width, fallbackWidth),
    height: normalizePositive(size.height, FLOATING_VOICE_DEFAULT_HEIGHT_PX),
  };
}

export function computeFloatingVoiceBounds(
  viewport: FloatingVoiceViewport,
  size: FloatingVoiceSize,
): FloatingVoiceBounds {
  const vw = Math.max(0, Number.isFinite(viewport.width) ? viewport.width : 0);
  const vh = Math.max(0, Number.isFinite(viewport.height) ? viewport.height : 0);
  const effective = resolveEffectiveSize(viewport, size);

  const centeredX = Math.max(0, (vw - effective.width) / 2);
  const minX = Math.min(FLOATING_VOICE_EDGE_MARGIN_PX, centeredX);
  const maxX = Math.max(minX, vw - effective.width - FLOATING_VOICE_EDGE_MARGIN_PX);

  const maxYCandidate = vh - effective.height - FLOATING_VOICE_EDGE_MARGIN_PX;
  let minY: number;
  let maxY: number;
  if (maxYCandidate >= FLOATING_VOICE_TOP_CHROME_INSET_PX) {
    minY = FLOATING_VOICE_TOP_CHROME_INSET_PX;
    maxY = maxYCandidate;
  } else {
    minY = Math.max(0, Math.min(FLOATING_VOICE_EDGE_MARGIN_PX, maxYCandidate));
    maxY = Math.max(minY, maxYCandidate);
  }

  return { minX, maxX, minY, maxY };
}

export function clampFloatingVoicePoint(
  point: FloatingVoicePoint,
  viewport: FloatingVoiceViewport,
  size: FloatingVoiceSize,
): FloatingVoicePoint {
  const bounds = computeFloatingVoiceBounds(viewport, size);
  const clampedX = Math.min(bounds.maxX, Math.max(bounds.minX, Number.isFinite(point.x) ? point.x : bounds.minX));
  const clampedY = Math.min(bounds.maxY, Math.max(bounds.minY, Number.isFinite(point.y) ? point.y : bounds.minY));
  return {
    x: Math.round(clampedX),
    y: Math.round(clampedY),
  };
}

export function resolveDefaultFloatingVoicePoint(
  anchor: FloatingVoiceAnchor,
  viewport: FloatingVoiceViewport,
  size: FloatingVoiceSize,
): FloatingVoicePoint {
  const effective = resolveEffectiveSize(viewport, size);
  const raw: FloatingVoicePoint =
    anchor === 'bottom-right'
      ? {
          x: viewport.width - effective.width - FLOATING_VOICE_DEFAULT_EDGE_OFFSET_PX,
          y: viewport.height - effective.height - FLOATING_VOICE_DEFAULT_EDGE_OFFSET_PX,
        }
      : {
          x: (viewport.width - effective.width) / 2,
          y: FLOATING_VOICE_TOP_CHROME_INSET_PX,
        };
  return clampFloatingVoicePoint(raw, viewport, effective);
}

/** Open the transcript popover downward when the bar sits in the upper half, upward in the lower half. */
export function resolveFloatingPopoverSide(
  point: FloatingVoicePoint,
  viewport: FloatingVoiceViewport,
  size: FloatingVoiceSize,
): FloatingVoicePopoverSide {
  const effective = resolveEffectiveSize(viewport, size);
  const vh = Math.max(0, Number.isFinite(viewport.height) ? viewport.height : 0);
  if (vh <= 0) return 'bottom';
  return point.y + effective.height / 2 > vh / 2 ? 'top' : 'bottom';
}

/**
 * Decide whether a pointerdown target inside the floating voice slot may initiate dragging.
 * - Grip handle starts dragging almost immediately (2px jitter guard preserves double-click reset).
 * - Action buttons, error alerts, and form inputs never start dragging.
 * - Identity area & bar background drag after moving >= 6px so normal clicks still toggle details.
 */
export function canStartFloatingVoiceDrag(target: EventTarget | null): FloatingVoiceDragEligibility {
  if (!target || typeof (target as Element).closest !== 'function') {
    return { allowed: false, thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX };
  }
  const el = target as Element;
  if (el.closest('[data-voice-drag-handle]')) {
    return { allowed: true, thresholdPx: FLOATING_VOICE_HANDLE_DRAG_THRESHOLD_PX };
  }
  if (
    el.closest(
      '.companion-voice-actions, .companion-voice-error, input, textarea, select, a, [contenteditable="true"]',
    )
  ) {
    return { allowed: false, thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX };
  }
  const interactive = el.closest('button, [role="button"]');
  if (interactive && !interactive.classList.contains('companion-voice-identity')) {
    return { allowed: false, thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX };
  }
  if (el.closest('.companion-voice-bar') || el.classList.contains('companion-voice-floating-slot')) {
    return { allowed: true, thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX };
  }
  return { allowed: false, thresholdPx: FLOATING_VOICE_DRAG_THRESHOLD_PX };
}
