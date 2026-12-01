import type { VoiceInputShortcut } from './voiceInputData.js';

export type WaylandPortalShortcutId = 'voice-input';

export interface WaylandPortalShortcutBinding {
  id: WaylandPortalShortcutId;
  description: string;
  triggerDescription: string;
}

export interface WaylandGlobalShortcutsStatus {
  /** True only when running on Linux under a Wayland desktop session. */
  isWayland: boolean;
  /** True only after org.freedesktop.portal.GlobalShortcuts created a session. */
  portalAvailable: boolean;
  /** Compositor-assigned display triggers indexed by shortcut ID. */
  triggers: Partial<Record<WaylandPortalShortcutId, string>>;
}

export interface WaylandGlobalShortcutsConfigureResult {
  ok: boolean;
  cancelled?: boolean;
  status: WaylandGlobalShortcutsStatus;
}

export const EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS: WaylandGlobalShortcutsStatus = {
  isWayland: false,
  portalAvailable: false,
  triggers: {},
};

const CODE_TO_XKB_KEYSYM: Readonly<Record<string, string>> = {
  Space: 'space',
  Enter: 'Return',
  Tab: 'Tab',
  Backspace: 'BackSpace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Minus: 'minus',
  Equal: 'equal',
  BracketLeft: 'bracketleft',
  BracketRight: 'bracketright',
  Backslash: 'backslash',
  Semicolon: 'semicolon',
  Quote: 'apostrophe',
  Backquote: 'grave',
  Comma: 'comma',
  Period: 'period',
  Slash: 'slash',
};

function codeToXkbKeysym(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return CODE_TO_XKB_KEYSYM[code] ?? null;
}

/**
 * Convert a Cindy VoiceInputShortcut into an XDG `preferred_trigger` string.
 * Bare modifiers and Fn shortcuts have no portable XDG preferred-trigger syntax
 * and return null (the compositor dialog still lets the user pick a trigger).
 */
export function voiceShortcutToXdgPreferredTrigger(
  shortcut: VoiceInputShortcut | null | undefined,
): string | null {
  if (!shortcut || shortcut.trigger === 'modifier' || shortcut.modifiers.fn) return null;
  const key = codeToXkbKeysym(shortcut.code);
  if (!key) return null;
  const parts: string[] = [];
  if (shortcut.modifiers.ctrl) parts.push('CTRL');
  if (shortcut.modifiers.alt) parts.push('ALT');
  if (shortcut.modifiers.shift) parts.push('SHIFT');
  if (shortcut.modifiers.meta) parts.push('LOGO');
  parts.push(key);
  return parts.join('+');
}
