import type { VoiceInputShortcut } from './voiceInputData.js';

export type WaylandPortalShortcutId = 'voice-input';

export type WaylandPortalUnavailableReason =
  | 'app-id-required'
  | 'helper-dependency-missing'
  | 'portal-unavailable';

export function isWaylandPortalUnavailableReason(
  value: unknown,
): value is WaylandPortalUnavailableReason {
  return (
    value === 'app-id-required' ||
    value === 'helper-dependency-missing' ||
    value === 'portal-unavailable'
  );
}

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

const WAYLAND_MODIFIER_LABELS: Readonly<Record<string, 'Ctrl' | 'Alt' | 'Shift' | 'Meta'>> = {
  control: 'Ctrl',
  ctrl: 'Ctrl',
  primary: 'Ctrl',
  alt: 'Alt',
  mod1: 'Alt',
  shift: 'Shift',
  super: 'Meta',
  meta: 'Meta',
  mod4: 'Meta',
  logo: 'Meta',
  win: 'Meta',
};

const WAYLAND_MODIFIER_ORDER: ReadonlyArray<'Ctrl' | 'Alt' | 'Shift' | 'Meta'> = [
  'Ctrl',
  'Alt',
  'Shift',
  'Meta',
];

const WAYLAND_KEYSYM_LABELS: Readonly<Record<string, string>> = {
  space: 'Space',
  return: 'Enter',
  enter: 'Enter',
  kp_enter: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  escape: 'Esc',
  esc: 'Esc',
  tab: 'Tab',
  iso_left_tab: 'Tab',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  page_up: 'PageUp',
  pageup: 'PageUp',
  prior: 'PageUp',
  pgup: 'PageUp',
  page_down: 'PageDown',
  pagedown: 'PageDown',
  next: 'PageDown',
  pgdn: 'PageDown',
  up: '↑',
  arrowup: '↑',
  down: '↓',
  arrowdown: '↓',
  left: '←',
  arrowleft: '←',
  right: '→',
  arrowright: '→',
  minus: '-',
  equal: '=',
  plus: '+',
  bracketleft: '[',
  bracketright: ']',
  backslash: '\\',
  semicolon: ';',
  apostrophe: "'",
  grave: '`',
  comma: ',',
  period: '.',
  slash: '/',
};

const WAYLAND_PUNCTUATION_KEYS = new Set(['-', '=', '[', ']', '\\', ';', "'", '`', ',', '.', '/']);

function formatWaylandTriggerKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const mapped = WAYLAND_KEYSYM_LABELS[lower];
  if (mapped) return mapped;
  const fnMatch = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(trimmed);
  if (fnMatch) return `F${fnMatch[1]}`;
  if (/^[a-zA-Z]$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9]$/.test(trimmed)) return trimmed;
  if (WAYLAND_PUNCTUATION_KEYS.has(trimmed)) return trimmed;
  return null;
}

function formatNormalizedWaylandCombo(
  rawModifiers: readonly string[],
  rawKey: string,
): string | null {
  const modifiers = new Set<'Ctrl' | 'Alt' | 'Shift' | 'Meta'>();
  for (const mod of rawModifiers) {
    const label = WAYLAND_MODIFIER_LABELS[mod.trim().toLowerCase()];
    if (!label) return null;
    modifiers.add(label);
  }
  const keyLabel = formatWaylandTriggerKey(rawKey);
  if (!keyLabel) return null;
  const parts: string[] = WAYLAND_MODIFIER_ORDER.filter((mod) => modifiers.has(mod));
  parts.push(keyLabel);
  return parts.join(' + ');
}

export function formatWaylandTriggerDescription(
  raw: string | null | undefined,
): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^press\s+/i, '').trim();
  if (!stripped) return trimmed;

  const gtkMatch = /^((?:<[^<>\s]+>)+)([^<>\s]+)$/.exec(stripped);
  if (gtkMatch) {
    const modBlock = gtkMatch[1]!;
    const rawKey = gtkMatch[2]!;
    const rawMods = Array.from(modBlock.matchAll(/<([^<>\s]+)>/g), (match) => match[1]!);
    return formatNormalizedWaylandCombo(rawMods, rawKey) ?? trimmed;
  }

  if (stripped.includes('+')) {
    const tokens = stripped.split('+').map((part) => part.trim());
    if (tokens.length >= 2 && tokens.every((token) => token.length > 0)) {
      const rawMods = tokens.slice(0, -1);
      const rawKey = tokens[tokens.length - 1]!;
      return formatNormalizedWaylandCombo(rawMods, rawKey) ?? trimmed;
    }
    return trimmed;
  }

  if (!/\s/.test(stripped)) {
    const standaloneKey = formatWaylandTriggerKey(stripped);
    if (standaloneKey) return standaloneKey;
  }

  return trimmed;
}
