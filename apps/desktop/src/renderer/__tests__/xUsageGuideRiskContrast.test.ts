import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cindyDark } from '../themes/builtin/cindy-dark';
import { cindyLight } from '../themes/builtin/cindy-light';
import { colorRegistry } from '../themes/color-registry';
import '../themes/colors';

const guideSource = readFileSync(
  resolve(process.cwd(), 'src/renderer/components/settings/XUsageGuide.tsx'),
  'utf8',
);

function riskBodyColorToken(): string {
  const start = guideSource.indexOf('bg-[var(--warning-bg-soft)]');
  expect(start, '找不到 warning callout —— 风险块的形态被改过, 请同步本测试').toBeGreaterThan(0);
  const block = guideSource.slice(start, start + 900);
  const tokens = [...block.matchAll(/text-\[var\(--([a-z0-9-]+)\)\]/g)].map((m) => m[1]!);
  const bodyTokens = [...new Set(tokens.filter((t) => t !== 'warning-fg'))];
  expect(bodyTokens, '风险块里的正文颜色 token 应当只有一个').toHaveLength(1);
  return bodyTokens[0]!;
}

type RGB = [number, number, number];

function parseHex(v: string): RGB {
  const h = v.replace('#', '');
  const full = h.length === 3
    ? h.split('').map((c) => c + c).join('')
    : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function parseForeground(v: string): { rgb: RGB; alpha: number } {
  return v.trim().startsWith('#') ? { rgb: parseHex(v), alpha: 1 } : parseRgba(v);
}

function parseRgba(v: string): { rgb: RGB; alpha: number } {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v.trim());
  expect(m, `warning-bg-soft 不是 rgba(): ${v}`).not.toBeNull();
  return {
    rgb: [Number(m![1]), Number(m![2]), Number(m![3])],
    alpha: m![4] === undefined ? 1 : Number(m![4]),
  };
}

function composite(fg: RGB, alpha: number, bg: RGB): RGB {
  return [0, 1, 2].map((i) => Math.round(fg[i]! * alpha + bg[i]! * (1 - alpha))) as RGB;
}

function luminance(rgb: RGB): number {
  const f = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * f[0]! + 0.7152 * f[1]! + 0.0722 * f[2]!;
}

function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function resolve4(themeColors: Record<string, string> | null, id: string, mode: 'light' | 'dark'): string {
  const overridden = themeColors?.[id];
  if (overridden !== undefined) return overridden;
  const fallback = colorRegistry.resolveDefault(id, mode);
  expect(fallback, `token 未注册: ${id}`).not.toBeNull();
  return fallback!;
}

const SCENES = [
  { name: 'default light', colors: null, mode: 'light' as const },
  { name: 'default dark', colors: null, mode: 'dark' as const },
  { name: 'CINDY light', colors: cindyLight.colors as Record<string, string>, mode: 'light' as const },
  { name: 'CINDY dark', colors: cindyDark.colors as Record<string, string>, mode: 'dark' as const },
];

const SURFACES = ['surface-card-ivory', 'confirm-bg'] as const;

describe('XUsageGuide 风险告知的对比度', () => {
  it('风险正文在四种主题/模式 × 卡底与弹窗底上都 ≥4.5:1(正文 AA)', () => {
    const token = riskBodyColorToken();
    const failures: string[] = [];
    for (const scene of SCENES) {
      const fg = parseForeground(resolve4(scene.colors, token, scene.mode));
      const warn = parseRgba(resolve4(scene.colors, 'warning-bg-soft', scene.mode));
      for (const surface of SURFACES) {
        const base = parseHex(resolve4(scene.colors, surface, scene.mode));
        const under = composite(warn.rgb, warn.alpha, base);
        const ratio = contrast(composite(fg.rgb, fg.alpha, under), under);
        if (ratio < 4.5) {
          failures.push(`${scene.name} × ${surface}: --${token} = ${ratio.toFixed(2)}:1`);
        }
      }
    }
    expect(failures, `风险告知的对比度不达正文 AA:\n${failures.join('\n')}`).toEqual([]);
  });

  it('风险块不得退回 --text-secondary:U2 例外只覆盖二级信息', () => {
    expect(riskBodyColorToken()).not.toBe('text-secondary');
  });
});
