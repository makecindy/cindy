import { mimeForExt } from './blobStore.desktop.js';
import { ingestMedia } from './ingest.js';
import { createLocalMediaPublisher } from './publishImageCore.js';
import { captureMediaRefCompensationScope } from './refCompensationJournal.desktop.js';
import { getDbClient } from '../localDb/client/current.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';

export const publishImage = createLocalMediaPublisher({
  mimeForExt: (ext) => mimeForExt(ext),
  ingestMedia: (...args) => ingestMedia(...args),
  captureScope() {
    const owner = getActiveAppSession();
    return {
      ownerId: owner.dataOwnerId,
      generation: owner.generation,
      db: getDbClient().drizzle,
      compensation: captureMediaRefCompensationScope(),
      isCurrent() {
        const active = getActiveAppSession();
        return !isAppSessionBoundaryPending() && active.dataOwnerId === owner.dataOwnerId
          && active.generation === owner.generation;
      },
    };
  },
});
