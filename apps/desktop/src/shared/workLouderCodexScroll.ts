export const WORKLOUDER_JOYSTICK_ACTIVATION_DISTANCE = 0.5;

const MIN_SCROLL_SPEED = 90;
const MAX_SCROLL_SPEED = 2600;

export function normalizeJoystickIntensity(distance: number): number {
  if (!Number.isFinite(distance)) return 0;
  const usable =
    (distance - WORKLOUDER_JOYSTICK_ACTIVATION_DISTANCE) /
    (1 - WORKLOUDER_JOYSTICK_ACTIVATION_DISTANCE);
  return Math.max(0, Math.min(1, usable));
}

export function joystickScrollSpeed(intensity: number): number {
  if (!Number.isFinite(intensity) || intensity <= 0) return 0;
  const clamped = Math.min(1, intensity);
  return MIN_SCROLL_SPEED + (MAX_SCROLL_SPEED - MIN_SCROLL_SPEED) * clamped * clamped;
}

export function joystickScrollDelta(intensity: number, elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  const cappedMs = Math.min(elapsedMs, 100);
  return (joystickScrollSpeed(intensity) * cappedMs) / 1000;
}
