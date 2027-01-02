import { ghostSecretStorageKey } from '../../shared/providerSecrets.js';
import { ghostMigrationMarkerKey } from './ghostSecretAliasMigration.js';

const LEGACY_ACCOUNT_ENTRY_KEYS: ReadonlyMap<string, string> = new Map([
  ['cindy-github', 'github_pat'],
  ['cindy-gitlab', 'gitlab_conn-connections'],
  ['xd-atlassian', 'atlassian_account-accounts'],
]);

export interface LegacyPluginAccountRecord {
  isHandled(): boolean;
  markHandled(): boolean;
}

export function createLegacyPluginAccountRecords(
  io: {
    read(key: string): string | null;
    write(key: string, value: string): boolean;
    saved(key: string): boolean;
  },
  onWriteFailed: (instanceKey: string, error?: unknown) => void,
) {
  const legacyPluginAccountRecord = (instanceKey: string): LegacyPluginAccountRecord => {
    const marker = ghostMigrationMarkerKey(instanceKey);
    return {
      isHandled: () => io.saved(marker),
      markHandled() {
        try {
          if (io.saved(marker) || io.write(marker, 'complete')) return true;
          onWriteFailed(instanceKey);
        } catch (error) {
          onWriteFailed(instanceKey, error);
        }
        return false;
      },
    };
  };

  const isReadable = (key: string): boolean => {
    try {
      return io.read(key) !== null;
    } catch {
      return false;
    }
  };

  const recordBeforeRemoval = (instanceKey: string, removedSecretKey?: string): void => {
    const entryKey = LEGACY_ACCOUNT_ENTRY_KEYS.get(instanceKey);
    if (entryKey === undefined) return;
    const entry = ghostSecretStorageKey(instanceKey, entryKey);
    const removesEntry = removedSecretKey === undefined || removedSecretKey === entryKey;
    if (!(removesEntry ? io.saved(entry) : isReadable(entry))) return;
    if (!legacyPluginAccountRecord(instanceKey).markHandled()) throw new Error('VAULT_WRITE_FAILED');
  };

  return { legacyPluginAccountRecord, recordBeforeRemoval };
}
