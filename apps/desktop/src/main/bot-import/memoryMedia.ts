import { createHash } from 'node:crypto';
import { getDbClient } from '../localDb/client/current.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { hasRef } from '../cindy-media/ledger.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { companionMemoryReference as reference, removeCompanionMemoryReferences } from './memoryMediaRefs.js';
import { CompanionImportError } from './types.js';

export async function importMemoryMedia(botId: string, sessionId: string, bytes: Buffer, assertOwner: () => void): Promise<string> {
  assertOwner();
  const db = getDbClient().drizzle;
  const scope = captureMediaRefCompensationScope();
  const mimeType = sniffMediaMime(bytes);
  if (!mimeType) throw new CompanionImportError('MEMORY_ATTACHMENT_UNSUPPORTED');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const exists = await hasRef({ hash, ...reference(botId) }, db);
  assertOwner();
  const media = await ingestMedia({ buffer: bytes, mimeType, isCache: false,
    refs: exists ? [] : [{ ...reference(botId), originSessionId: sessionId, originKind: 'user' }],
    assertStillValid: assertOwner, refCompensationScope: scope }, db);
  assertOwner();
  return media.url;
}

export async function removeImportedMemoryMedia(botId: string, assertOwner: () => void): Promise<void> {
  await removeCompanionMemoryReferences(botId, getDbClient().drizzle, assertOwner);
}
