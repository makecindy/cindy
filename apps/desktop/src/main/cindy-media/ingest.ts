import * as blobStore from './blobStore.desktop';
import { withMediaRefCompensation } from './refCompensationJournal.desktop';
import { createMediaIngest, type IngestMediaParams, type IngestedMedia } from './ingestCore';
import type { LedgerDb } from './ledger';
import { withBlobIngestShared } from './blobIngestGate.js';
export type { IngestRef, IngestMediaParams, IngestedMedia, OrgSplashMimeType } from './ingestCore';

const created = createMediaIngest({ blobStore, withMediaRefCompensation });

export function ingestMedia(
  params: IngestMediaParams,
  db?: LedgerDb,
  compensationDb = db,
): Promise<IngestedMedia> {
  params.assertStillValid?.();
  return withBlobIngestShared(() => created.ingestMedia(params, db, compensationDb));
}

export const {
  supportedMime,
  ingestClientWallpaper,
  ingestOrgSplash,
} = created;
