import { isSharedTaskPeer } from '@cindy/device-link';
import { useSyncExternalStore } from 'react';
import {
  contrastRatio,
  parseUserBubblePreference,
  resolveUserBubbleColors,
  type UserBubblePreference,
} from '@cindy/maker-shared';

import '@/themes/colors';
import { colorRegistry } from '@/themes/color-registry';
import { resolveThemeValue, themeService } from '@/themes/theme-service';
import type { Theme } from '@/themes/types';

const storageKey = 'appearance.userBubbleColor';
const listeners = new Set<() => void>();
let preference: UserBubblePreference | undefined;

const BUBBLE_TEXT_ROLE_IDS = ['text-primary', 'text-secondary', 'text-secondary-mid'] as const;
const MIN_ROLE_CONTRAST = 4.5;

function rgbToHex(channels: readonly number[]): string {
  return `#${channels.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

function parseColorForMode(raw: string | null, mode: 'light' | 'dark'): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^#[\da-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(trimmed);
  if (!match) return null;
  const base = mode === 'dark' ? 27 : 255;
  const alpha = match[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(match[4])));
  return rgbToHex([Number(match[1]), Number(match[2]), Number(match[3])].map(v => v * alpha + base * (1 - alpha)));
}

function resolveColorExpression(
  raw: string | null,
  mode: 'light' | 'dark',
  theme: Theme | null,
  visited = new Set<string>(),
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const varMatch = /^var\(\s*--([a-z0-9-]+)(?:\s*,\s*(.+))?\s*\)$/i.exec(trimmed);
  if (!varMatch) return trimmed;
  const [, name, fallback] = varMatch;
  if (visited.has(name)) {
    return fallback ? resolveColorExpression(fallback, mode, theme, visited) : null;
  }
  visited.add(name);
  const nextRaw = theme && theme.type === mode
    ? resolveThemeValue(theme, name)
    : colorRegistry.resolveDefault(name, mode);
  const resolved = resolveColorExpression(nextRaw, mode, theme, visited);
  if (resolved) return resolved;
  return fallback ? resolveColorExpression(fallback, mode, theme, visited) : null;
}

function desktopBubbleTextRoles(mode: 'light' | 'dark', theme: Theme | null = themeService.getCurrentTheme()): string[] {
  const baseChannel = mode === 'dark' ? 27 : 255;
  const baseHex = rgbToHex([baseChannel, baseChannel, baseChannel]);
  const roles = new Set<string>();
  for (const id of BUBBLE_TEXT_ROLE_IDS) {
    const initial = theme && theme.type === mode
      ? resolveThemeValue(theme, id)
      : colorRegistry.resolveDefault(id, mode);
    const raw = resolveColorExpression(initial, mode, theme, new Set([id]));
    const hex = parseColorForMode(raw, mode);
    if (hex && contrastRatio(baseHex, hex) >= MIN_ROLE_CONTRAST) roles.add(hex);
  }
  return [...roles];
}

export function resolveDesktopUserBubbleColors(
  value: UserBubblePreference,
  mode: 'light' | 'dark',
  theme: Theme | null = themeService.getCurrentTheme(),
) {
  return resolveUserBubbleColors(value, mode, desktopBubbleTextRoles(mode, theme));
}

export function isDesktopOwnUserBubble(
  message: {
    sharedAuthorName?: string;
    sharedAuthorAccountId?: string;
    sourcePlugin?: unknown;
    automationOrigin?: unknown;
    hookSource?: unknown;
    isSyntheticTrigger?: boolean;
    isLocalPending?: boolean;
  },
  viewer: { accountId?: string | null; remoteDeviceId?: string },
): boolean {
  if (
    message.sourcePlugin ||
    message.automationOrigin ||
    message.hookSource ||
    message.isSyntheticTrigger
  ) {
    return false;
  }
  if (message.sharedAuthorName || message.sharedAuthorAccountId) {
    return Boolean(viewer.accountId && message.sharedAuthorAccountId === viewer.accountId);
  }
  if (message.isLocalPending) return true;
  return !isSharedTaskPeer(viewer.remoteDeviceId ?? '');
}

function readPreference(): UserBubblePreference {
  try {
    return parseUserBubblePreference(window.localStorage.getItem(storageKey));
  } catch {
    return 'default';
  }
}

function getPreference(): UserBubblePreference {
  if (preference === undefined) preference = readPreference();
  return preference;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function updatePreference(next: UserBubblePreference) {
  preference = next;
  for (const listener of listeners) listener();
}

export function useDesktopUserBubblePreference(): UserBubblePreference {
  return useSyncExternalStore(subscribe, getPreference, () => 'default' as const);
}

export function setDesktopUserBubblePreference(next: UserBubblePreference) {
  next = parseUserBubblePreference(next);
  try {
    if (next === 'default') window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, next);
  } catch {
    updatePreference(next);
    return;
  }
  updatePreference(next);
}

export function mountDesktopUserBubbleAppearance() {
  const root = document.documentElement;
  preference = readPreference();
  const apply = () => {
    const current = getPreference();
    const activeTheme = themeService.getCurrentTheme();
    for (const mode of ['light', 'dark'] as const) {
      const colors = resolveDesktopUserBubbleColors(current, mode, activeTheme);
      for (const role of ['background', 'foreground', 'border'] as const) {
        const property = `--own-bubble-${mode}-${role}`;
        if (colors) root.style.setProperty(property, colors[role]);
        else root.style.removeProperty(property);
      }
    }
    root.toggleAttribute('data-own-bubble-color', current !== 'default');
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) updatePreference(readPreference());
  };
  apply();
  const unsubscribePreference = subscribe(apply);
  const unsubscribeTheme = themeService.onDidChangeTheme(apply);
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribePreference();
    unsubscribeTheme();
    window.removeEventListener('storage', onStorage);
  };
}

export function __resetDesktopUserBubblePreferenceForTest() {
  preference = undefined;
}
