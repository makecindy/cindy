export const HEADER_HIDDEN_OPTIONS = { headerShown: false } as const;
const GESTURE_ENABLED_OPTIONS = { gestureEnabled: true } as const;
const GESTURE_DISABLED_OPTIONS = { gestureEnabled: false } as const;

export function stackGestureOptions(enabled: boolean) {
  return enabled ? GESTURE_ENABLED_OPTIONS : GESTURE_DISABLED_OPTIONS;
}
