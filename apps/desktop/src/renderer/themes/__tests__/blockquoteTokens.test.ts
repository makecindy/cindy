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

describe('引用块 token · 正文跟随正文色、竖线跟随全局 rail', () => {
  it.each(themeIds)('%s:引用正文 === 该主题 text-primary', (themeId) => {
    const exported = exportThemeColors(builtinThemes[themeId]) as Record<string, string>;
    expect(resolveToken(exported, 'msg-blockquote-text')).toBe(
      resolveToken(exported, 'text-primary'),
    );
  });

  it.each(themeIds)('%s:引用竖线 === 该主题 agent-actions-rail', (themeId) => {
    const exported = exportThemeColors(builtinThemes[themeId]) as Record<string, string>;
    expect(resolveToken(exported, 'msg-blockquote-border')).toBe(
      resolveToken(exported, 'agent-actions-rail'),
    );
  });
});
