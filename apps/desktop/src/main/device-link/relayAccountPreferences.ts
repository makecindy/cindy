import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';

export { AccountPreferenceError } from '../account-preferences/accountPreferencesCore.js';

const preferences = createDesktopAccountPreferences('relay');

export function readAccountPreference(key: string): Promise<{ value: unknown; revision: number }> {
  return preferences.read(key);
}

export function updateAccountPreference(key: string, update: (value: unknown) => unknown): Promise<void> {
  return preferences.update(key, update);
}
