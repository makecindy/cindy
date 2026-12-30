import { MAX_SYSTEM_FONT_SCALE } from './tokens';

export const MIN_COMPACT_FONT_SIZE = 8.5;
const READABLE_FONT_FLOOR_THRESHOLD = 9.5;

export function scaleReadableFontSize(size: number, multiplier: number): number {
  const scaled = size * multiplier;
  if (multiplier >= 1 || size < READABLE_FONT_FLOOR_THRESHOLD) return scaled;
  return Math.max(MIN_COMPACT_FONT_SIZE, Math.round(scaled * 100) / 100);
}

export type ReadingLayout = {
  multiplier: number;
  scale(length: number): number;
  fitRow(height: number, textHeight: number, minChrome: number): number;
};

export function readingLayout(multiplier: number): ReadingLayout {
  const scale = (length: number) => Math.round(length * multiplier);
  return {
    multiplier,
    scale,
    fitRow: (height, textHeight, minChrome) => {
      if (multiplier < 1) {
        return Math.max(
          Math.round(height * multiplier),
          Math.ceil(minChrome + textHeight * multiplier * MAX_SYSTEM_FONT_SCALE),
        );
      }
      return Math.max(
        height + scale(textHeight) - textHeight,
        Math.ceil(minChrome + textHeight * multiplier * MAX_SYSTEM_FONT_SCALE),
      );
    },
  };
}
