import { randomUUID } from 'node:crypto';

import type * as blobStore from './blobStore';
import type { createBlobStore } from './blobStore';
import * as ledger from './ledger';
import type { LedgerDb, MediaRefKind, MediaOriginKind } from './ledger';
import type { createMediaRefCompensationJournal, MediaRefCompensationScope } from './refCompensationJournal';
import { createLogger } from '../logger';

export interface IngestRef {
  refKind: MediaRefKind;
  refId: string;
  originSessionId?: string;
  originKind?: MediaOriginKind;
  originId?: string;
  label?: string;
}

export type IngestMediaParams = blobStore.BlobSource & {
  mimeType: string;
  isCache?: boolean;
  refs: IngestRef[];
  assertStillValid?: () => void;
  refCompensationScope?: MediaRefCompensationScope;
};

export interface IngestedMedia {
  hash: string;
  ext: string;
  mimeType: string;
  bytes: number;
  url: string;
  deduplicated: boolean;
  refIds: string[];
}
export interface MediaIngestPorts {
  blobStore: ReturnType<typeof createBlobStore>;
  withMediaRefCompensation: ReturnType<typeof createMediaRefCompensationJournal>['withMediaRefCompensation'];
}

export type OrgSplashMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

const ORG_SPLASH_ALLOWED_MIMES = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);

export async function ingestOrgSplashBlob(
  store: Pick<ReturnType<typeof createBlobStore>, 'writeBlob'>,
  params: {
    buffer: Uint8Array;
    mimeType: OrgSplashMimeType;
    assertStillValid?: () => void;
  },
): Promise<blobStore.WrittenBlob> {
  if (!ORG_SPLASH_ALLOWED_MIMES.has(params.mimeType)) {
    throw new Error('cindy-media: unsupported org splash type');
  }
  return store.writeBlob({ ...params, scope: 'org-splash' });
}

export function createMediaIngest(ports: MediaIngestPorts) {
  const { blobStore, withMediaRefCompensation } = ports;


  const log = createLogger('cindy-media-ingest');

  async function ingestMedia(
    params: IngestMediaParams,
    db?: LedgerDb,
    compensationDb = db,
  ): Promise<IngestedMedia> {
    if (params.assertStillValid && !db) {
      throw new Error('cindy-media: guarded ingest requires an explicit database');
    }
    if (params.assertStillValid && params.refs.length > 0 && !params.refCompensationScope) {
      throw new Error('cindy-media: guarded ingest requires a reference compensation scope');
    }
    params.assertStillValid?.();
    const written = await blobStore.writeBlob({ ...params, scope: 'blobs' });
    params.assertStillValid?.();
    await ledger.recordBlob(
      {
        hash: written.hash,
        ext: written.ext,
        mimeType: written.mimeType,
        bytes: written.bytes,
        isCache: params.isCache ?? false,
      },
      db,
    );
    params.assertStillValid?.();
    const refIds = params.refs.map(() => randomUUID());
    const addRefs = async (): Promise<void> => {
      for (const [index, ref] of params.refs.entries()) {
        await ledger.addRef({ id: refIds[index], hash: written.hash, ...ref }, db);
        params.assertStillValid?.();
      }
    };

    if (refIds.length > 0 && params.refCompensationScope) {
      await withMediaRefCompensation({
        scope: params.refCompensationScope,
        refIds,
        perform: addRefs,
        compensate: (id) => ledger.removeRefById(id, compensationDb),
      });
    } else {
      try {
        await addRefs();
      } catch (error) {
        const rollbackResults = await Promise.allSettled(
          refIds.map((id) => ledger.removeRefById(id, compensationDb)),
        );
        rollbackResults.forEach((result, index) => {
          if (result.status === 'rejected') {
            log.warn('Failed to roll back a staged media reference', {
              refId: refIds[index],
              error: String(result.reason),
            });
          }
        });
        throw error;
      }
    }
    return { ...written, refIds };
  }

  const supportedMime = blobStore.supportedMime;

  async function ingestClientWallpaper(params: {
    buffer: Uint8Array;
    mimeType: 'image/webp' | 'video/mp4' | 'application/json';
  }): Promise<blobStore.WrittenBlob> {
    if (
      params.mimeType !== 'image/webp' &&
      params.mimeType !== 'video/mp4' &&
      params.mimeType !== 'application/json'
    ) {
      throw new Error('cindy-media: unsupported client wallpaper type');
    }
    return blobStore.writeBlob({ ...params, scope: 'client-wallpaper' });
  }

  async function ingestOrgSplash(params: {
    buffer: Uint8Array;
    mimeType: OrgSplashMimeType;
    assertStillValid?: () => void;
  }): Promise<blobStore.WrittenBlob> {
    return ingestOrgSplashBlob(blobStore, params);
  }
  return { ingestMedia, supportedMime, ingestClientWallpaper, ingestOrgSplash };
}
