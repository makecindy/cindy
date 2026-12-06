import { createHash } from 'node:crypto';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { parseBlobUrl } from '../cindy-media/blobStore.desktop.js';
import * as ledger from '../cindy-media/ledger.js';
import { createBotGroupOutboxStorage } from './botGroupOutboxCore.js';
import type { BotGroupOutboxChanged, BotGroupOutboxStoredEntry } from '../../shared/botGroupOutboxStorage.js';

export type { StorageDependencies } from './botGroupOutboxCore.js';
export { createBotGroupOutboxStorage } from './botGroupOutboxCore.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const keyOf = (groupId: string, clientId: string) => JSON.stringify([groupId, clientId]);
const rowKey = (entry: BotGroupOutboxStoredEntry) => keyOf(entry.input.groupId, entry.input.clientId);

async function retainMedia(entry: BotGroupOutboxStoredEntry, check: () => void): Promise<() => Promise<void>> {
  const refId = `outbox:${hash(rowKey(entry))}`;
  const db = getDbClient().drizzle;
  const added: string[] = [];
  const rollback = async () => { await Promise.all(added.map(id => ledger.removeRefById(id, db).catch(() => undefined))); };
  try {
    const files = [...entry.files as Array<{ url?: string; annotationSourceUrl?: string }>,
      ...(entry.prepared as Array<{ url?: string; annotationSourceUrl?: string }> | undefined ?? [])];
    for (const url of new Set(files.flatMap(file => [file.url, file.annotationSourceUrl]))) {
      const blob = url && parseBlobUrl(url);
      if (!blob) continue;
      check();
      if (!await ledger.hasRef({ hash: blob.hash, refKind: 'bot-group-attachment', refId }, db)) {
        await ledger.pinBlob(blob.hash, db); check();
        added.push(await ledger.addRef({ hash: blob.hash, refKind: 'bot-group-attachment', refId, originKind: 'user' }, db));
      }
    }
    check(); return rollback;
  } catch (error) { await rollback(); throw error; }
}
let publisher: ((event: BotGroupOutboxChanged) => void) | undefined;
const storage = createBotGroupOutboxStorage({
  currentOwner: getActiveAppSession, boundaryPending: isAppSessionBoundaryPending,
  ownerRoot: () => ownerScopedUserDataPath('bot-group-outbox'), retain: retainMedia,
  release: async (groupId, clientId) => { await ledger.removeRefs({ refKind: 'bot-group-attachment',
    refId: `outbox:${hash(keyOf(groupId, clientId))}` }, getDbClient().drizzle); },
  publish: event => publisher?.(event),
});
// Session invalidation is announced before commit. Observe after the synchronous commit so a
// real switch is noticed even if the intervening account never opens an outbox window.
onAppSessionInvalidated(() => queueMicrotask(storage.observeOwner));
export function setBotGroupOutboxPublisher(publish: (event: BotGroupOutboxChanged) => void): void { publisher = publish; }
export const accessBotGroupOutbox = storage.access;
export const commandBotGroupOutbox = storage.command;
export const sendCoordinatedBotGroupMessage = storage.send;
