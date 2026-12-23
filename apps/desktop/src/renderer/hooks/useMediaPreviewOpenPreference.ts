import { useCallback, useEffect, useState } from 'react';

export type MediaPreviewOpenPreference = 'modal' | 'sidebar';

export const MEDIA_PREVIEW_OPEN_STORAGE_KEY = 'chat.mediaPreviewOpenPreference';
export const MEDIA_PREVIEW_OPEN_DEFAULT: MediaPreviewOpenPreference = 'modal';

function parsePreference(raw: string | null): MediaPreviewOpenPreference | null {
  return raw === 'modal' || raw === 'sidebar' ? raw : null;
}

let memoryValue: MediaPreviewOpenPreference | null = null;

function clearDefaultOverride(): void {
  try {
    localStorage.removeItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY);
  } catch {
  }
}

export function getMediaPreviewOpenPreference(): MediaPreviewOpenPreference {
  if (memoryValue !== null) return memoryValue;
  try {
    const parsed = parsePreference(localStorage.getItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY));
    if (parsed === MEDIA_PREVIEW_OPEN_DEFAULT) {
      clearDefaultOverride();
      return (memoryValue = parsed);
    }
    if (parsed) return (memoryValue = parsed);
  } catch {
  }
  return MEDIA_PREVIEW_OPEN_DEFAULT;
}

const listeners = new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

export function useMediaPreviewOpenPreference(): {
  preference: MediaPreviewOpenPreference;
  isCustomized: boolean;
  setPreference: (next: MediaPreviewOpenPreference) => void;
} {
  const [preference, setState] = useState<MediaPreviewOpenPreference>(getMediaPreviewOpenPreference);

  const setPreference = useCallback((next: MediaPreviewOpenPreference) => {
    memoryValue = next;
    setState(next);
    try {
      if (next === MEDIA_PREVIEW_OPEN_DEFAULT) {
        localStorage.removeItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY);
      } else {
        localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, next);
      }
    } catch {
    }
    notifyListeners();
  }, []);

  useEffect(() => {
    const sync = () => setState(getMediaPreviewOpenPreference());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== MEDIA_PREVIEW_OPEN_STORAGE_KEY) return;
      memoryValue = null;
      sync();
    };
    listeners.add(sync);
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    preference,
    isCustomized: preference !== MEDIA_PREVIEW_OPEN_DEFAULT,
    setPreference,
  };
}

export function _resetMediaPreviewOpenPreferenceForTests(): void {
  memoryValue = null;
}
