import type { VoiceInputShortcut } from './voiceInputData.js';

export type WaylandPortalShortcutId = 'voice-input';

export type WaylandPortalUnavailableReason =
  | 'app-id-required'
  | 'portal-unavailable';

export interface WaylandPortalShortcutBinding {
  id: WaylandPortalShortcutId;
  description: string;
  triggerDescription: string;
}

export interface WaylandGlobalShortcutsStatus {
  isWayland: boolean;
  portalAvailable: boolean;
  triggers: Partial<Record<WaylandPortalShortcutId, string>>;
  boundShortcuts?: Partial<Record<WaylandPortalShortcutId, boolean>>;
  unavailableReason?: WaylandPortalUnavailableReason;
  isHyprland?: boolean;
  appId?: string;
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
  boundShortcuts: {},
};

export const DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER = 'CTRL+ALT+space';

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

export function resolveWaylandVoicePreferredTrigger(
  shortcut: VoiceInputShortcut | null | undefined,
): string {
  const trigger = voiceShortcutToXdgPreferredTrigger(shortcut);
  if (!trigger || trigger === 'ALT+space') {
    return DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER;
  }
  return trigger;
}
