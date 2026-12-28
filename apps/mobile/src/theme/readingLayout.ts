import { MAX_SYSTEM_FONT_SCALE } from './tokens';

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
    fitRow: (height, textHeight, minChrome) => Math.max(
      height + scale(textHeight) - textHeight,
      Math.ceil(minChrome + textHeight * multiplier * MAX_SYSTEM_FONT_SCALE),
    ),
  };
}
