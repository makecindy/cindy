import type { ITheme } from '@xterm/xterm';

export const TERMINAL_CANVAS = {
  background: '#1c1c1c',
  foreground: '#e6e6e6',
  cursor: '#e6e6e6',
  cursorAccent: '#1c1c1c',
  selectionBackground: '#3a4a5a',
} as const satisfies ITheme;
