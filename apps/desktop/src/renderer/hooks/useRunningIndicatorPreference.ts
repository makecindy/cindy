import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import {
  MATRIX_PRESET_IDS,
  ORB_PRESET_IDS,
  SPARKLE_PRESET_IDS,
  parseColorChoice,
  type MatrixColorChoice,
  type OrbColorChoice,
  type SparkleColorChoice,
} from '@/features/cc-agent/lib/runningIndicatorPalette';

import { isRunningIndicatorStyle, type RunningIndicatorStyle } from '../../shared/appearanceDefinition';
import { themeService } from '@/themes/theme-service';

export type { RunningIndicatorStyle };
export type RunningIndicatorChoice = RunningIndicatorStyle | 'theme';
const subscribeTheme = (notify: () => void) => themeService.onDidChangeTheme(notify);
const recommendedStyle = () => themeService.getCurrentTheme()?.appearance?.runningIndicatorStyle ?? 'sparkle';

interface PreferenceStore<T> {
  read: () => T;
  write: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
}

function createPreferenceStore<T extends string>(
  key: string,
  defaultValue: T,
  parse: (raw: string | null) => T | null,
  persistDelayMs = 0,
): PreferenceStore<T> {
  let memoryValue: T | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  let storageSubscribed = false;

  const read = (): T => {
    if (memoryValue !== null) return memoryValue;
    try {
      const parsed = parse(localStorage.getItem(key));
      if (parsed !== null) return (memoryValue = parsed);
    } catch {
    }
    return defaultValue;
  };

  const persist = (next: T) => {
    try {
      if (next === defaultValue) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, next);
      }
    } catch {
    }
  };

  const write = (next: T) => {
    memoryValue = next;
    listeners.forEach((fn) => fn());
    if (persistDelayMs <= 0) {
      persist(next);
      return;
    }
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persist(next);
    }, persistDelayMs);
  };

  const onStorage = (e: StorageEvent) => {
    if (e.key !== key) return;
    memoryValue = parse(e.newValue) ?? defaultValue;
    listeners.forEach((fn) => fn());
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (!storageSubscribed) {
      if (persistTimer === null) {
        try {
          memoryValue = parse(localStorage.getItem(key));
        } catch {
        }
      }
      window.addEventListener('storage', onStorage);
      storageSubscribed = true;
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && storageSubscribed) {
        window.removeEventListener('storage', onStorage);
        storageSubscribed = false;
      }
    };
  };

  return { read, write, subscribe };
}

function usePreference<T extends string>(store: PreferenceStore<T>): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(store.read);
  const set = useCallback((next: T) => store.write(next), [store]);
  useEffect(() => {
    const sync = () => setValue(store.read());
    const unsubscribe = store.subscribe(sync);
    sync();
    return unsubscribe;
  }, [store]);
  return [value, set];
}

const styleStore = createPreferenceStore<RunningIndicatorChoice>('chat.runningIndicatorStyle', 'theme', (raw) =>
  isRunningIndicatorStyle(raw) ? raw : null,
);

const orbColorStore = createPreferenceStore<OrbColorChoice>('chat.runningIndicatorOrbColor', 'crimson', (raw) =>
  parseColorChoice(ORB_PRESET_IDS, raw), 300);
const sparkleColorStore = createPreferenceStore<SparkleColorChoice>('chat.runningIndicatorSparkleColor', 'orange', (raw) =>
  parseColorChoice(SPARKLE_PRESET_IDS, raw), 300);
const matrixColorStore = createPreferenceStore<MatrixColorChoice>('chat.runningIndicatorMatrixColor', 'orange', (raw) =>
  parseColorChoice(MATRIX_PRESET_IDS, raw), 300);

export function useRunningIndicatorPreference(): {
  style: RunningIndicatorStyle;
  choice: RunningIndicatorChoice;
  setStyle: (next: RunningIndicatorChoice) => void;
} {
  const [choice, setStyle] = usePreference(styleStore);
  const recommended = useSyncExternalStore(subscribeTheme, recommendedStyle);
  return { style: choice === 'theme' ? recommended : choice, choice, setStyle };
}

export function useOrbColorPreference(): {
  color: OrbColorChoice;
  setColor: (next: OrbColorChoice) => void;
} {
  const [color, setColor] = usePreference(orbColorStore);
  return { color, setColor };
}

export function useSparkleColorPreference(): {
  color: SparkleColorChoice;
  setColor: (next: SparkleColorChoice) => void;
} {
  const [color, setColor] = usePreference(sparkleColorStore);
  return { color, setColor };
}

export function useMatrixColorPreference(): {
  color: MatrixColorChoice;
  setColor: (next: MatrixColorChoice) => void;
} {
  const [color, setColor] = usePreference(matrixColorStore);
  return { color, setColor };
}
