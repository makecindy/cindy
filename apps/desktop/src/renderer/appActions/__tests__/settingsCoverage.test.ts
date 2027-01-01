import { describe, expect, it } from 'vitest';
import { SETTINGS_SEARCH_ENTRIES } from '@/components/settings/settingsSearchCatalog';
import { APP_ACTIONS } from '../../../shared/appActions';
import {
  SETTINGS_BY_APP_ACTION,
  SETTINGS_IN_OTHER_TOOLS,
  SETTINGS_ONLY_THE_USER_CAN_DO,
  SETTINGS_WITHOUT_CONTROLS,
} from './settingsCoverage';

describe('what AI can do in Settings', () => {
  const declared = [
    ...Object.values(SETTINGS_BY_APP_ACTION).flat(),
    ...Object.keys(SETTINGS_IN_OTHER_TOOLS),
    ...Object.keys(SETTINGS_ONLY_THE_USER_CAN_DO),
    ...SETTINGS_WITHOUT_CONTROLS,
  ];

  it('declares for every setting how AI changes it or why only the user can', () => {
    const known = new Set(declared);
    const undeclared = SETTINGS_SEARCH_ENTRIES.map(entry => entry.id)
      .filter(id => !known.has(id) && !id.startsWith('shortcuts.'));
    expect(undeclared, 'add an app action in shared/appActions, then list the setting in settingsCoverage.ts').toEqual([]);
  });

  it('points only at settings and actions that exist, each exactly once', () => {
    const settings = new Set(SETTINGS_SEARCH_ENTRIES.map(entry => entry.id));
    expect(declared.filter(id => !settings.has(id))).toEqual([]);
    expect(declared.filter((id, index) => declared.indexOf(id) !== index)).toEqual([]);
    expect(Object.keys(SETTINGS_BY_APP_ACTION).filter(id => !Object.hasOwn(APP_ACTIONS, id))).toEqual([]);
    expect(APP_ACTIONS['shortcuts.set']).toBeDefined();
  });
});
