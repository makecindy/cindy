// WCAG relative luminance and sRGB alpha composition for rendered theme colors.
export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
export function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

export function compositeColor(front: string, back: string, opacity: number): string {
  const underneath = hexToRgb(back);
  return '#' + hexToRgb(front).map((value, i) =>
    Math.round(value * opacity + underneath[i]! * (1 - opacity)).toString(16).padStart(2, '0')).join('');
}

export function compositeFill(fill: string | undefined, background: string): string {
  if (!fill) return background;
  const alpha = fill.length === 9 ? parseInt(fill.slice(7), 16) / 255 : 1;
  return compositeColor(fill.slice(0, 7), background, alpha);
}
