export interface MobileReadableViewportLayoutInput {
  screenHeight?: number;
  screenWidth?: number;
}

export interface MobileReadableViewportLayout {
  contentMaxWidth: number;
  contentWidth: number;
  landscape: boolean;
  shortViewport: boolean;
  wideViewport: boolean;
}

const DEFAULT_SCREEN_WIDTH = 390;
const DEFAULT_SCREEN_HEIGHT = 812;
const SHORT_VIEWPORT_HEIGHT = 520;
const WIDE_VIEWPORT_WIDTH = 700;
const WIDE_VIEWPORT_SIDE_INSET = 48;
const MAX_READABLE_CONTENT_WIDTH = 760;

export function buildMobileReadableViewportLayout(
  input: MobileReadableViewportLayoutInput,
): MobileReadableViewportLayout {
  const screenWidth = normalizeDimension(input.screenWidth, DEFAULT_SCREEN_WIDTH);
  const screenHeight = normalizeDimension(input.screenHeight, DEFAULT_SCREEN_HEIGHT);
  const landscape = screenWidth > screenHeight;
  const shortViewport = screenHeight < SHORT_VIEWPORT_HEIGHT;
  const wideViewport = screenWidth >= WIDE_VIEWPORT_WIDTH || landscape;
  const contentMaxWidth = readableContentWidth(screenWidth);

  return {
    contentMaxWidth,
    contentWidth: contentMaxWidth,
    landscape,
    shortViewport,
    wideViewport,
  };
}

export function readableContentWidth(screenWidth: number): number {
  'worklet';
  const fullInsetWidth = MAX_READABLE_CONTENT_WIDTH + WIDE_VIEWPORT_SIDE_INSET * 2;
  const insetProgress = Math.min(Math.max((screenWidth - WIDE_VIEWPORT_WIDTH) / (fullInsetWidth - WIDE_VIEWPORT_WIDTH), 0), 1);
  return Math.min(screenWidth - WIDE_VIEWPORT_SIDE_INSET * 2 * insetProgress, MAX_READABLE_CONTENT_WIDTH);
}

function normalizeDimension(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value !== undefined && value > 0 ? value : fallback;
}
