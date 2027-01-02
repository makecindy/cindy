import { createHash } from 'node:crypto';
import type { createMediaIngest } from '../cindy-media/ingestCore.js';
import { hasRef, type LedgerDb } from '../cindy-media/ledger.js';
import type { MediaRefCompensationScope } from '../cindy-media/refCompensationJournal.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { companionMemoryReference as reference } from './memoryMediaRefs.js';
import { CompanionImportError } from './types.js';

export interface MemoryMediaPorts {
  db(): LedgerDb;
  captureScope(): MediaRefCompensationScope;
  ingest: ReturnType<typeof createMediaIngest>['ingestMedia'];
}

export async function importMemoryMedia(ports: MemoryMediaPorts, botId: string, sessionId: string, bytes: Buffer, assertOwner: () => void): Promise<string> {
  assertOwner();
  const db = ports.db();
  const scope = ports.captureScope();
  const mimeType = sniffMediaMime(bytes);
  if (!mimeType) throw new CompanionImportError('MEMORY_ATTACHMENT_UNSUPPORTED');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const exists = await hasRef({ hash, ...reference(botId) }, db);
  assertOwner();
  const media = await ports.ingest({ buffer: bytes, mimeType, isCache: false,
    refs: exists ? [] : [{ ...reference(botId), originSessionId: sessionId, originKind: 'user' }],
    assertStillValid: assertOwner, refCompensationScope: scope }, db);
  assertOwner();
  return media.url;
}
