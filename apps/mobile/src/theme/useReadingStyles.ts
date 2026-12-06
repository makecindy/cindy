import type { ImageStyle, TextStyle, ViewStyle } from 'react-native';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { useReadingMultiplier } from './ReadingScaleContext';

type TextMetrics = { fontSize: number; lineHeight: number };

/** Keep each palette/size sheet shared across message rows. Only the named
 * reading styles receive new metrics; action and navigation styles keep their identity. */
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
