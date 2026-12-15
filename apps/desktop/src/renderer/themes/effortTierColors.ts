import { EFFORT_TIER_COLORS, PRICE_TIER_COLORS } from './colors';
export { EFFORT_TIER_COLORS, PRICE_TIER_COLORS };

export const EFFORT_TIER_FALLBACK_COLOR = EFFORT_TIER_COLORS.medium;

export function effortTierColor(effort: string | null | undefined): string {
  if (!effort) return EFFORT_TIER_FALLBACK_COLOR;
  if (effort === 'persistent') return EFFORT_TIER_COLORS.ultra;
  return (
    (EFFORT_TIER_COLORS as Record<string, string>)[effort] ?? EFFORT_TIER_FALLBACK_COLOR
  );
}

function parseHex(hex: string): [number, number, number] | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

export function hexLerp(a: string, b: string, t: number): string {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return a;
  const k = Math.min(1, Math.max(0, t));
  return `#${pa
    .map((v, i) => Math.round(v + (pb[i] - v) * k).toString(16).padStart(2, '0'))
    .join('')}`.toUpperCase();
}

export function effortTierColorAt(stops: readonly string[], t: number): string {
  if (stops.length === 0) return EFFORT_TIER_FALLBACK_COLOR;
  const clamped = Math.min(stops.length - 1, Math.max(0, t));
  const i = Math.floor(clamped);
  const j = Math.min(stops.length - 1, i + 1);
  return hexLerp(effortTierColor(stops[i]), effortTierColor(stops[j]), clamped - i);
}
