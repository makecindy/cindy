export interface SelectableTextTypography {
  fontSize?: number;
  lineHeight?: number;
}

export function selectableTextVerticalOffset(
  typography: readonly SelectableTextTypography[],
  fontScale: number,
): number {
  let maximumFontSize = 0;
  let maximumLineHeight = 0;
  for (const style of typography) {
    if (Number.isFinite(style.fontSize) && (style.fontSize ?? 0) > 0) {
      maximumFontSize = Math.max(maximumFontSize, style.fontSize!);
    }
    if (Number.isFinite(style.lineHeight) && (style.lineHeight ?? 0) > 0) {
      maximumLineHeight = Math.max(maximumLineHeight, style.lineHeight!);
    }
  }
  if (!maximumFontSize || !maximumLineHeight) return 0;
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return -Math.max(0, maximumLineHeight - maximumFontSize * 1.2) * scale / 2;
}
