import { useEffect } from 'react';
import { Dimensions, Platform } from 'react-native';

export interface ScreenEdgeInsetsInput {
  fallbackPortraitTop?: number;
  legacyPhoneLayout?: boolean;
  insets: { top: number; left: number; right: number };
  windowHeight: number;
  windowWidth: number;
}

export function isLegacyPhoneWindow(input: {
  platform: string; iosPad: boolean; version: string | number;
  windowWidth: number; windowHeight: number;
  screenWidth: number; screenHeight: number;
}): boolean {
  if (input.platform === 'ios') return !input.iosPad && Number.parseInt(String(input.version), 10) < 27;
  if (input.platform !== 'android') return false;
  const { screenWidth, screenHeight, windowWidth, windowHeight } = input;
  return Math.min(screenWidth, screenHeight) > 0 && Math.min(screenWidth, screenHeight) < 600
    && Math.abs(windowWidth - screenWidth) < 1
    && screenHeight >= windowHeight && screenHeight - windowHeight <= 96;
}

export interface ScreenEdgePadding {
  paddingLeft: number;
  paddingRight: number;
  paddingTop: number;
}

let stablePortraitTopMemory = 0;

export function resolveScreenEdgePadding(input: ScreenEdgeInsetsInput): ScreenEdgePadding {
  const top = sanitize(input.insets.top);
  const left = sanitize(input.insets.left);
  const right = sanitize(input.insets.right);
  const portrait = input.windowHeight > input.windowWidth;
  const landscapeResidue = input.legacyPhoneLayout === true && portrait && top <= 0 && (left > 0 || right > 0);
  if (landscapeResidue) {
    return {
      paddingLeft: 0,
      paddingRight: 0,
      paddingTop: sanitize(input.fallbackPortraitTop ?? 0),
    };
  }
  return { paddingLeft: left, paddingRight: right, paddingTop: top };
}

export function recordStablePortraitTop(input: {
  top: number;
  windowHeight: number;
  windowWidth: number;
}): void {
  if (input.windowHeight > input.windowWidth && Number.isFinite(input.top) && input.top > 0) {
    stablePortraitTopMemory = input.top;
  }
}

export function getStablePortraitTopMemory(): number {
  return stablePortraitTopMemory;
}

export function resetStablePortraitTopMemoryForTests(): void {
  stablePortraitTopMemory = 0;
}

export function useScreenEdgePadding(input: {
  insets: { top: number; left: number; right: number };
  legacyPhoneLayout?: boolean;
  windowHeight: number;
  windowWidth: number;
}): ScreenEdgePadding {
  const { insets, windowHeight, windowWidth } = input;
  useEffect(() => {
    recordStablePortraitTop({ top: insets.top, windowHeight, windowWidth });
  }, [insets.top, windowHeight, windowWidth]);
  return resolveScreenEdgePadding({
    legacyPhoneLayout: input.legacyPhoneLayout ?? isLegacyPhoneWindow({
      platform: Platform.OS, iosPad: Platform.OS === 'ios' && Platform.isPad,
      version: Platform.Version, windowWidth, windowHeight,
      screenWidth: Dimensions.get('screen').width, screenHeight: Dimensions.get('screen').height,
    }),
    fallbackPortraitTop: getStablePortraitTopMemory(),
    insets,
    windowHeight,
    windowWidth,
  });
}

function sanitize(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}
