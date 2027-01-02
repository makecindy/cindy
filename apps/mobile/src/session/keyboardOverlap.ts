import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform, type KeyboardEvent, type KeyboardMetrics } from 'react-native';
import { isDockedKeyboard } from '@/auth/loginKeyboardAvoidance';

type Viewport = { width: number; height: number };

export function isForeignKeyboardEvent(event: KeyboardEvent): boolean {
  return Platform.OS === 'ios' && (event as { isEventFromThisApp?: boolean }).isEventFromThisApp === false;
}

export function isOffscreenOrEmptyKeyboardFrame(frame: KeyboardMetrics, viewport: Viewport, windowOverlap?: number): boolean {
  return (frame.width <= 0 && frame.height <= 0)
    || (windowOverlap === undefined && frame.screenY >= viewport.height - 0.5);
}

export function iosKeyboardOverlap(frame: KeyboardMetrics, viewport: Viewport, windowOverlap?: number): number {
  if (isOffscreenOrEmptyKeyboardFrame(frame, viewport, windowOverlap)) return 0;
  if (frame.screenY >= viewport.height - 0.5 || isImplausibleIPhoneKeyboardFrame(frame, viewport)) {
    return windowOverlap === undefined ? fallbackKeyboardHeight(viewport)
      : Math.max(0, Math.min(viewport.height, windowOverlap));
  }
  const width = Platform.OS === 'ios' && Platform.isPad
    ? Math.max(0, Math.min(viewport.width, frame.screenX + frame.width) - Math.max(0, frame.screenX))
    : frame.width;
  return isDockedKeyboard({ ...frame, x: frame.screenX, y: frame.screenY, width }, viewport.width)
    && frame.screenY + frame.height >= viewport.height
    ? Math.max(0, Math.min(frame.height, viewport.height - frame.screenY))
    : 0;
}

export function isImplausibleIPhoneKeyboardFrame(frame: KeyboardMetrics, viewport: Viewport) {
  if (Platform.OS !== 'ios' || (Platform as { isPad?: boolean }).isPad === true) return false;
  if (isOffscreenOrEmptyKeyboardFrame(frame, viewport)) return false;
  return Math.abs(frame.width - viewport.width) > 1 || frame.screenY + frame.height < viewport.height - 1;
}

const DOCKED_KEYBOARD_HEIGHTS_KEY = 'cindy.mobile.keyboard-docked-height.v2';
const RECENT_DOCKED_KEYBOARDS = 6;
const KEYBOARD_SETTLING_MS = 1500;
const dockedKeyboardHeights = new Map<number, number[]>();
const dockedKeyboardRecordedAt = new Map<number, number>();
let dockedKeyboardHeightsLoaded = false;
const hydrationListeners = new Set<() => void>();

function recentDockedKeyboardHeight(width: number) {
  return Math.max(0, ...(dockedKeyboardHeights.get(Math.round(width)) ?? []));
}

export function subscribeDockedKeyboardHeights(listener: () => void) {
  hydrationListeners.add(listener);
  return () => { hydrationListeners.delete(listener); };
}

export function __resetDockedKeyboardHeightsForTest() {
  dockedKeyboardHeights.clear();
  dockedKeyboardRecordedAt.clear();
  dockedKeyboardHeightsLoaded = false;
}

export function loadDockedKeyboardHeights() {
  if (dockedKeyboardHeightsLoaded || Platform.OS !== 'ios') return;
  dockedKeyboardHeightsLoaded = true;
  void AsyncStorage.getItem(DOCKED_KEYBOARD_HEIGHTS_KEY)
    .then((raw) => {
      const saved: unknown = raw ? JSON.parse(raw) : null;
      if (!saved || typeof saved !== 'object') return;
      let changed = false;
      for (const [width, value] of Object.entries(saved)) {
        const key = Number(width);
        const heights = (Array.isArray(value) ? value : [value])
          .filter((height): height is number => typeof height === 'number' && height > 0);
        if (!Number.isFinite(key) || heights.length === 0) continue;
        const before = recentDockedKeyboardHeight(key);
        dockedKeyboardHeights.set(key,
          [...heights, ...(dockedKeyboardHeights.get(key) ?? [])].slice(-RECENT_DOCKED_KEYBOARDS));
        if (recentDockedKeyboardHeight(key) !== before) changed = true;
      }
      if (changed) for (const listener of [...hydrationListeners]) listener();
    })
    .catch(() => {});
}

export function rememberDockedKeyboard(frame: KeyboardMetrics, viewport: Viewport) {
  if (Platform.OS !== 'ios' || Platform.isPad || frame.height <= 0 || isImplausibleIPhoneKeyboardFrame(frame, viewport)
    || Math.abs(frame.screenY + frame.height - viewport.height) > 1) return;
  const key = Math.round(viewport.width);
  const value = Math.round(frame.height);
  const now = Date.now();
  const heights = dockedKeyboardHeights.get(key) ?? [];
  const settling = heights.length > 0 && now - (dockedKeyboardRecordedAt.get(key) ?? -Infinity) < KEYBOARD_SETTLING_MS;
  dockedKeyboardRecordedAt.set(key, now);
  const next = [...(settling ? heights.slice(0, -1) : heights), value].slice(-RECENT_DOCKED_KEYBOARDS);
  if (next.length === heights.length && next.every((height, index) => height === heights[index])) return;
  dockedKeyboardHeights.set(key, next);
  void AsyncStorage.setItem(DOCKED_KEYBOARD_HEIGHTS_KEY, JSON.stringify(Object.fromEntries(dockedKeyboardHeights)))
    .catch(() => {});
}

export function hasRememberedKeyboardHeight(viewport: Viewport) {
  return dockedKeyboardHeights.has(Math.round(viewport.width));
}

export function fallbackKeyboardHeight(viewport: Viewport) {
  const estimate = Math.round(viewport.width < viewport.height
    ? viewport.height * 0.38
    : Math.max(viewport.height * 0.42, 220));
  return Math.max(estimate, recentDockedKeyboardHeight(viewport.width));
}
