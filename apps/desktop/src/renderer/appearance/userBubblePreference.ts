import { isSharedTaskPeer } from '@cindy/device-link';
import { useSyncExternalStore } from 'react';
import {
  parseUserBubblePreference,
  resolveUserBubbleColors,
  type UserBubblePreference,
} from '@cindy/maker-shared';

import '@/themes/colors';
import { colorRegistry } from '@/themes/color-registry';

export const USER_BUBBLE_STORAGE_KEY = 'appearance.userBubbleColor';
const listeners = new Set<() => void>();
let preference: UserBubblePreference | undefined;

function desktopBubbleSecondaryColor(mode: 'light' | 'dark'): string {
  return colorRegistry.resolveDefault('text-secondary-mid', mode)!;
}

export function resolveDesktopUserBubbleColors(
  value: UserBubblePreference,
  mode: 'light' | 'dark',
) {
  const secondary = desktopBubbleSecondaryColor(mode);
  const colors = resolveUserBubbleColors(value, mode, [secondary]);
  return colors ? { ...colors, secondary } : null;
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
    return parseUserBubblePreference(window.localStorage.getItem(USER_BUBBLE_STORAGE_KEY));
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

export function readDesktopUserBubblePreference(): UserBubblePreference {
  return getPreference();
}

export function syncDesktopUserBubblePreferenceFromStorage() {
  updatePreference(readPreference());
}

export function useDesktopUserBubblePreference(): UserBubblePreference {
  return useSyncExternalStore(subscribe, getPreference, () => 'default' as const);
}

export function setDesktopUserBubblePreference(next: UserBubblePreference) {
  next = parseUserBubblePreference(next);
  try {
    if (next === 'default') window.localStorage.removeItem(USER_BUBBLE_STORAGE_KEY);
    else window.localStorage.setItem(USER_BUBBLE_STORAGE_KEY, next);
  } catch {
    updatePreference(next);
    return;
  }
  updatePreference(next);
}

export function mountDesktopUserBubbleAppearance(options: { listenStorage?: boolean } = {}) {
  const { listenStorage = true } = options;
  const root = document.documentElement;
  preference = readPreference();
  const apply = () => {
    const current = getPreference();
    for (const mode of ['light', 'dark'] as const) {
      const colors = resolveDesktopUserBubbleColors(current, mode);
      for (const role of ['background', 'foreground', 'border', 'secondary'] as const) {
        const property = `--own-bubble-${mode}-${role}`;
        if (colors) root.style.setProperty(property, colors[role]);
        else root.style.removeProperty(property);
      }
    }
    root.toggleAttribute('data-own-bubble-color', current !== 'default');
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === USER_BUBBLE_STORAGE_KEY || event.key === null) {
      syncDesktopUserBubblePreferenceFromStorage();
    }
  };
  apply();
  const unsubscribePreference = subscribe(apply);
  if (listenStorage) window.addEventListener('storage', onStorage);
  return () => {
    unsubscribePreference();
    if (listenStorage) window.removeEventListener('storage', onStorage);
  };
}

export function __resetDesktopUserBubblePreferenceForTest() {
  preference = undefined;
}
