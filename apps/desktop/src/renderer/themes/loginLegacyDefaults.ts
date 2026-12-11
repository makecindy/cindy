import legacy from './loginLegacyDefaults.json';
import type { ThemeType } from './types';

type Slots = Readonly<{ light: readonly string[]; dark: readonly string[] }>;
const LEGACY_LOGIN_DEFAULTS = legacy.defaults as Readonly<Record<string, Slots>>;

export const LEGACY_SNAPSHOT_MIN_MATCHES = 10;

function canonical(value: string): string {
  const v = value.trim().toLowerCase().replace(/\s+/g, '');
  return v.startsWith('rgb') ? v.replace(/\d*\.?\d+/g, (n) => String(Number(n))) : v;
}

export function dropLegacyLoginDefaults(
  colors: Record<string, string>,
  type: ThemeType,
): Record<string, string> {
  const stale = Object.keys(colors).filter((id) => {
    const value = canonical(colors[id] ?? '');
    return LEGACY_LOGIN_DEFAULTS[id]?.[type].some((old) => canonical(old) === value);
  });
  if (stale.length < LEGACY_SNAPSHOT_MIN_MATCHES) return colors;
  const next = { ...colors };
  for (const id of stale) delete next[id];
  return next;
}
