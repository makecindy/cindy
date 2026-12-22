import { computeFolderHash } from './folderHash';
import { createLogger } from '../logger';
import { registryService } from './registry';

const log = createLogger('skillhubReconcileMineRegistry');

export interface ReconcileMineRegistryItem {
  name: string;
  absolutePath: string;
  version: string;
  authorId: string;
  folderHash?: string;
}

export interface ReconcileMineRegistryResult {
  success: true;
  added: number;
  flipped: number;
  failures: Array<{ name: string; error: string }>;
}

export async function reconcileMineRegistry(
  items: ReconcileMineRegistryItem[],
  assertItemCurrent?: (item: ReconcileMineRegistryItem) => void,
): Promise<ReconcileMineRegistryResult> {
  let added = 0;
  let flipped = 0;
  const failures: Array<{ name: string; error: string }> = [];

  for (const item of items) {
    const check = assertItemCurrent && (() => assertItemCurrent(item));
    const options = check ? { strict: true, check } : { strict: true };
    check?.();
    try {
      const existing = await registryService.getInstall(item.name, item.absolutePath, options);
      check?.();
      if (existing) {
        const needsAuthorId = existing.authorId !== item.authorId && item.authorId !== '';
        const needsOrigin = !existing.origin;
        if (!needsAuthorId && !needsOrigin) continue;
        await registryService.updateInstall(item.name, item.absolutePath, {
          ...(needsAuthorId ? { authorId: item.authorId } : {}),
          ...(needsOrigin ? { origin: 'published' as const } : {}),
          updatedAt: Math.floor(Date.now() / 1000),
        }, options);
        flipped++;
        continue;
      }

      if (!item.version) continue;
      const folderHash = item.folderHash
        ?? (await computeFolderHash(item.absolutePath).catch(() => null))
        ?? '';
      const nowSec = Math.floor(Date.now() / 1000);
      await registryService.addInstall(item.name, item.absolutePath, {
        version: item.version,
        authorId: item.authorId,
        folderHash,
        installedAt: nowSec,
        updatedAt: nowSec,
        origin: 'published',
      }, options);
      added++;
    } catch (err) {
      check?.();
      const message = err instanceof Error ? err.message : String(err);
      log.warn('[skillhub:reconcile-mine-registry] item failed:', item.name, err);
      failures.push({ name: item.name, error: message });
    }
  }

  return { success: true, added, flipped, failures };
}
