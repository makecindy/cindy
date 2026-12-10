import {
  contrastRatio,
  hslToRgb,
  mix,
  parseCssColor,
  toHex,
  toRgbaString,
  type Rgb,
} from '../../../../shared/theme-import/color';

type Hex = `#${string}`;
type Mode = 'light' | 'dark';

export type OrbStops = readonly [Hex, Hex, Hex, Hex];

export const ORB_PRESET_IDS = ['crimson', 'aurora', 'ocean', 'sunset', 'mint', 'silver'] as const;
export const SPARKLE_PRESET_IDS = ['orange', 'crimson', 'ocean', 'aurora', 'violet', 'silver'] as const;
export const MATRIX_PRESET_IDS = ['orange', 'green', 'crimson', 'ocean', 'violet', 'silver'] as const;
export type OrbColorChoice = (typeof ORB_PRESET_IDS)[number] | Hex;
export type SparkleColorChoice = (typeof SPARKLE_PRESET_IDS)[number] | Hex;
export type MatrixColorChoice = (typeof MATRIX_PRESET_IDS)[number] | Hex;
export type AccentColorChoice = SparkleColorChoice | MatrixColorChoice;

const ORB_PRESETS: Record<(typeof ORB_PRESET_IDS)[number], Record<Mode, OrbStops>> = {
  crimson: {
    light: ['#DF0C27', '#E2264F', '#E5397A', '#D2449E'],
    dark: ['#FF5A6E', '#FF6487', '#FF6FA3', '#F57BC8'],
  },
  aurora: {
    light: ['#0D9488', '#16A34A', '#0284C7', '#4F46E5'],
    dark: ['#5EEAD4', '#4ADE80', '#38BDF8', '#818CF8'],
  },
  ocean: {
    light: ['#0284C7', '#2563EB', '#4F46E5', '#7C3AED'],
    dark: ['#7DD3FC', '#60A5FA', '#818CF8', '#A78BFA'],
  },
  sunset: {
    light: ['#EA580C', '#F97316', '#DB2777', '#C026D3'],
    dark: ['#FDBA74', '#FB923C', '#F472B6', '#E879F9'],
  },
  mint: {
    light: ['#059669', '#10B981', '#14B8A6', '#0891B2'],
    dark: ['#A7F3D0', '#6EE7B7', '#5EEAD4', '#67E8F9'],
  },
  silver: {
    light: ['#334155', '#475569', '#64748B', '#94A3B8'],
    dark: ['#FFFFFF', '#E5E7EB', '#CBD5E1', '#94A3B8'],
  },
};

const ACCENT_PRESETS: Record<Exclude<AccentColorChoice, 'orange' | Hex>, Record<Mode, Hex>> = {
  crimson: { light: '#C8102E', dark: '#FF6B7D' },
  green: { light: '#167A3B', dark: '#4ADE80' },
  ocean: { light: '#1D4ED8', dark: '#7DB3FF' },
  aurora: { light: '#0F766E', dark: '#5EEAD4' },
  violet: { light: '#6D28D9', dark: '#B79CFF' },
  silver: { light: '#475569', dark: '#CBD5E1' },
};

const modeOf = (isDark: boolean): Mode => (isDark ? 'dark' : 'light');

export function isPreset<Id extends string>(ids: readonly Id[], choice: string): choice is Id {
  return (ids as readonly string[]).includes(choice);
}

export function normalizeHex(input: string): Hex | null {
  const value = input.trim().replace(/^#/, '').toLowerCase();
  return /^[0-9a-f]{6}$/.test(value) ? `#${value}` : null;
}

export function parseColorChoice<Id extends string>(ids: readonly Id[], raw: string | null): Id | Hex | null {
  if (raw === null) return null;
  return isPreset(ids, raw) ? raw : normalizeHex(raw);
}

function rgbOf(hex: string): Rgb {
  return parseCssColor(hex) ?? { r: 0, g: 0, b: 0 };
}

function hslOf({ r, g, b }: Rgb): [number, number, number] {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === rn ? (gn - bn) / d + (gn < bn ? 6 : 0) : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
  return [h * 60, s, l];
}

const hslHex = (h: number, s: number, l: number) => toHex(hslToRgb(h, s, l)) as Hex;

export function hueToHex(hue: number): Hex {
  return hslHex(hue, 0.8, 0.55);
}

export function hexHue(hex: string): number {
  return Math.round(hslOf(rgbOf(hex))[0]);
}

function deriveOrbStops(hex: Hex, mode: Mode): OrbStops {
  const [h, s] = hslOf(rgbOf(hex));
  const neutral = s < 0.12;
  const shifts = neutral ? [0, 0, 0, 0] : [0, -12, -28, -45];
  const [sat, lightness] =
    mode === 'dark'
      ? [neutral ? s : Math.min(1, Math.max(0.85, s)), neutral ? [0.96, 0.88, 0.8, 0.66] : [0.7, 0.72, 0.74, 0.76]]
      : [neutral ? s : Math.min(0.95, Math.max(0.75, s)), neutral ? [0.28, 0.36, 0.46, 0.62] : [0.44, 0.48, 0.5, 0.54]];
  return shifts.map((shift, i) => hslHex(h + shift, sat, lightness[i])) as unknown as OrbStops;
}

export function resolveOrbStops(choice: OrbColorChoice, isDark: boolean): OrbStops {
  return isPreset(ORB_PRESET_IDS, choice) ? ORB_PRESETS[choice][modeOf(isDark)] : deriveOrbStops(choice, modeOf(isDark));
}

export function orbGlow(stops: OrbStops, isDark: boolean): string {
  return isDark
    ? `drop-shadow(0 0 2px ${toRgbaString(rgbOf(stops[0]), 0.5)}) drop-shadow(0 0 5px ${toRgbaString(rgbOf(stops[2]), 0.35)})`
    : `drop-shadow(0 0 1.5px ${toRgbaString(rgbOf(stops[0]), 0.25)})`;
}

export function orbColorRamp(stops: OrbStops, count: number): string[] {
  const rgb = stops.map(rgbOf);
  return Array.from({ length: count }, (_, i) => {
    const x = (i / (count - 1)) * (rgb.length - 1);
    const seg = Math.min(rgb.length - 2, Math.floor(x));
    const { r, g, b } = mix(rgb[seg], rgb[seg + 1], x - seg);
    return `rgb(${r}, ${g}, ${b})`;
  });
}

export function orbSwatchFill(stops: OrbStops): string {
  return `linear-gradient(225deg, ${stops.join(', ')})`;
}

const ACCENT_REFERENCE_BG: Record<Mode, Rgb> = { light: { r: 242, g: 242, b: 237 }, dark: { r: 31, g: 31, b: 31 } };

export function resolveAccentColor(choice: AccentColorChoice, isDark: boolean): Hex | null {
  if (choice === 'orange') return null;
  const mode = modeOf(isDark);
  if (choice in ACCENT_PRESETS) return ACCENT_PRESETS[choice as keyof typeof ACCENT_PRESETS][mode];
  const [h, s, l] = hslOf(rgbOf(choice));
  let lightness = isDark ? Math.max(l, 0.6) : Math.min(l, 0.5);
  for (let i = 0; i < 60; i += 1) {
    const candidate = hslHex(h, s, lightness);
    if (contrastRatio(rgbOf(candidate), ACCENT_REFERENCE_BG[mode]) >= 4.6) return candidate;
    lightness = isDark ? Math.min(1, lightness + 0.02) : Math.max(0, lightness - 0.02);
  }
  return hslHex(h, s, lightness);
}
