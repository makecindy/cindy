import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';

export { AccountPreferenceError } from '../account-preferences/accountPreferencesCore.js';

const preferences = createDesktopAccountPreferences('relay');

export function readAccountPreference(
  key: string,
  assertCurrent?: () => void,
): Promise<{ value: unknown; revision: number }> {
  return preferences.read(key, assertCurrent);
}

export function updateAccountPreference(
  key: string,
  update: (value: unknown) => unknown,
  assertCurrent?: () => void,
): Promise<void> {
  return preferences.update(key, update, assertCurrent);
}
