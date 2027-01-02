import { safeStorage } from 'electron';

import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { DEVICE_SYNC_KEY_FILE_NAME, DeviceSyncKeyStore, type DeviceSyncKeyStoreDeps } from './keyStoreCore.js';

export { DeviceSyncKeyStore, type DeviceSyncKeyStoreDeps } from './keyStoreCore.js';

const desktopDeps: DeviceSyncKeyStoreDeps = {
  filePath: () => (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath(DEVICE_SYNC_KEY_FILE_NAME) : null),
  isEncryptionAvailable: isDesktopDeviceSyncSecureStorageAvailable,
  encrypt: (plaintext) => safeStorage.encryptString(plaintext),
  decrypt: (ciphertext) => safeStorage.decryptString(ciphertext),
};

export const deviceSyncKeyStore = new DeviceSyncKeyStore(desktopDeps);

export function isDesktopDeviceSyncSecureStorageAvailable(): boolean {
  try {
    return isDeviceSyncSecureStorageAvailable({
      platform: process.platform,
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
      backend:
        process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined,
    });
  } catch {
    return false;
  }
}

export function isDeviceSyncSecureStorageAvailable(options: {
  platform: NodeJS.Platform;
  encryptionAvailable: boolean;
  backend?: string;
}): boolean {
  return (
    options.encryptionAvailable &&
    (options.platform !== 'linux' || options.backend !== 'basic_text')
  );
}
