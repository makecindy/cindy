/**
 * runningIndicatorPalette — 状态动画的可选颜色(DESIGN.md §2 Orb / Pixel Cat status palette)。
 * 闪光与点阵都是单色(图标与文字同色),共用一张预设表与自选色规则,各存各的选择。
 *
 * 2026-12-01 设计负责人:光球用流光配色加柔光(默认「绯红」:从品牌红 #DF0C27 过渡到玫红,只带一点
 * 洋红),闪光可换色且文字同色;两者都有几套预设 + 自选颜色(设置里 Cindy 自己的取色浮层)。
 * 只用于运行状态栏与其设置;其它界面不得复用。颜色运算用共享的 theme-import/color。
 */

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

/** 四段光点色,沿斜向渐变从第一色(右上)过渡到第四色(左下)。 */
export type OrbStops = readonly [Hex, Hex, Hex, Hex];

/** 预设顺序即设置里的色块顺序;第一个是默认。 */
export const ORB_PRESET_IDS = ['crimson', 'aurora', 'ocean', 'sunset', 'mint', 'silver'] as const;
export const SPARKLE_PRESET_IDS = ['orange', 'crimson', 'ocean', 'aurora', 'violet', 'silver'] as const;
/** 点阵(2026-12-03):默认暖橙像琥珀色 LED,另加一档经典的荧绿 LED。 */
export const MATRIX_PRESET_IDS = ['orange', 'green', 'crimson', 'ocean', 'violet', 'silver'] as const;
export type OrbColorChoice = (typeof ORB_PRESET_IDS)[number] | Hex;
export type SparkleColorChoice = (typeof SPARKLE_PRESET_IDS)[number] | Hex;
export type MatrixColorChoice = (typeof MATRIX_PRESET_IDS)[number] | Hex;
/** 单色样式(闪光 / 点阵):图标与状态文字同色。 */
export type AccentColorChoice = SparkleColorChoice | MatrixColorChoice;

/**
 * 深色用提亮的同色相;浅色用饱和、偏深的同色相(点本身半透明叠在浅底上,会自然变淡)。
 * 绯红紫色压到最少(负责人:原来的兰紫、紫太多,也不要叫「品牌红」)。
 */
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

/**
 * 闪光 / 点阵的图标与状态文字同色,每色按文字对比度取:浅色在 #F2F2ED 上 ≥ 4.8:1,深色在 #1F1F1F 上 ≥ 6:1。
 * 默认 'orange' 沿用 --status-bar-accent,不在这里。
 */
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

/** 用户输入或存储的色值:接受 #rrggbb / rrggbb(大小写不限),统一成小写 #rrggbb;其它返回 null。 */
export function normalizeHex(input: string): Hex | null {
  const value = input.trim().replace(/^#/, '').toLowerCase();
  return /^[0-9a-f]{6}$/.test(value) ? `#${value}` : null;
}

/** 存储值 → 预设 id 或 #rrggbb;无效返回 null(回默认)。 */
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

/** 取色浮层的色相滑条:色相 → 颜色(饱和度 80%、亮度 55%,鲜明又不刺眼)。 */
export function hueToHex(hue: number): Hex {
  return hslHex(hue, 0.8, 0.55);
}

/** 颜色的色相(0–360),给色相滑条定位。 */
export function hexHue(hex: string): number {
  return Math.round(hslOf(rgbOf(hex))[0]);
}

/**
 * 从一个主色生成光球的四段流光:色相依次偏移 0 / −12 / −28 / −45 度(偏移太大时绿会滑到黄,
 * 认不出自己选的色),深色 L 70%–76%、浅色 L 44%–54%;饱和度 < 12% 的主色保持银灰。
 */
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

/** 球外柔光:深色两层(第一色 2px 50% + 第三色 5px 35%),浅色只留第一色一层淡晕(浅底上光晕会显脏)。 */
export function orbGlow(stops: OrbStops, isDark: boolean): string {
  return isDark
    ? `drop-shadow(0 0 2px ${toRgbaString(rgbOf(stops[0]), 0.5)}) drop-shadow(0 0 5px ${toRgbaString(rgbOf(stops[2]), 0.35)})`
    : `drop-shadow(0 0 1.5px ${toRgbaString(rgbOf(stops[0]), 0.25)})`;
}

/** 沿四段渐变等距取 count 个不透明颜色(rgb 字符串),给 canvas 按位置查表上色。 */
export function orbColorRamp(stops: OrbStops, count: number): string[] {
  const rgb = stops.map(rgbOf);
  return Array.from({ length: count }, (_, i) => {
    const x = (i / (count - 1)) * (rgb.length - 1);
    const seg = Math.min(rgb.length - 2, Math.floor(x));
    const { r, g, b } = mix(rgb[seg], rgb[seg + 1], x - seg);
    return `rgb(${r}, ${g}, ${b})`;
  });
}

/** 设置里色块的填充:同一组颜色的斜向渐变。 */
export function orbSwatchFill(stops: OrbStops): string {
  return `linear-gradient(225deg, ${stops.join(', ')})`;
}

/** 对比度参照底色:浅色取最灰的页面底 #F2F2ED,深色取卡片底 #1F1F1F。 */
const ACCENT_REFERENCE_BG: Record<Mode, Rgb> = { light: { r: 242, g: 242, b: 237 }, dark: { r: 31, g: 31, b: 31 } };

/**
 * 闪光 / 点阵实际颜色;null = 默认思考橙(沿用 --status-bar-accent)。自选色保留色相与饱和度,浅色逐步
 * 压暗、深色逐步提亮,直到与参照底色 ≥ 4.6:1——图标和文字同色,文字必须读得清。
 */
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
