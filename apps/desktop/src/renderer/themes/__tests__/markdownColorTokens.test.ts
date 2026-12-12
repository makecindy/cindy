import { describe, expect, it } from 'vitest';

import { colorRegistry } from '../color-registry';
import '../colors';
import { builtinThemes } from '../registry';
import { exportThemeColors } from '../theme-service';

const MD_COLOR_TOKENS = [
  'md-h1-fg',
  'md-h2-fg',
  'md-h3-fg',
  'md-h4-fg',
  'md-h5-fg',
  'md-h6-fg',
  'md-strong-fg',
] as const;

describe('Markdown 颜色 token · 默认保持中性', () => {
  it.each(MD_COLOR_TOKENS)('%s 的 light / dark 默认值都是 inherit', (id) => {
    expect(colorRegistry.resolveDefault(id, 'light')).toBe('inherit');
    expect(colorRegistry.resolveDefault(id, 'dark')).toBe('inherit');
  });

  it('没有任何内置主题 override 这组 token', () => {
    const offenders: string[] = [];
    for (const [themeId, theme] of Object.entries(builtinThemes)) {
      const colors = theme.colors as Record<string, string | undefined>;
      for (const id of MD_COLOR_TOKENS) {
        if (colors[id] !== undefined) offenders.push(`${themeId}.${id}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it.each(Object.keys(builtinThemes))(
    '主题 %s 导出后这组 token 仍解析为 inherit（渲染结果与引入前等价）',
    (themeId) => {
      const exported = exportThemeColors(builtinThemes[themeId]);
      for (const id of MD_COLOR_TOKENS) {
        expect(exported[id], `${themeId}.${id}`).toBe('inherit');
      }
    },
  );

  it('registry 里 md- 前缀的 token 只有表格底色与这 7 个文字色', () => {
    const mdTokens = colorRegistry
      .getColors()
      .map((c) => c.id)
      .filter((id) => id.startsWith('md-'))
      .sort();
    expect(mdTokens).toEqual(['md-table-bg', ...MD_COLOR_TOKENS].sort());
  });
});
