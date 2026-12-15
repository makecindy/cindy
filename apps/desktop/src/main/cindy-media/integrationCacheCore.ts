import fs from 'node:fs/promises';

import type { BlobSource, createBlobStore } from './blobStore.js';
import * as ledger from './ledger';
import type { LedgerDb } from './ledger';
import type { createMediaIngest } from './ingestCore.js';
import { createLogger } from '../logger';

const log = createLogger('cindy-media/integration-cache');

export function integrationCacheKey(integration: string, token: string): string {
  return `${integration.toLowerCase()}:${token}`;
}

const INTEGRATION_MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
};

export function normalizeIntegrationMime(raw: string): string {
  const m = raw.split(';')[0].trim().toLowerCase();
  return INTEGRATION_MIME_ALIASES[m] ?? m;
}

export interface IntegrationCacheHit {
  url: string;
  absPath: string;
  mimeType: string;
  hash: string;
}

export interface IntegrationCacheWrite extends IntegrationCacheHit {
  rollbackRef(): Promise<void>;
}

export function createIntegrationCache({ blobStore, ingestMedia }: {
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'resolveHashRef' | 'blobUrl'>;
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
}) {
  async function integrationCacheGet(
    cacheKey: string,
    db?: LedgerDb,
    guard?: () => void,
    options?: { readOnly: boolean },
  ): Promise<IntegrationCacheHit | null> {
    const hash = await ledger.getIntegrationCacheHash(cacheKey, db);
    if (!hash) return null;
    const info = await ledger.getBlobInfo(hash, db);
    if (!info) return null;
    const resolved = blobStore.resolveHashRef(hash, info.ext);
    try {
      await fs.access(resolved.absPath);
    } catch {
      log.warn('integration cache hit in ledger but blob file missing', { cacheKey, hash });
      return null;
    }
    guard?.();
    if (!options?.readOnly) {
      const touched = ledger.touchBlob(hash, db).catch(() => undefined);
      if (cacheKey.startsWith('remote-media:')) {
        await touched;
        guard?.();
      }
    }
    return {
      url: blobStore.blobUrl(hash, info.ext),
      absPath: resolved.absPath,
      mimeType: resolved.mimeType,
      hash,
    };
  }

  async function integrationCachePut(
    params: BlobSource & {
      cacheKey: string;
      integration: string;
      mimeType: string;
      assertStillValid?: () => void;
      assertDeliveryCurrent?: () => void;
      isCache?: boolean;
    },
    db?: LedgerDb,
  ): Promise<IntegrationCacheWrite> {
    const written = await ingestMedia(
      {
        ...(params.filePath !== undefined ? { filePath: params.filePath } : { buffer: params.buffer }),
        mimeType: normalizeIntegrationMime(params.mimeType),
        isCache: params.isCache ?? true,
        refs: [],
        assertStillValid: params.assertStillValid,
      },
      db,
    );
    const existing = await ledger.getIntegrationCacheHash(params.cacheKey, db);
    params.assertStillValid?.();
    let addedRefId: string | null = null;
    if (existing !== written.hash) {
      addedRefId = await ledger.addRef(
        {
          hash: written.hash,
          refKind: 'integration-cache',
          refId: params.cacheKey,
          originKind: 'integration',
          originId: params.integration.toLowerCase(),
        },
        db,
      );
    }
    if (params.assertDeliveryCurrent) {
      params.assertDeliveryCurrent();
    } else {
      try {
        params.assertStillValid?.();
      } catch (error) {
        if (addedRefId) await ledger.removeRefById(addedRefId, db).catch(() => undefined);
        throw error;
      }
    }
    const resolved = blobStore.resolveHashRef(written.hash, written.ext);
    return {
      url: written.url,
      absPath: resolved.absPath,
      mimeType: written.mimeType,
      hash: written.hash,
      rollbackRef: async () => {
        if (addedRefId) await ledger.removeRefById(addedRefId, db);
      },
    };
  }
  return { integrationCacheGet, integrationCachePut };
}
