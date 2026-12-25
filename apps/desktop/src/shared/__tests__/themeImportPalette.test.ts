import { describe, expect, it } from 'vitest';

import { colorRegistry } from '../../renderer/themes/color-registry';
import '../../renderer/themes/colors';
import { atomOneLight } from '../../renderer/themes/builtin/atom-one-light';
import { githubDark } from '../../renderer/themes/builtin/github-dark';
import { oneDarkPro } from '../../renderer/themes/builtin/one-dark-pro';
import { solarizedLight } from '../../renderer/themes/builtin/solarized-light';
import {
  contrastRatio,
  parseCssColor,
  toHex,
  toHslTriplet,
  type Rgb,
} from '../theme-import/color';
import {
  allowKbdContrast,
  buildThemeColorsFromPalette,
  deriveAllowKbd,
  TEMPLATE_TOKEN_IDS,
  type ThemePalette,
} from '../theme-import/palette';
import { isProtectedToken } from '../theme-import/protected-tokens';

function rgb(hex: string): Rgb {
  const parsed = parseCssColor(hex);
  if (!parsed) throw new Error(`bad fixture hex: ${hex}`);
  return parsed;
}

const SWITCH_DERIVATION_TARGET = 3.2;

const ONE_DARK_PRO_PALETTE: ThemePalette = {
  surface: rgb('#282c34'),
  elevated: rgb('#21252b'),
  elevatedSoft: rgb('#21252b'),
  hover: rgb('#2c313a'),
  chip: rgb('#2c313a'),
  border: rgb('#3e4452'),
  textPrimary: rgb('#abb2bf'),
  textSecondary: rgb('#7f848e'),
  textTertiary: rgb('#5c6370'),
  textDisabled: rgb('#495162'),
  accentPrimary: rgb('#61afef'),
  accentSoft: rgb('#82c0ff'),
  accentDeep: rgb('#3d7ec8'),
};

const ATOM_ONE_LIGHT_PALETTE: ThemePalette = {
  surface: rgb('#FAFAFA'),
  elevated: rgb('#FFFFFF'),
  elevatedSoft: rgb('#EAEAEB'),
  hover: rgb('#E4E4E5'),
  chip: rgb('#EAEAEB'),
  border: rgb('#D4D4D5'),
  textPrimary: rgb('#383A42'),
  textSecondary: rgb('#696c77'),
  textTertiary: rgb('#A0A1A7'),
  textDisabled: rgb('#C8C8C9'),
  accentPrimary: rgb('#4078F2'),
  accentSoft: rgb('#2050c0'),
  accentDeep: rgb('#2050c0'),
};

const SOLARIZED_LIGHT_PALETTE: ThemePalette = {
  surface: rgb('#fdf6e3'),
  elevated: rgb('#eee8d5'),
  elevatedSoft: rgb('#eee8d5'),
  hover: rgb('#eee8d5'),
  chip: rgb('#eee8d5'),
  border: rgb('#e1dcc4'),
  textPrimary: rgb('#757575'),
  textSecondary: rgb('#828282'),
  textTertiary: rgb('#999999'),
  textDisabled: rgb('#bdbdbd'),
  accentPrimary: rgb('#859900'),
  accentSoft: rgb('#5e6a00'),
  accentDeep: rgb('#5e6a00'),
  inputBg: rgb('#eee8d5'),
};

type RequiredPaletteRole = {
  [K in keyof ThemePalette]-?: undefined extends ThemePalette[K] ? never : K;
}[keyof ThemePalette];
const HSL_TOKEN_ROLE: Record<string, RequiredPaletteRole> = {
  'surface-hsl': 'surface',
  'surface-hover-hsl': 'hover',
  'border-default-hsl': 'border',
  'border-shadcn-hsl': 'border',
  'text-primary-hsl': 'textPrimary',
  'text-tertiary-hsl': 'textTertiary',
  accent: 'hover',
  background: 'surface',
  muted: 'chip',
  'muted-foreground': 'textSecondary',
  popover: 'elevated',
  'search-match-fg': 'textPrimary',
  'sidebar-action-icon': 'textTertiary',
  'sidebar-item-active': 'chip',
  'splash-bg': 'surface',
  'splash-text': 'textSecondary',
  'splash-text-destructive': 'textPrimary',
  'splash-text-muted': 'textTertiary',
  'titlebar-icon': 'textSecondary',
};

const HSL_TOKEN_ROLE_BY_TYPE: Record<string, { dark: RequiredPaletteRole; light: RequiredPaletteRole }> = {
  'primary-foreground': { dark: 'surface', light: 'surface' },
  secondary: { dark: 'elevated', light: 'chip' },
};

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

