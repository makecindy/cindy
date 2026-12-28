import { useCallback, useEffect, useState } from 'react';

import { getVoiceInputSettings } from './useVoiceInputSettings';
import type { ComposerFollowUpBehavior } from './useComposerFollowUpPreference';
import { findComposerVoiceInputConflict } from '@/voice-input/composerVoiceInputConflict';
import { getComposerModifierShortcutLabel, hasComposerModifier } from '@/voice-input/composerShortcut';

export { getComposerModifierShortcutLabel, hasComposerModifier } from '@/voice-input/composerShortcut';

export type ComposerSendShortcutPreference = 'enter' | 'smart' | 'modifier-enter';

export type ComposerEnterIntent = 'auto' | 'queue' | 'steer' | 'native' | 'ignore' | null;

export function isDeliverableEnterIntent(
  intent: ComposerEnterIntent,
): intent is 'auto' | 'queue' | 'steer' {
  return intent === 'auto' || intent === 'queue' || intent === 'steer';
}

export type ComposerEnterEvent = Pick<
  KeyboardEvent,
  'key' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey' | 'repeat' | 'isComposing'
>;

export type ComposerSendShortcutUpdateResult =
  | { ok: true }
  | { ok: false; conflict: 'composer-voice-input' };

export const COMPOSER_SEND_SHORTCUT_STORAGE_KEY = 'chat.sendShortcutPreference';
export const DEFAULT_COMPOSER_SEND_SHORTCUT: ComposerSendShortcutPreference = 'enter';

export function getComposerSendShortcutLabel(
  preference: ComposerSendShortcutPreference,
  platform: string | undefined,
  options?: { multiline?: boolean },
): string {
  if (preference === 'modifier-enter') return getComposerModifierShortcutLabel(platform);
  if (preference === 'smart') {
    if (options?.multiline === true) return getComposerModifierShortcutLabel(platform);
    if (options?.multiline === false) return 'Enter';
    return `Enter / ${getComposerModifierShortcutLabel(platform)}`;
  }
  return 'Enter';
}

function parsePreference(raw: string | null): ComposerSendShortcutPreference | null {
  return raw === 'modifier-enter' || raw === 'smart' ? raw : null;
}

export function resolveComposerEnterIntent(
  event: ComposerEnterEvent,
  preference: ComposerSendShortcutPreference,
  options: {
    turnRunning: boolean;
    queuePaused?: boolean;
    platform: string | undefined;
    followUpBehavior?: ComposerFollowUpBehavior;
    alternateOnModifier?: boolean;
    multiline?: boolean;
  },
): ComposerEnterIntent {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey) return null;
  if (event.isComposing) return 'native';

  const hasModifier = hasComposerModifier(event, options.platform);
  if (event.repeat) {
    const isSendShortcut =
      preference === 'enter' || hasModifier || (preference === 'smart' && !options.multiline);
    return isSendShortcut ? 'ignore' : 'native';
  }

  const { followUpBehavior } = options;
  const deliver = (mode: ComposerFollowUpBehavior): ComposerEnterIntent =>
    options.turnRunning || options.queuePaused ? mode : 'queue';

  if (preference === 'modifier-enter') {
    return hasModifier ? deliver(followUpBehavior ?? 'queue') : 'native';
  }

  if (preference === 'smart') {
    if (options.multiline) {
      return hasModifier ? deliver(followUpBehavior ?? 'queue') : 'native';
    }
    return deliver(followUpBehavior ?? 'queue');
  }

  if (followUpBehavior === undefined) return deliver(hasModifier ? 'steer' : 'queue');
  if (hasModifier && options.alternateOnModifier) {
    return deliver(followUpBehavior === 'queue' ? 'steer' : 'queue');
  }
  return deliver(followUpBehavior);
}

let memoryValue: ComposerSendShortcutPreference | null = null;

const listeners = new Set<() => void>();

export function getComposerSendShortcutPreference(): ComposerSendShortcutPreference {
  if (memoryValue !== null) return memoryValue;
  try {
    const parsed = parsePreference(localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY));
    if (parsed) return (memoryValue = parsed);
  } catch {
  }
  return DEFAULT_COMPOSER_SEND_SHORTCUT;
}

export function useComposerSendShortcutPreference(): {
  preference: ComposerSendShortcutPreference;
  isCustomized: boolean;
  setPreference: (next: ComposerSendShortcutPreference) => ComposerSendShortcutUpdateResult;
} {
  const [preference, setState] = useState<ComposerSendShortcutPreference>(
    getComposerSendShortcutPreference,
  );

  const setPreference = useCallback((next: ComposerSendShortcutPreference): ComposerSendShortcutUpdateResult => {
    if (
      findComposerVoiceInputConflict(
        next,
        getVoiceInputSettings().shortcut,
        window.electronAPI?.platform,
      )
    ) {
      return { ok: false, conflict: 'composer-voice-input' };
    }

    memoryValue = next;
    setState(next);
    try {
      if (next === DEFAULT_COMPOSER_SEND_SHORTCUT) {
        localStorage.removeItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY);
      } else {
        localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, next);
      }
    } catch {
    }
    listeners.forEach((fn) => fn());
    return { ok: true };
  }, []);

  useEffect(() => {
    const sync = () => setState(getComposerSendShortcutPreference());
    listeners.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== COMPOSER_SEND_SHORTCUT_STORAGE_KEY) return;
      memoryValue = parsePreference(event.newValue) ?? DEFAULT_COMPOSER_SEND_SHORTCUT;
      sync();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    preference,
    isCustomized: preference !== DEFAULT_COMPOSER_SEND_SHORTCUT,
    setPreference,
  };
}

export function _resetComposerSendShortcutPreferenceForTests(): void {
  memoryValue = null;
  listeners.clear();
}
