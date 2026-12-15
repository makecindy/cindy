import { buildMobileReadableViewportLayout } from '@/session/responsiveViewportLayout';

export type MobileNativePlatform = 'ios' | 'android' | 'web' | 'native';

export interface MobileKeyboardLayoutInput {
  keyboardHeight: number;
  keyboardVisible: boolean;
  platform: MobileNativePlatform;
  safeAreaBottomInset?: number;
  screenHeight: number;
  screenWidth?: number;
}

export interface SessionNativeShellLayoutInput extends MobileKeyboardLayoutInput {
  attachmentPickerOpen: boolean;
  paletteOpen: boolean;
}

export interface SessionNativeShellLayout {
  contentMaxWidth: number;
  contentWidth: number;
  composerMaxHeight: number;
  composerScrollEnabled: boolean;
  keyboardAvoidingBehavior: 'height' | 'padding' | undefined;
  keyboardBottomInset: number;
  keyboardVerticalOffset: number;
  landscape: boolean;
  paletteMaxHeight: number;
  pendingAskHalfMaxHeight: number;
  pendingSurfaceExpandedHeight: number;
  pendingSurfaceMaxHeight: number;
  sheetMaxHeight: number;
  wideViewport: boolean;
}

const DEFAULT_SCREEN_HEIGHT = 812;
const MIN_KEYBOARD_VISIBLE_HEIGHT = 80;

export function buildSessionNativeShellLayout(
  input: SessionNativeShellLayoutInput,
): SessionNativeShellLayout {
  const screenHeight = normalizeDimension(input.screenHeight, DEFAULT_SCREEN_HEIGHT);
  const viewportLayout = buildMobileReadableViewportLayout({
    screenHeight,
    screenWidth: input.screenWidth,
  });
  const { contentMaxWidth, contentWidth, landscape, shortViewport, wideViewport } = viewportLayout;
  const keyboardOcclusion = input.keyboardVisible
    ? normalizeDimension(input.keyboardHeight, 0)
    : 0;
  const keyboardHeight = Math.min(keyboardOcclusion, Math.round(screenHeight * 0.62));
  const keyboardVisible = input.keyboardVisible && keyboardHeight >= MIN_KEYBOARD_VISIBLE_HEIGHT;
  const safeAreaBottomInset = normalizeDimension(input.safeAreaBottomInset, 0);
  const keyboardBottomInset = input.platform === 'ios'
    ? Math.max(0, keyboardOcclusion - safeAreaBottomInset)
    : 0;
  const availableHeight = Math.max(320, screenHeight - keyboardHeight);
  const compactByKeyboard = keyboardVisible && availableHeight < screenHeight * 0.72;
  const composerRatio = compactByKeyboard
    ? 0.42
    : input.attachmentPickerOpen
      ? shortViewport ? 0.5 : 0.46
      : shortViewport ? 0.3 : 0.36;
  const dynamicHeight = compactByKeyboard ? availableHeight : screenHeight;
  const composerMinHeight = compactByKeyboard
    ? shortViewport ? 112 : 156
    : shortViewport ? 118 : 196;
  const composerMaxLimit = compactByKeyboard
    ? shortViewport ? 188 : 264
    : shortViewport ? 184 : 360;
  const composerMaxHeight = clamp(
    Math.round(dynamicHeight * composerRatio),
    composerMinHeight,
    composerMaxLimit,
  );
  const sheetMaxHeight = clamp(
    Math.round(dynamicHeight * (compactByKeyboard ? 0.74 : 0.88)),
    compactByKeyboard ? shortViewport ? 220 : 280 : shortViewport ? 240 : 360,
    Math.round(screenHeight * (shortViewport ? 0.84 : 0.88)),
  );
  const pendingContentMaxHeight = compactByKeyboard
    ? clamp(
      Math.round(dynamicHeight * 0.54),
      shortViewport ? 160 : 210,
      Math.round(screenHeight * (shortViewport ? 0.68 : 0.72)),
    )
    : sheetMaxHeight;
  const pendingSurfaceMaxHeight = pendingContentMaxHeight + safeAreaBottomInset;
  const pendingSurfaceExpandedHeight = sheetMaxHeight + safeAreaBottomInset;
  const pendingAskHalfContentMaxHeight = compactByKeyboard
    ? pendingContentMaxHeight
    : clamp(
      Math.round(screenHeight * 0.46),
      shortViewport ? 220 : 280,
      shortViewport ? 320 : 410,
    );
  const pendingAskHalfMaxHeight = Math.min(
    pendingSurfaceExpandedHeight,
    pendingAskHalfContentMaxHeight + safeAreaBottomInset,
  );
  const paletteMaxHeight = clamp(
    Math.round(dynamicHeight * (compactByKeyboard ? 0.28 : 0.32)),
    compactByKeyboard ? shortViewport ? 96 : 112 : shortViewport ? 118 : 160,
    shortViewport ? 180 : 260,
  );

  return {
    contentMaxWidth,
    contentWidth,
    composerMaxHeight,
    composerScrollEnabled: keyboardVisible || input.attachmentPickerOpen || input.paletteOpen,
    keyboardAvoidingBehavior: keyboardAvoidingBehaviorForPlatform(input.platform),
    keyboardBottomInset,
    keyboardVerticalOffset: 0,
    landscape,
    paletteMaxHeight,
    pendingAskHalfMaxHeight,
    pendingSurfaceExpandedHeight,
    pendingSurfaceMaxHeight,
    sheetMaxHeight,
    wideViewport,
  };
}

export function keyboardAvoidingBehaviorForPlatform(
  platform: MobileNativePlatform,
): 'height' | 'padding' | undefined {
  if (platform === 'ios') return 'padding';
  if (platform === 'android' || platform === 'native') return 'height';
  return undefined;
}

function normalizeDimension(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
