import { openBlobFile, parseBlobUrl } from './blobStore.desktop';
import { createTaskMediaReader } from './taskMediaReadCore';
import { taskMediaFromBytes } from './taskMediaProvenance';

export const readTaskMedia = createTaskMediaReader({
  parseBlobUrl: (url) => parseBlobUrl(url),
  openBlobFile: (url) => openBlobFile(url),
  sessionHasMedia: (sessionId, url) => taskMediaFromBytes.has(sessionId, url),
});