describe('theme-import 模板 · key 集合与既有 builtin 主题一致', () => {
  it('TEMPLATE_TOKEN_IDS 覆盖 github-dark，并仅追加导入主题专用的 Switch token', () => {
    const builtinIds = Object.keys(githubDark.colors).filter((id) => id !== 'switch-track-on');
    expect(builtinIds.filter((id) => !TEMPLATE_TOKEN_IDS.includes(id))).toEqual([]);
    expect(TEMPLATE_TOKEN_IDS.filter((id) => !builtinIds.includes(id)).sort()).toEqual([
      'switch-thumb-off',
      'switch-track-off',
    ]);
  });

  it('模板 key 无重复', () => {
    expect(new Set(TEMPLATE_TOKEN_IDS).size).toBe(TEMPLATE_TOKEN_IDS.length);
  });

  it.each(['dark', 'light'] as const)('%s 模式输出的 key 就是模板清单', (type) => {
    const palette = type === 'dark' ? ONE_DARK_PRO_PALETTE : ATOM_ONE_LIGHT_PALETTE;
    const out = buildThemeColorsFromPalette(palette, type);
    expect(Object.keys(out).sort()).toEqual([...TEMPLATE_TOKEN_IDS].sort());
  });

  it('模板每个 token 都已在 colorRegistry 注册（防拼错成读不到值的幽灵 token）', () => {
    const unregistered = TEMPLATE_TOKEN_IDS.filter(
      (id) => colorRegistry.resolveDefault(id, 'light') === null
        && colorRegistry.resolveDefault(id, 'dark') === null,
    );
    expect(unregistered).toEqual([]);
  });

  it('模板不产出任何语义豁免族 token（登录/危险/警告/焦点/diff）', () => {
    expect(TEMPLATE_TOKEN_IDS.filter((id) => isProtectedToken(id))).toEqual([]);
  });

  it.each([
    'process-agent-task-icon',
    'process-agent-service-icon',
    'process-main-icon',
    'process-renderer-icon',
    'process-gpu-icon',
    'process-utility-icon',
  ])('资源用量类别色 "%s" 不被外部主题导入改写', (id) => {
    expect(isProtectedToken(id)).toBe(true);
  });

  it.each(['pr-open-on-light', 'pr-open-on-dark'])(
    '侧栏 PR open 绿 "%s" 不被外部主题导入改写',
    (id) => {
      expect(isProtectedToken(id)).toBe(true);
    },
  );
});

describe.each([
  [
    'light',
    {
      ...ATOM_ONE_LIGHT_PALETTE,
      surface: rgb('#ffffff'),
      elevated: rgb('#ffffff'),
      elevatedSoft: rgb('#fafafa'),
      hover: rgb('#f8f8f8'),
      chip: rgb('#f7f7f7'),
      border: rgb('#eeeeee'),
      textSecondary: rgb('#f0f0f0'),
    } satisfies ThemePalette,
  ],
  [
    'dark',
    {
      ...ONE_DARK_PRO_PALETTE,
      surface: rgb('#000000'),
      elevated: rgb('#050505'),
      elevatedSoft: rgb('#050505'),
      hover: rgb('#0a0a0a'),
      chip: rgb('#0c0c0c'),
      border: rgb('#111111'),
      textSecondary: rgb('#101010'),
    } satisfies ThemePalette,
  ],
] as const)('theme-import 模板 · %s 低对比度输入', (type, palette) => {
  it('为关闭态 Switch 派生带余量的轨道与滑块色', () => {
    const out = buildThemeColorsFromPalette(palette, type);
    const track = rgb(out['switch-track-off']);
    const thumb = rgb(out['switch-thumb-off']);

    expect(out['switch-track-off']).not.toBe(normalize(toHex(palette.textSecondary)));
    expect(contrastRatio(track, thumb), 'thumb x track')
      .toBeGreaterThanOrEqual(SWITCH_DERIVATION_TARGET);

    for (const surfaceId of [
      'surface',
      'surface-elevated',
      'surface-card-ivory',
      'surface-hover',
      'surface-hover-soft',
    ]) {
      expect(
        contrastRatio(track, rgb(out[surfaceId])),
        `track x ${surfaceId}`,
      ).toBeGreaterThanOrEqual(SWITCH_DERIVATION_TARGET);
    }
  });
});

