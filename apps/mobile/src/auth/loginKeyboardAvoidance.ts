export interface LoginKeyboardRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DOCKED_KEYBOARD_WIDTH_RATIO = 0.95;
export const LOGIN_KEYBOARD_PANEL_GAP = 10;
export const LOGIN_KEYBOARD_RESIZE_THRESHOLD = 10;

export type LoginKeyboardShiftMode =
  | 'hidden'
  | 'docked'
  | 'floating-clear'
  | 'floating-overlap'
  | 'android-floating-exception'
  | 'clamped-fallback';

export interface LoginKeyboardShiftInput {
  platform: 'ios' | 'android';
  visible: boolean;
  keyboard: LoginKeyboardRect | null;
  panelBottomY: number;
  controlsUnion: LoginKeyboardRect;
  viewportWidth: number;
  viewportHeight: number;
  safeTop: number;
  fullViewportHeight: number;
  systemBarBottom: number;
}

export interface LoginKeyboardShiftResult {
  shift: number;
  mode: LoginKeyboardShiftMode;
}

export function rectsIntersect(a: LoginKeyboardRect, b: LoginKeyboardRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function isDockedKeyboard(
  keyboard: LoginKeyboardRect,
  viewportWidth: number,
): boolean {
  return keyboard.width >= viewportWidth * DOCKED_KEYBOARD_WIDTH_RATIO;
}

function computeDockedKeyboardTop(
  input: LoginKeyboardShiftInput,
  keyboard: LoginKeyboardRect,
): number {
  const screenYTop = Math.min(keyboard.y, input.viewportHeight);
  if (input.platform === 'android') {
    const viewportShrunk =
      input.fullViewportHeight - input.viewportHeight >
      LOGIN_KEYBOARD_RESIZE_THRESHOLD;
    if (!viewportShrunk) {
      return Math.max(
        0,
        input.fullViewportHeight - keyboard.height - input.systemBarBottom,
      );
    }
  }
  return screenYTop;
}

export function computeLoginKeyboardShift(
  input: LoginKeyboardShiftInput,
): LoginKeyboardShiftResult {
  const { keyboard, visible, controlsUnion } = input;
  if (!visible || keyboard == null || keyboard.height <= 0) {
    return { shift: 0, mode: 'hidden' };
  }
  const maxShift = Math.max(0, controlsUnion.y - input.safeTop);
  if (isDockedKeyboard(keyboard, input.viewportWidth)) {
    const keyboardTop = computeDockedKeyboardTop(input, keyboard);
    const required = Math.max(
      0,
      input.panelBottomY + LOGIN_KEYBOARD_PANEL_GAP - keyboardTop,
    );
    if (required > maxShift) return { shift: maxShift, mode: 'clamped-fallback' };
    return { shift: required, mode: 'docked' };
  }
  if (input.platform === 'android') {
    return { shift: 0, mode: 'android-floating-exception' };
  }
  if (!rectsIntersect(keyboard, controlsUnion)) {
    return { shift: 0, mode: 'floating-clear' };
  }
  const required = Math.max(
    0,
    controlsUnion.y + controlsUnion.height - keyboard.y,
  );
  if (required > maxShift) return { shift: maxShift, mode: 'clamped-fallback' };
  return { shift: required, mode: 'floating-overlap' };
}

export function controlsFullyVisibleAfterShift(
  input: LoginKeyboardShiftInput,
  result: LoginKeyboardShiftResult,
): boolean {
  const shifted: LoginKeyboardRect = {
    ...input.controlsUnion,
    y: input.controlsUnion.y - result.shift,
  };
  if (shifted.y < input.safeTop) return false;
  const keyboard = input.keyboard;
  if (!input.visible || keyboard == null || keyboard.height <= 0) return true;
  if (isDockedKeyboard(keyboard, input.viewportWidth)) {
    const keyboardTop = computeDockedKeyboardTop(input, keyboard);
    return shifted.y + shifted.height <= keyboardTop;
  }
  return !rectsIntersect(keyboard, shifted);
}
