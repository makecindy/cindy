import { describe, expect, it } from 'vitest';

import {
  parseAppearanceDefinition,
  parseSidebarTypography,
} from '../appearanceDefinition';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
} from '../appearanceSettings';
import {
  appearanceDefinitionToOverrides,
  appearanceResetPatch,
} from '../../main/appearance/definition';

describe('sidebar typography appearance settings', () => {
  it('parses valid integer weights for project and session titles', () => {
    expect(parseSidebarTypography({ projectWeight: 600, sessionWeight: 400 })).toEqual({
      projectWeight: 600,
      sessionWeight: 400,
    });
    expect(parseSidebarTypography({ projectWeight: 500 })).toEqual({
      projectWeight: 500,
    });
    expect(parseAppearanceDefinition({ sidebar: { projectWeight: 600, sessionWeight: 450 } })).toEqual({
      sidebar: { projectWeight: 600, sessionWeight: 450 },
    });
  });

  it.each([
    {},
    null,
    [],
    { projectWeight: 99 },
    { sessionWeight: 901 },
    { projectWeight: 550.5 },
    { projectWeight: '600' },
    { projectWeight: 600, extra: 400 },
  ])('rejects invalid sidebar typography input %j', (input) => {
    expect(parseSidebarTypography(input)).toBeNull();
    expect(parseAppearanceDefinition({ sidebar: input })).toBeNull();
  });

  it('normalizes valid sidebar weights and omits invalid values without altering defaults', () => {
    expect(
      normalizeAppearanceSettings({ sidebar: { projectWeight: 600, sessionWeight: 400 } }).sidebar,
    ).toEqual({
      projectWeight: 600,
      sessionWeight: 400,
    });
    expect(normalizeAppearanceSettings({ sidebar: { projectWeight: 50 } })).toEqual(
      DEFAULT_APPEARANCE_SETTINGS,
    );
  });

  it('merges partial sidebar overrides and resets them via appearanceResetPatch', () => {
    const merged = appearanceDefinitionToOverrides(
      { sidebar: { projectWeight: 600 } },
      { sidebar: { sessionWeight: 400 } },
    );
    expect(merged.sidebar).toEqual({ projectWeight: 600, sessionWeight: 400 });
    expect(appearanceResetPatch(['sidebar'])).toEqual({ sidebar: undefined });
  });
});
