import { describe, expect, it } from 'vitest';

import '../colors';
import { builtinThemes } from '../registry';
import { exportThemeColors } from '../theme-service';

function resolveToken(
  exported: Record<string, string | undefined>,
  id: string,
  seen = new Set<string>(),
): string {
  if (seen.has(id)) throw new Error(`token 引用成环:${id}`);
  seen.add(id);
  const raw = exported[id];
  if (!raw) throw new Error(`主题缺少 token ${id}`);
  const alias = /^var\(--([a-z0-9-]+)\)$/i.exec(raw.trim());
  return alias ? resolveToken(exported, alias[1], seen) : raw.trim().toLowerCase();
}

const themeIds = Object.keys(builtinThemes);

describe('markdown 行内 code 底 · 半透明且不与可点 chip 底撞值', () => {
  it.each(themeIds)('%s:半透明(alpha < 1,不随容器底色撞色隐形)', (themeId) => {
    const exported = exportThemeColors(builtinThemes[themeId]) as Record<string, string>;
    const tint = resolveToken(exported, 'msg-md-inline-code-bg');
    const rgba = /^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/.exec(tint);
    expect(rgba, `期望 rgba(...) 半透明值,实际 ${tint}`).not.toBeNull();
    expect(Number(rgba![1])).toBeLessThan(1);
    expect(Number(rgba![1])).toBeGreaterThan(0);
  });

  it.each(themeIds)('%s:不与 --msg-code-inline-bg(可点 chip / hover 底)同值', (themeId) => {
    const exported = exportThemeColors(builtinThemes[themeId]) as Record<string, string>;
    expect(resolveToken(exported, 'msg-md-inline-code-bg')).not.toBe(
      resolveToken(exported, 'msg-code-inline-bg'),
    );
  });
});
