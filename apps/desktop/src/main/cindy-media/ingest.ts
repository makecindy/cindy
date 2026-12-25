import * as blobStore from './blobStore.desktop';
import { withMediaRefCompensation } from './refCompensationJournal.desktop';
import { createMediaIngest } from './ingestCore';
export type { IngestRef, IngestMediaParams, IngestedMedia, OrgSplashMimeType } from './ingestCore';

export const {
  ingestMedia,
  supportedMime,
  ingestClientWallpaper,
  ingestOrgSplash,
} = createMediaIngest({ blobStore, withMediaRefCompensation });
