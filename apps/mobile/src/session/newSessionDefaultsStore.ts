import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import {
  createDefaultNewSessionDefaults,
  normalizeNewSessionDefaults,
  type NewSessionDefaults,
} from './newSessionDefaults';

const STORAGE_KEY = 'xdt-maker.mobile.new-session.defaults.v1';

export function newSessionDefaultsStorageKey(accountKey: string): string {
  return `${STORAGE_KEY}.${encodeURIComponent(accountKey)}`;
}

let writeChain: Promise<void> = Promise.resolve();

export async function readNewSessionDefaults(): Promise<NewSessionDefaults> {
  const owner = getMobileAuthOwner();
  await writeChain;
  if (!owner.accountKey) return createDefaultNewSessionDefaults();
  const raw = await AsyncStorage.getItem(newSessionDefaultsStorageKey(owner.accountKey)).catch(() => null);
  if (!isMobileAuthOwnerCurrent(owner)) return createDefaultNewSessionDefaults();
  return parseNewSessionDefaults(raw);
}

export function parseNewSessionDefaults(raw: string | null | undefined): NewSessionDefaults {
  if (!raw) return createDefaultNewSessionDefaults();
  try {
    return normalizeNewSessionDefaults(JSON.parse(raw));
  } catch {
    return createDefaultNewSessionDefaults();
  }
}

export function saveNewSessionDefaults(next: NewSessionDefaults): Promise<void> {
  const owner = getMobileAuthOwner();
  const normalized = normalizeNewSessionDefaults(next);
  const run = writeChain.then(async () => {
    if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner)) return;
    await AsyncStorage.setItem(
      newSessionDefaultsStorageKey(owner.accountKey),
      JSON.stringify(normalized),
    ).catch(() => undefined);
  });
  writeChain = run.catch(() => undefined);
  return run;
}

export async function clearNewSessionDefaultsForAccount(accountKey: string): Promise<void> {
  const key = accountKey.trim();
  if (!key) return;
  await writeChain;
  await AsyncStorage.removeItem(newSessionDefaultsStorageKey(key)).catch(() => undefined);
}

export const __testing = { storageKey: STORAGE_KEY };
