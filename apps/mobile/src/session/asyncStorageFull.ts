import { i18n } from '@/i18n';
import type { OutboxStorage } from './durableOutbox';

const FULL_PATTERN = /SQLITE_FULL|database or disk is full/i;

export function isAsyncStorageFullError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return FULL_PATTERN.test(message);
}

export function withAsyncStorageFullRecovery(
  storage: OutboxStorage,
  reclaim: () => Promise<void>,
): OutboxStorage {
  return {
    getAllKeys: () => storage.getAllKeys(),
    getItem: (key) => storage.getItem(key),
    removeItem: (key) => storage.removeItem(key),
    async setItem(key, value) {
      try {
        await storage.setItem(key, value);
        return;
      } catch (error) {
        if (!isAsyncStorageFullError(error)) throw error;
        await reclaim().catch(() => undefined);
      }
      try {
        await storage.setItem(key, value);
      } catch (error) {
        if (!isAsyncStorageFullError(error)) throw error;
        throw new Error(i18n.t('session.screen.localStorageFull'), { cause: error });
      }
    },
  };
}
