import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Appearance, StyleSheet, useColorScheme, type ViewStyle, type TextStyle, type ImageStyle } from 'react-native';
import { palettes, resolveThemeColors, DEFAULT_READING_SCALE, type ReadingScale, type ThemeColors, type ThemeMode } from './tokens';
import { ReadingScaleContext, useReadingMultiplier } from './ReadingScaleContext';
import { scaleSheetCompact } from './scaleSheet';
import { readReadingAppearance, saveReadingScale, saveColorBlindFriendly, saveOneLineWorkerReports } from './readingAppearanceStore';
import {
  readThemePreference,
  resolveThemeMode,
  saveThemePreference,
  type ThemePreference,
} from './themePreferenceStore';

interface ThemeValue {
  mode: ThemeMode;
  colors: ThemeColors;
  preference: ThemePreference;
  preferenceReady: boolean;
  setPreference: (next: ThemePreference) => Promise<void>;
  colorBlindFriendly: boolean;
  oneLineWorkerReports: boolean;
  setOneLineWorkerReports: (next: boolean) => Promise<void>;
  setReadingScale: (next: ReadingScale) => Promise<void>;
  setColorBlindFriendly: (next: boolean) => Promise<void>;
}

const ThemeContext = createContext<ThemeValue>({
  mode: 'light',
  colors: palettes.light,
  preference: 'system',
  preferenceReady: true,
  setPreference: async () => undefined,
  colorBlindFriendly: false,
  oneLineWorkerReports: false,
  setOneLineWorkerReports: async () => undefined,
  setReadingScale: async () => undefined,
  setColorBlindFriendly: async () => undefined,
});

function applyNativeScheme(preference: ThemePreference): void {
  Appearance.setColorScheme(preference === 'system' ? 'unspecified' : preference);
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const [preferenceReady, setPreferenceReady] = useState(false);
  const [readingScale, setScale] = useState<ReadingScale>(DEFAULT_READING_SCALE);
  const [colorBlindFriendly, setFriendly] = useState(false);
  const [oneLineWorkerReports, setReports] = useState(false);
  const chosen = useRef({ mode: false, scale: false, status: false, reports: false });

  useEffect(() => {
    let cancelled = false;
    void Promise.all([readThemePreference(), readReadingAppearance()]).then(([stored, reading]) => {
      if (cancelled) return;
      if (!chosen.current.mode && stored !== 'system') {
        applyNativeScheme(stored);
        setPreferenceState(stored);
      }
      if (!chosen.current.scale) setScale(reading.scale);
      if (!chosen.current.status) setFriendly(reading.colorBlindFriendly);
      if (!chosen.current.reports) setReports(reading.oneLineWorkerReports);
      setPreferenceReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    chosen.current.mode = true;
    applyNativeScheme(next);
    setPreferenceState(next);
    return saveThemePreference(next);
  }, []);

  const setReadingScale = useCallback((next: ReadingScale) => {
    chosen.current.scale = true;
    setScale(next);
    return saveReadingScale(next);
  }, []);
  const setColorBlindFriendly = useCallback((next: boolean) => {
    chosen.current.status = true;
    setFriendly(next);
    return saveColorBlindFriendly(next);
  }, []);
  const setOneLineWorkerReports = useCallback((next: boolean) => {
    chosen.current.reports = true;
    setReports(next);
    return saveOneLineWorkerReports(next);
  }, []);
  const mode = resolveThemeMode(preference, systemScheme);
  const value = useMemo<ThemeValue>(
    () => ({ mode, colors: resolveThemeColors(mode, colorBlindFriendly), preference, preferenceReady,
      setPreference, colorBlindFriendly, setReadingScale, setColorBlindFriendly, oneLineWorkerReports, setOneLineWorkerReports }),
    [mode, preference, preferenceReady, setPreference, colorBlindFriendly, setReadingScale, setColorBlindFriendly,
      oneLineWorkerReports, setOneLineWorkerReports],
  );
  return <ThemeContext.Provider value={value}>
    <ReadingScaleContext.Provider value={readingScale}>{children}</ReadingScaleContext.Provider>
  </ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}

export function ThemeOverrideProvider({
  mode,
  children,
}: {
  mode: ThemeMode | null;
  children: ReactNode;
}) {
  const parent = useContext(ThemeContext);
  const value = useMemo<ThemeValue>(
    () => (mode == null ? parent : { ...parent, mode, colors: resolveThemeColors(mode, parent.colorBlindFriendly) }),
    [mode, parent],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

type StyleFactory<T> = (colors: ThemeColors) => T;

const sheetCache = new WeakMap<StyleFactory<unknown>, WeakMap<ThemeColors, unknown>>();
const compactSheetCache = new WeakMap<StyleFactory<unknown>, WeakMap<ThemeColors, Map<number, unknown>>>();

export function useUnscaledThemedStyles<T extends { [K in keyof T]: ViewStyle | TextStyle | ImageStyle }>(make: StyleFactory<T>): T {
  const { colors } = useTheme();
  return useMemo(() => {
    const factory = make as StyleFactory<unknown>;
    let byPalette = sheetCache.get(factory);
    if (!byPalette) {
      byPalette = new WeakMap();
      sheetCache.set(factory, byPalette);
    }
    const cached = byPalette.get(colors);
    if (cached) return cached as T;
    const sheet = StyleSheet.create(make(colors));
    byPalette.set(colors, sheet);
    return sheet;
  }, [make, colors]);
}

export function useThemedStyles<T extends { [K in keyof T]: ViewStyle | TextStyle | ImageStyle }>(make: StyleFactory<T>): T {
  const { colors } = useTheme();
  const base = useUnscaledThemedStyles(make);
  const multiplier = useReadingMultiplier();
  return useMemo(() => {
    if (multiplier >= 1) return base;
    const factory = make as StyleFactory<unknown>;
    let byPalette = compactSheetCache.get(factory);
    if (!byPalette) {
      byPalette = new WeakMap();
      compactSheetCache.set(factory, byPalette);
    }
    let bySize = byPalette.get(colors);
    if (!bySize) {
      bySize = new Map();
      byPalette.set(colors, bySize);
    }
    const cached = bySize.get(multiplier);
    if (cached) return cached as T;
    const scaled = StyleSheet.create(scaleSheetCompact(base, multiplier));
    bySize.set(multiplier, scaled);
    return scaled;
  }, [make, colors, base, multiplier]);
}
