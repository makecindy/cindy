import { isSharedTaskPeer } from '@cindy/device-link';
import { useSyncExternalStore } from 'react';
import {
  contrastRatio,
  parseUserBubblePreference,
  resolveUserBubbleColors,
  type UserBubblePreference,
} from '@cindy/maker-shared';

import '@/themes/colors';
import {
  exportThemeCssVariables,
  resolveThemeCssVariable,
  themeService,
} from '@/themes/theme-service';
import type { Theme } from '@/themes/types';
import {
  parseCssColorComposited,
  toHex,
  type Rgb,
} from '../../shared/theme-import/color';

const storageKey = 'appearance.userBubbleColor';
const listeners = new Set<() => void>();
let preference: UserBubblePreference | undefined;

const BUBBLE_TEXT_ROLE_IDS = ['text-primary', 'text-secondary', 'text-secondary-mid'] as const;
const MIN_ROLE_CONTRAST = 4.5;
const CSS_COLOR_LITERAL_RE = /^(?:#|(?:rgba?|hsla?)\()/i;

function resolveCssVars(
  raw: string,
  lookup: (name: string) => string | null,
  visited = new Set<string>(),
): string | null {
  let result = '';
  let index = 0;
  while (index < raw.length) {
    const start = raw.indexOf('var(', index);
    if (start === -1) {
      result += raw.slice(index);
      break;
    }
    result += raw.slice(index, start);
    let depth = 1;
    let cursor = start + 4;
    while (cursor < raw.length && depth > 0) {
      if (raw[cursor] === '(') depth += 1;
      else if (raw[cursor] === ')') depth -= 1;
      cursor += 1;
    }
    if (depth !== 0) return null;
    const inner = raw.slice(start + 4, cursor - 1);
    let comma = -1;
    let innerDepth = 0;
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '(') innerDepth += 1;
      else if (inner[i] === ')') innerDepth -= 1;
      else if (inner[i] === ',' && innerDepth === 0) {
        comma = i;
        break;
      }
    }
    const varNameRaw = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallbackRaw = comma === -1 ? null : inner.slice(comma + 1).trim();
    if (!/^--[a-z0-9-]+$/i.test(varNameRaw)) return null;
    const name = varNameRaw.slice(2);
    let replacement: string | null = null;
    if (!visited.has(name)) {
      const nextRaw = lookup(name);
      if (nextRaw !== null) {
        const nextVisited = new Set(visited);
        nextVisited.add(name);
        replacement = resolveCssVars(nextRaw.trim(), lookup, nextVisited);
      }
    }
    if (replacement === null && fallbackRaw) {
      replacement = resolveCssVars(fallbackRaw, lookup, visited);
    }
    if (replacement === null) return null;
    result += replacement;
    index = cursor;
  }
  return result.trim();
}

function resolveBrowserColor(cssValue: string, baseRgb: Rgb): Rgb | null {
  if (typeof document === 'undefined' || !document.documentElement || typeof getComputedStyle !== 'function') {
    return null;
  }
  const probe = document.createElement('span');
  probe.style.display = 'none';
  probe.style.color = cssValue;
  if (!probe.style.color) return null;
  document.documentElement.appendChild(probe);
  try {
    const computed = getComputedStyle(probe).color.trim();
    return CSS_COLOR_LITERAL_RE.test(computed) ? parseCssColorComposited(computed, baseRgb) : null;
  } finally {
    probe.remove();
  }
}

function parseColorForMode(raw: string | null, baseRgb: Rgb, allowBrowserProbe: boolean): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = CSS_COLOR_LITERAL_RE.test(trimmed)
    ? parseCssColorComposited(trimmed, baseRgb)
    : null;
  const rgb = parsed ?? (allowBrowserProbe ? resolveBrowserColor(trimmed, baseRgb) : null);
  return rgb ? toHex(rgb) : null;
}

function desktopBubbleTextRoles(mode: 'light' | 'dark', theme: Theme | null = themeService.getCurrentTheme()): string[] {
  const baseChannel = mode === 'dark' ? 27 : 255;
  const baseRgb: Rgb = { r: baseChannel, g: baseChannel, b: baseChannel };
  const baseHex = toHex(baseRgb);
  const activeThemeVars = theme && theme.type === mode ? exportThemeCssVariables(theme) : null;
  const canUseDocumentStyle =
    theme !== null
    && theme === themeService.getCurrentTheme()
    && theme.type === mode
    && typeof document !== 'undefined'
    && document.documentElement !== null
    && typeof getComputedStyle === 'function';
  const rootComputedStyle = canUseDocumentStyle ? getComputedStyle(document.documentElement) : null;
  const lookup = (name: string): string | null => {
    if (activeThemeVars) {
      if (Object.prototype.hasOwnProperty.call(activeThemeVars, name)) {
        return activeThemeVars[name];
      }
    } else {
      const resolved = resolveThemeCssVariable(name, mode, null);
      if (resolved !== null) return resolved;
    }
    if (rootComputedStyle) {
      const fromDom = rootComputedStyle.getPropertyValue(`--${name}`).trim();
      if (fromDom) return fromDom;
    }
    return null;
  };
  const roles = new Set<string>();
  for (const id of BUBBLE_TEXT_ROLE_IDS) {
    const initial = lookup(id);
    const raw = initial ? resolveCssVars(initial.trim(), lookup, new Set([id])) : null;
    const hex = parseColorForMode(raw, baseRgb, canUseDocumentStyle);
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
