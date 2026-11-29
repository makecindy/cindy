import fs from 'node:fs/promises';
import { isValidPluginStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostKvStore } from './ghostKvStore.js';

/** Run inside the existing uninstall journal, after the package is isolated
 * and incoming credential references are revoked. Each store owns its data. */
export function createGhostUninstallDataCleanup(ports: {
  withCredentialMutation(id: string, remove: () => void): Promise<void>;
  removeSecrets(id: string): void;
  stores(): readonly Pick<GhostKvStore, 'remove'>[];
  removeDownloads(id: string, assertCurrent: () => void): Promise<void>;
  privateFiles(id: string): string;
  removeHandoff(id: string, assertCurrent: () => void): Promise<void>;
  removeEngineAccounts(id: string, assertCurrent: () => void): Promise<void>;
}) {
  return async (id: string, assertCurrent: () => void): Promise<void> => {
    if (!isValidPluginStoragePart(id)) throw new Error('Invalid plugin instance for uninstall cleanup');
    assertCurrent();
    await ports.withCredentialMutation(id, () => {
      assertCurrent();
      ports.removeSecrets(id);
    });
    assertCurrent();
    await ports.removeDownloads(id, assertCurrent);
    assertCurrent();
    for (const store of ports.stores()) store.remove(id);
    await fs.rm(ports.privateFiles(id), { recursive: true, force: true });
    assertCurrent();
    await ports.removeHandoff(id, assertCurrent);
    assertCurrent();
    await ports.removeEngineAccounts(id, assertCurrent);
    assertCurrent();
  };
}
