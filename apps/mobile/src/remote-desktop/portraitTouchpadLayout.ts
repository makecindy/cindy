import {
  windowDivision,
  type LayoutRect,
  type WindowGeometry,
} from "@/platform/windowGeometry";
import { foldDesktopRegion } from "./foldDesktopLayout";

export const PORTRAIT_TOUCHPAD_MIN_WIDTH = 160;
export const PORTRAIT_TOUCHPAD_MIN_MEDIA_HEIGHT = 180;
export const PORTRAIT_TOUCHPAD_MIN_PAD_HEIGHT = 160;
export const PORTRAIT_TOUCHPAD_MAX_PAD_HEIGHT = 280;
export const PORTRAIT_TOUCHPAD_GAP = 8;

export interface PortraitTouchpadLayoutInput {
  geometry: WindowGeometry;
  enabled: boolean;
  frameReady: boolean;
  canControl: boolean;
  landscape: boolean;
  keyboardOpen: boolean;
  pipActive: boolean;
  liveScreen: boolean;
  sharedWindow: boolean;
  topInset: number;
  toolbarHeight: number;
}

export interface PortraitTouchpadLayout {
  media: LayoutRect;
  touchpad: LayoutRect;
  bottomInset: number;
}

export function portraitTouchpadLayout(
  input: PortraitTouchpadLayoutInput,
): PortraitTouchpadLayout | null {
  const {
    geometry,
    enabled,
    frameReady,
    canControl,
    landscape,
    keyboardOpen,
    pipActive,
    liveScreen,
    sharedWindow,
    topInset,
    toolbarHeight,
  } = input;

  if (
    !enabled ||
    !frameReady ||
    !canControl ||
    landscape ||
    keyboardOpen ||
    pipActive ||
    liveScreen ||
    sharedWindow
  ) {
    return null;
  }

  if (
    !Number.isFinite(geometry.width) ||
    !Number.isFinite(geometry.height) ||
    geometry.width <= 0 ||
    geometry.height <= 0 ||
    geometry.width >= geometry.height
  ) {
    return null;
  }

  if (
    geometry.regularWidth ||
    geometry.barEdge !== "none" ||
    Boolean(geometry.windowControls)
  ) {
    return null;
  }

  if (
    foldDesktopRegion(geometry) !== null ||
    windowDivision(geometry) !== null
  ) {
    return null;
  }

  const safeLeft = Math.max(0, geometry.insets.left);
  const safeRight = Math.max(0, geometry.insets.right);
  const safeWidth = geometry.width - safeLeft - safeRight;
  if (safeWidth < PORTRAIT_TOUCHPAD_MIN_WIDTH) {
    return null;
  }

  const safeTopInset = Number.isFinite(topInset) ? topInset : 0;
  const safeToolbarHeight = Number.isFinite(toolbarHeight) ? toolbarHeight : 0;
  const safeTop = Math.max(0, geometry.insets.top, safeTopInset);
  const bottomReserve = Math.max(0, geometry.insets.bottom, safeToolbarHeight);
  const availableHeight = geometry.height - safeTop - bottomReserve;
  const requiredHeight =
    PORTRAIT_TOUCHPAD_MIN_MEDIA_HEIGHT +
    PORTRAIT_TOUCHPAD_MIN_PAD_HEIGHT +
    PORTRAIT_TOUCHPAD_GAP;
  if (availableHeight < requiredHeight) {
    return null;
  }

  const maxPadHeight = Math.min(
    PORTRAIT_TOUCHPAD_MAX_PAD_HEIGHT,
    availableHeight - PORTRAIT_TOUCHPAD_MIN_MEDIA_HEIGHT - PORTRAIT_TOUCHPAD_GAP,
  );
  const touchpadHeight = Math.max(
    PORTRAIT_TOUCHPAD_MIN_PAD_HEIGHT,
    Math.min(maxPadHeight, Math.round(availableHeight * 0.44)),
  );
  const mediaHeight = availableHeight - touchpadHeight - PORTRAIT_TOUCHPAD_GAP;

  const media: LayoutRect = {
    x: safeLeft,
    y: safeTop,
    width: safeWidth,
    height: mediaHeight,
  };
  const touchpad: LayoutRect = {
    x: safeLeft,
    y: safeTop + mediaHeight + PORTRAIT_TOUCHPAD_GAP,
    width: safeWidth,
    height: touchpadHeight,
  };
  const bottomInset = Math.max(0, geometry.height - (media.y + media.height));

  return { media, touchpad, bottomInset };
}
