import type { ImageStyle, TextStyle, ViewStyle } from 'react-native';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useReadingMultiplier } from './ReadingScaleContext';
import { readingLayout, type ReadingLayout } from './readingLayout';

export { readingLayout, type ReadingLayout } from './readingLayout';

type TextMetrics = { fontSize: number; lineHeight: number };
type AnyStyle = ViewStyle | TextStyle | ImageStyle;

export function createReadingStyles<
  K extends string,
  S extends Record<K, TextMetrics> & Record<string, ViewStyle | TextStyle | ImageStyle>,
>(make: (colors: ThemeColors) => S, textKeys: readonly K[]) {
  const cache = new WeakMap<S, Map<number, S>>();
  return function useReadingStyles(): S {
    const base = useThemedStyles(make);
    const multiplier = useReadingMultiplier();
    if (multiplier === 1) return base;
    let sizes = cache.get(base);
    if (!sizes) {
      sizes = new Map();
      cache.set(base, sizes);
    }
    const cached = sizes.get(multiplier);
    if (cached) return cached;
    const scaled = { ...base };
    for (const key of textKeys) {
      const style = base[key];
      scaled[key] = { ...style, fontSize: style.fontSize * multiplier, lineHeight: style.lineHeight * multiplier };
    }
    sizes.set(multiplier, scaled);
    return scaled;
  };
}

export function scaleSheetText<T extends { [K in keyof T]: AnyStyle }>(sheet: T, reading: ReadingLayout): T {
  if (reading.multiplier === 1) return sheet;
  const scaled = { ...sheet };
  for (const key of Object.keys(sheet) as (keyof T)[]) {
    const style = sheet[key] as TextStyle;
    if (typeof style?.fontSize !== 'number') continue;
    scaled[key] = {
      ...style,
      fontSize: style.fontSize * reading.multiplier,
      ...(typeof style.lineHeight === 'number' ? { lineHeight: reading.scale(style.lineHeight) } : null),
    } as T[keyof T];
  }
  return scaled;
}

type ReadingStyleFactory<T> = (colors: ThemeColors, reading: ReadingLayout) => T;

const readingSheetCache = new WeakMap<ReadingStyleFactory<unknown>, WeakMap<ThemeColors, Map<number, unknown>>>();

export function useReadingThemedStyles<T extends { [K in keyof T]: AnyStyle }>(make: ReadingStyleFactory<T>): T {
  const { colors } = useTheme();
  const multiplier = useReadingMultiplier();
  const factory = make as ReadingStyleFactory<unknown>;
  let byPalette = readingSheetCache.get(factory);
  if (!byPalette) {
    byPalette = new WeakMap();
    readingSheetCache.set(factory, byPalette);
  }
  let bySize = byPalette.get(colors);
  if (!bySize) {
    bySize = new Map();
    byPalette.set(colors, bySize);
  }
  const cached = bySize.get(multiplier);
  if (cached) return cached as T;
  const reading = readingLayout(multiplier);
  const sheet = scaleSheetText(make(colors, reading), reading);
  bySize.set(multiplier, sheet);
  return sheet;
}
