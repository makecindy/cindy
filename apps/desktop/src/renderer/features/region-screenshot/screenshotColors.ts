export const SCREENSHOT_INK = {
  red: '#FF3B30',
  yellow: '#FFCC00',
  green: '#34C759',
  blue: '#007AFF',
  black: '#000000',
  white: '#FFFFFF',
} as const;

export type ScreenshotInk = keyof typeof SCREENSHOT_INK;

export const SCREENSHOT_OVERLAY = {
  backdrop: '#000000',
  shade: 'rgba(0, 0, 0, 0.45)',
  edge: '#FFFFFF',
  edgeOuter: 'rgba(0, 0, 0, 0.6)',
  crosshair: 'rgba(0, 0, 0, 0.35)',
} as const;
