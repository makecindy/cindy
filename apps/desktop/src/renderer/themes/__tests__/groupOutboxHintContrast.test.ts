import { describe, expect, it } from 'vitest';

import { contrastRatio, parseCssColorComposited, type Rgb } from '../../../shared/theme-import/color';
import '../colors';
import { builtinThemes } from '../registry';
import { resolveThemeValue } from '../theme-service';
import type { Theme } from '../types';

function resolve(theme: Theme, id: string, depth = 0): string {
  if (depth > 8) throw new Error(`Circular color alias: ${id}`);
  const color = resolveThemeValue(theme, id);
  if (!color) throw new Error(`Unsupported color: ${id}=${color}`);
  const alias = color.match(/^var\(--([\w-]+)\)$/);
  return alias ? resolve(theme, alias[1]!, depth + 1) : color;
}

function rgb(theme: Theme, id: string, over: Rgb | null = null): Rgb {
  const color = resolve(theme, id);
  const parsed = parseCssColorComposited(color, over);
  if (!parsed) throw new Error(`Unsupported color: ${id}=${color}`);
  return parsed;
}

describe('group message waiting hint', () => {
  it.each(['cindy-light', 'cindy-dark', 'default-light', 'default-dark'])('%s keeps the hint readable on the timeline surface', (id) => {
    const theme = builtinThemes[id]!;
    const surface = rgb(theme, 'surface');
    expect(contrastRatio(rgb(theme, 'text-secondary-mid', surface), surface)).toBeGreaterThanOrEqual(4.5);
  });
});
