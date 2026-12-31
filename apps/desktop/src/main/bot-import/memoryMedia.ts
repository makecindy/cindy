import { getDbClient } from '../localDb/client/current.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import * as core from './memoryMediaCore.js';
import { removeCompanionMemoryReferences } from './memoryMediaRefs.js';

export const importMemoryMedia = (botId: string, sessionId: string, bytes: Buffer, assertOwner: () => void) => core.importMemoryMedia({
  db: () => getDbClient().drizzle, captureScope: captureMediaRefCompensationScope, ingest: ingestMedia,
}, botId, sessionId, bytes, assertOwner);

export async function removeImportedMemoryMedia(botId: string, assertOwner: () => void): Promise<void> {
  await removeCompanionMemoryReferences(botId, getDbClient().drizzle, assertOwner);
}
