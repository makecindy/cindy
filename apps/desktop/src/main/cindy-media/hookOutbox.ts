import { activeOwnerScopeKey } from '../appSessionState';
import { parseBlobUrl, resolveSafe } from './blobStore.desktop';
import { createHookMediaStoreWith } from './hookOutboxCore';
import { ingestMedia } from './ingest';
import { captureMediaRefCompensationScope, withMediaRefCompensation } from './refCompensationJournal.desktop';

export type { HookMediaStore } from './hookOutboxCore';

export const createHookMediaStore = () => createHookMediaStoreWith({
  owner: activeOwnerScopeKey(), activeOwnerScopeKey, captureMediaRefCompensationScope, ingestMedia, parseBlobUrl, resolveSafe, withMediaRefCompensation,
});
