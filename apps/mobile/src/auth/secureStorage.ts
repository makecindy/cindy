import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { native as carPlay } from '@/carplay/native';

function carPlayConnectionKey(key: string): boolean {
  return key === 'xdt.mobile.deviceId'
    || /^cindy\.agent-net\.official\.v2\.[a-f0-9]{64}$/.test(key)
    || /^cindy\.selfHostedRelay\.credential\.v2\.[a-f0-9]{32}$/.test(key);
}

const memoryStorage = new Map<string, string>();

export async function getSecureItem(key: string): Promise<string | null> {
  if (Platform.OS !== 'web') return SecureStore.getItemAsync(key);
  return getWebStorage()?.getItem(key) ?? memoryStorage.get(key) ?? null;
}

export async function setSecureItem(
  key: string,
  value: string,
  options?: { thisDeviceOnly?: boolean; whileLocked?: boolean },
): Promise<void> {
  if (Platform.OS !== 'web') {
    if (Platform.OS === 'ios' && carPlay?.enabled && carPlayConnectionKey(key)) {
      await SecureStore.setItemAsync(key, value, {
        keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      });
    } else if (options?.thisDeviceOnly) {
      await SecureStore.setItemAsync(key, value, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
    } else if (options?.whileLocked) {
      await SecureStore.setItemAsync(key, value, {
        keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
      });
    } else {
      await SecureStore.setItemAsync(key, value);
    }
    return;
  }
  const storage = getWebStorage();
  if (storage) storage.setItem(key, value);
  else memoryStorage.set(key, value);
}

export async function deleteSecureItem(key: string): Promise<void> {
  if (Platform.OS !== 'web') {
    await SecureStore.deleteItemAsync(key);
    return;
  }
  getWebStorage()?.removeItem(key);
  memoryStorage.delete(key);
}

function getWebStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage === 'undefined' ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}
