import fs from 'node:fs/promises';
import { isValidPluginStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostKvStore } from './ghostKvStore.js';

const FILE_ERROR_CODES = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENAMETOOLONG',
  'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
]);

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
  warn?(message: string, details: { id: string; stage: string; code: string }): void;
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
    const attempt = async (stage: string, remove: () => void | Promise<void>) => {
      check();
      try { await remove(); }
      catch (error) {
        complete = false;
        const rawCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
        // Storage error messages may contain private paths. Only known OS codes enter diagnostics.
        const code = typeof rawCode === 'string' && FILE_ERROR_CODES.has(rawCode) ? rawCode : 'UNKNOWN';
        ports.warn?.('plugin uninstall private data cleanup failed; journal retained', { id, stage, code });
      }
      // An owner's or journal's invalidation is never a retryable storage error.
      check();
    };
    await attempt('downloads', () => ports.removeDownloads(id, check));
    const storeStages = ['kv', 'published-models', 'published-harnesses'];
    for (const [index, store] of ports.stores().entries()) {
      await attempt(storeStages[index] ?? `store-${index}`, () => store.remove(id));
    }
    await attempt('private-files', () => fs.rm(ports.privateFiles(id), { recursive: true, force: true }));
    await attempt('handoff', () => ports.removeHandoff(id, check));
    await attempt('engine-accounts', () => ports.removeEngineAccounts(id, check));
    return complete;
  };
}
