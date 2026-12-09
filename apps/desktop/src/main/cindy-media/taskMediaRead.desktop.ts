import { getDbClient } from '../localDb/client/current';
import { openBlobFile, parseBlobUrl } from './blobStore.desktop';
import { createTaskMediaReader, sessionHoldsTaskMedia } from './taskMediaReadCore';

export const readTaskMedia = createTaskMediaReader({
  parseBlobUrl: (url) => parseBlobUrl(url),
  openBlobFile: (url) => openBlobFile(url),
  sessionHasMedia: (sessionId, url, hash) => sessionHoldsTaskMedia(getDbClient().drizzle, sessionId, url, hash),
});
