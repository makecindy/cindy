import { describe, expect, it } from 'vitest';

import { parseLocalThemeDocument } from '../../../shared/local-themes';
import { isThemeColorValue } from '../../../shared/themeColorValue';
import { colorRegistry } from '../color-registry';
import '../colors';
import { buildCopyFromTheme } from '../local-themes';
import { normalizeLocalThemeColors } from '../local-themes-normalize';
import legacyLogin from '../loginLegacyDefaults.json';
import { builtinThemes } from '../registry';

const rejected = (entries: Array<readonly [string, string | null | undefined]>) =>
  entries.filter(([, value]) => typeof value === 'string' && !isThemeColorValue(value));

describe('Cindy theme values pass the theme color check', () => {
  it('accepts every registered default', () => {
    const defaults = colorRegistry.getColors().flatMap(({ id, defaults: { light, dark } }) =>
      [[`${id}.light`, light], [`${id}.dark`, dark]] as const);
    expect(defaults.length).toBeGreaterThan(1000);
    expect(rejected(defaults)).toEqual([]);
  });

  it('accepts every value shipped as an older login default', () => {
    expect(rejected(Object.entries(legacyLogin.defaults).flatMap(([id, slots]) =>
      [...slots.light, ...slots.dark].map(value => [id, value] as const)))).toEqual([]);
  });

  it('covers all 11 built-in themes', () => {
    expect(Object.keys(builtinThemes)).toHaveLength(11);
  });

  it.each(Object.values(builtinThemes))('keeps every color of $id, including in a local copy', (theme) => {
    expect(rejected(Object.entries(theme.colors))).toEqual([]);
    const { theme: copy } = buildCopyFromTheme(theme);
    const parsed = parseLocalThemeDocument(JSON.parse(JSON.stringify(copy)));
    expect(parsed.colors).toEqual(copy.colors);
    expect(parsed.ignoredColors).toBeUndefined();
    expect(rejected(Object.entries(normalizeLocalThemeColors(parsed.colors, parsed.type)))).toEqual([]);
  });
});
