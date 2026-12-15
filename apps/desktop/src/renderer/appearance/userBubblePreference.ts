import { isSharedTaskPeer } from '@cindy/device-link';
import { useSyncExternalStore } from 'react';
import { parseUserBubblePreference, resolveUserBubbleColors, type UserBubblePreference } from '@cindy/maker-shared';

import '@/themes/colors';
import { colorRegistry } from '@/themes/color-registry';

const storageKey = 'appearance.userBubbleColor';
const listeners = new Set<() => void>();
let preference: UserBubblePreference | undefined;

const BUBBLE_TEXT_ROLE_IDS = ['text-primary', 'text-secondary-mid'] as const;

function desktopBubbleTextRoles(mode: 'light' | 'dark'): string[] {
  const roles: string[] = [];
  for (const id of BUBBLE_TEXT_ROLE_IDS) {
    const value = colorRegistry.resolveDefault(id, mode);
    if (value && /^#[\da-f]{6}$/i.test(value)) roles.push(value);
  }
  return roles;
}

export function resolveDesktopUserBubbleColors(
  value: UserBubblePreference,
  mode: 'light' | 'dark',
) {
  return resolveUserBubbleColors(value, mode, desktopBubbleTextRoles(mode));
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
    for (const mode of ['light', 'dark'] as const) {
      const colors = resolveDesktopUserBubbleColors(current, mode);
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
  const unsubscribe = subscribe(apply);
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

export function __resetDesktopUserBubblePreferenceForTest() {
  preference = undefined;
}
