import { RELAY_OFFERS_PREFERENCE } from '@cindy/device-link';
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { invalidAccountPreferenceResponse } from '../account-preferences/accountPreferencesCore.js';

export { AccountPreferenceError } from '../account-preferences/accountPreferencesCore.js';

const preferences = createDesktopAccountPreferences('relay');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRelayValue(key: string, value: unknown): void {
  if (key !== RELAY_OFFERS_PREFERENCE || value === null) return;
  if (isRecord(value) && (Object.keys(value).length === 0 || (value.v === 1 && isRecord(value.offers)))) return;
  throw invalidAccountPreferenceResponse();
}

export async function readAccountPreference(
  key: string,
  assertCurrent?: () => void,
): Promise<{ value: unknown; revision: number }> {
  const row = await preferences.read(key, assertCurrent);
  assertRelayValue(key, row.value);
  return row;
}

export function updateAccountPreference(
  key: string,
  update: (value: unknown) => unknown,
  assertCurrent?: () => void,
): Promise<void> {
  return preferences.update(key, (value) => {
    assertRelayValue(key, value);
    return update(value);
  }, assertCurrent);
}
