import { useCallback, useSyncExternalStore } from 'react';
import {
  READER_PALETTE_MODES,
  isDefaultReaderDisplay,
  normalizeReaderDisplay,
  parseReaderDisplay,
  type ReaderDisplay,
} from '@cindy/maker-shared/reader-display';

export const READER_DISPLAY_STORAGE_KEY = 'reader.display.v1';

let current: ReaderDisplay | null = null;
const listeners = new Set<() => void>();

function readStored(): ReaderDisplay {
  try {
    return parseReaderDisplay(localStorage.getItem(READER_DISPLAY_STORAGE_KEY));
  } catch {
    return parseReaderDisplay(null);
  }
}

function getSnapshot(): ReaderDisplay {
  return (current ??= readStored());
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== READER_DISPLAY_STORAGE_KEY) return;
  current = readStored();
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener('storage', onStorage);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener('storage', onStorage);
      current = null;
    }
  };
}

function writeReaderDisplay(next: ReaderDisplay): void {
  current = next;
  try {
    if (isDefaultReaderDisplay(next)) localStorage.removeItem(READER_DISPLAY_STORAGE_KEY);
    else localStorage.setItem(READER_DISPLAY_STORAGE_KEY, JSON.stringify(next));
  } catch {
  }
  listeners.forEach((listener) => listener());
}

export function useReaderDisplay() {
  const display = useSyncExternalStore(subscribe, getSnapshot);
  const update = useCallback((patch: Partial<ReaderDisplay>) => {
    writeReaderDisplay(normalizeReaderDisplay({ ...getSnapshot(), ...patch }));
  }, []);
  return { display, update };
}

export function useReaderEditorProps(): { colorMode?: 'light' | 'dark'; layoutKey: string } {
  const { display } = useReaderDisplay();
  return {
    colorMode: display.palette === 'theme' ? undefined : READER_PALETTE_MODES[display.palette],
    layoutKey: `${display.fontScale}|${display.lineSpacing}`,
  };
}
