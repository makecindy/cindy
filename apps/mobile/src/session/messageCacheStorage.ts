import AsyncStorage from '@react-native-async-storage/async-storage';
import type { createHistoryDiskIO } from './historyDiskStoreExpo';

let io: Promise<ReturnType<typeof createHistoryDiskIO>> | undefined;
const disk = () => io ??= import('./historyDiskStoreExpo')
  .then(({ createHistoryDiskIO }) => createHistoryDiskIO('session-messages-v1', { storage: 'cache' }))
  .catch(error => { io = undefined; throw error; });

async function persist(operation: () => Promise<void>): Promise<void> {
  try { await operation(); }
  catch (error) {
    void import('./cacheWriteNotice').then(module => module.notifyCacheWriteFailure()).catch(() => undefined);
    throw error;
  }
}

function write(key: string, value: string): Promise<void> {
  return persist(async () => { await (await disk()).write(`${key}.json`, value); });
}

async function removeAll(operations: Array<() => Promise<void>>): Promise<void> {
  const errors: unknown[] = [];
  for (const operation of operations) {
    try { await operation(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Cache cleanup failed');
}

export const messageCacheStorage = {
  async hasItem(key: string): Promise<boolean> {
    const files = await disk();
    if (await files.exists(`${key}.json`)) return true;
    return (await AsyncStorage.getItem(key)) !== null;
  },
  async getItem(key: string): Promise<string | null> {
    const files = await disk();
    const current = await files.read(`${key}.json`);
    if (current !== null) return current;
    const legacy = await AsyncStorage.getItem(key);
    if (legacy === null) return null;
    try {
      await write(key, legacy);
      await AsyncStorage.removeItem(key);
    } catch { }
    return legacy;
  },
  async setItem(key: string, value: string): Promise<void> {
    await write(key, value);
    await AsyncStorage.removeItem(key).catch(() => undefined);
  },
  async removeItem(key: string): Promise<void> {
    await persist(() => removeAll([
      () => AsyncStorage.removeItem(key),
      async () => { await (await disk()).remove(`${key}.json`); },
    ]));
  },
  async legacyKeys(prefix: string): Promise<string[]> {
    return (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(`${prefix}.`));
  },
  async migrateLegacy(key: string): Promise<void> {
    if (await (await disk()).read(`${key}.json`) !== null) {
      await AsyncStorage.removeItem(key);
      return;
    }
    await messageCacheStorage.getItem(key);
  },
  async clear(prefix: string): Promise<void> {
    await persist(() => removeAll([
      async () => {
        const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(`${prefix}.`));
        if (keys.length) await AsyncStorage.multiRemove(keys);
      },
      async () => {
        const files = await disk();
        await removeAll((await files.files()).map(name => () => files.remove(name)));
      },
    ]));
  },
};
