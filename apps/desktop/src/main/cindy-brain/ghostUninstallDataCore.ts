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
  return async (id: string, assertCurrent: () => void): Promise<boolean> => {
    if (!isValidPluginStoragePart(id)) throw new Error('Invalid plugin instance for uninstall cleanup');
    assertCurrent();
    await ports.withCredentialMutation(id, () => {
      assertCurrent();
      ports.removeSecrets(id);
    });

    let complete = true;
    let lostScope: { error: unknown } | undefined;
    const check = () => {
      if (lostScope) throw lostScope.error;
      try { assertCurrent(); }
      catch (error) { lostScope = { error }; throw error; }
    };
    const attempt = async (remove: () => void | Promise<void>) => {
      check();
      try { await remove(); }
      catch { complete = false; }
      // An owner's or journal's invalidation is never a retryable storage error.
      check();
    };
    await attempt(() => ports.removeDownloads(id, check));
    for (const store of ports.stores()) await attempt(() => store.remove(id));
    await attempt(() => fs.rm(ports.privateFiles(id), { recursive: true, force: true }));
    await attempt(() => ports.removeHandoff(id, check));
    await attempt(() => ports.removeEngineAccounts(id, check));
    return complete;
  };
}