describe.each([
  ['One Dark Pro', ONE_DARK_PRO_PALETTE, 'dark' as const, oneDarkPro],
  ['Atom One Light', ATOM_ONE_LIGHT_PALETTE, 'light' as const, atomOneLight],
  ['Solarized Light', SOLARIZED_LIGHT_PALETTE, 'light' as const, solarizedLight],
])('theme-import 模板 · golden 重现 %s', (_name, palette, type, expected) => {
  const built = buildThemeColorsFromPalette(palette, type);
  const expectedColors = expected.colors as Record<string, string>;

  it('非 HSL token 与手写主题逐字一致', () => {
    const mismatches: string[] = [];
    for (const id of TEMPLATE_TOKEN_IDS) {
      if (id in HSL_TOKEN_ROLE || id in HSL_TOKEN_ROLE_BY_TYPE) continue;
      const actual = built[id];
      const want = expectedColors[id];
      if (want === undefined) continue;
      if (normalize(actual) !== normalize(want)) {
        mismatches.push(`${id}: got ${actual}, want ${want}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('HSL token 精确换算自对应色板角色', () => {
    for (const [id, role] of Object.entries(HSL_TOKEN_ROLE)) {
      expect(built[id], id).toBe(toHslTriplet(palette[role]));
    }
    for (const [id, roles] of Object.entries(HSL_TOKEN_ROLE_BY_TYPE)) {
      if (id === 'primary-foreground' && type === 'light') {
        expect(built[id]).toBe('0 0% 100%');
        continue;
      }
      expect(built[id], id).toBe(toHslTriplet(palette[roles[type]]));
    }
  });
});

describe('theme-import 模板 · Markdown token 只在源主题提供时才产出', () => {
  it('不传 markdown 时不产出 md-* token', () => {
    const out = buildThemeColorsFromPalette(ONE_DARK_PRO_PALETTE, 'dark');
    expect(Object.keys(out).filter((id) => id.startsWith('md-'))).toEqual([]);
  });

  it('传入标题色与加粗色时逐项产出', () => {
    const out = buildThemeColorsFromPalette(ONE_DARK_PRO_PALETTE, 'dark', {
      headings: [rgb('#e06c75'), null, rgb('#61afef'), undefined, null, null],
      strong: rgb('#d19a66'),
    });
    expect(out['md-h1-fg']).toBe('#e06c75');
    expect(out['md-h2-fg']).toBeUndefined();
    expect(out['md-h3-fg']).toBe('#61afef');
    expect(out['md-h4-fg']).toBeUndefined();
    expect(out['md-strong-fg']).toBe('#d19a66');
  });
});

function overlayOf(value: string): { color: Rgb; alpha: number } {
  const m = value.match(/^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/);
  if (!m) throw new Error(`not an rgba overlay: ${value}`);
  return { color: { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) }, alpha: Number(m[4]) };
}

describe.each([
  ['dark · 亮黄 accent', 'dark' as const, '#ffd866'],
  ['dark · 青绿 accent', 'dark' as const, '#0cd2a5'],
  ['dark · 浅蓝 accent', 'dark' as const, '#61afef'],
  ['light · 草绿 accent', 'light' as const, '#859900'],
  ['light · 中蓝 accent', 'light' as const, '#4078f2'],
  ['light · 橙色 accent', 'light' as const, '#e8710a'],
])('theme-import 模板 · 允许键帽 %s', (_name, type, accent) => {
  it('键帽文字对键帽底 ≥ 4:1，描边与底同色且更深一档', () => {
    const base = type === 'dark' ? ONE_DARK_PRO_PALETTE : ATOM_ONE_LIGHT_PALETTE;
    const out = buildThemeColorsFromPalette({ ...base, accentPrimary: rgb(accent) }, type);
    const bg = overlayOf(out['perm-allow-kbd-bg']);
    const border = overlayOf(out['perm-allow-kbd-border']);
    const ratio = allowKbdContrast(rgb(out['perm-allow-btn-bg']), rgb(out['perm-allow-btn-text']), bg.color, bg.alpha);

    expect(ratio).toBeGreaterThanOrEqual(4);
    expect(border.color).toEqual(bg.color);
    expect(border.alpha).toBeGreaterThan(bg.alpha);
  });
});

describe('theme-import 模板 · 允许键帽到不了 4:1 时兜底', () => {
  it('字和按钮几乎同色时不报错，取所有候选里对比度最高的一档', () => {
    const button = rgb('#202020');
    const text = rgb('#262626');
    const result = deriveAllowKbd(button, text);
    const picked = overlayOf(result.bg);
    const pickedRatio = allowKbdContrast(button, text, picked.color, picked.alpha);

    const candidates = [
      allowKbdContrast(button, text, rgb('#ffffff'), 0.16),
      ...Array.from({ length: 10 }, (_, i) => allowKbdContrast(button, text, rgb('#000000'), (i + 1) / 10)),
    ];
    expect(Math.max(...candidates)).toBeLessThan(4);
    expect(pickedRatio).toBeCloseTo(Math.max(...candidates), 10);
    expect(overlayOf(result.border).alpha).toBeLessThanOrEqual(1);
  });
});
