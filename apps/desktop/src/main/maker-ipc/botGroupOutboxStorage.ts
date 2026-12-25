import { createHash } from 'node:crypto';
import { getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { parseBlobUrl } from '../cindy-media/blobStore.desktop.js';
import * as ledger from '../cindy-media/ledger.js';
import { retainBotGroupOutboxMedia } from './botGroupOutboxCore.js';
import { createBotGroupOutboxStorage as createCoreStorage } from './botGroupOutboxCore.js';
import { readChatGroupSendReceipt } from './chatGroupSend.js';
import { getDesktopChatServerEndpoint } from './chatServerEndpoint.desktop.js';
import type { BotGroupOutboxChanged, BotGroupOutboxOwner, BotGroupOutboxStoredEntry } from '../../shared/botGroupOutboxStorage.js';

export type { BotGroupOutboxSender } from './botGroupOutboxCore.js';
export type { StorageDependencies } from './botGroupOutboxCore.js';
export { createBotGroupOutboxStorage } from './botGroupOutboxCore.js';

async function retainMedia(entry: BotGroupOutboxStoredEntry, check: () => void): Promise<() => Promise<void>> {
  const db = getDbClient().drizzle;
  return retainBotGroupOutboxMedia(entry, check, {
    hasRef: args => ledger.hasRef({ ...args, refKind: 'bot-group-attachment' }, db),
    pinBlob: hash => ledger.pinBlob(hash, db),
    addRef: args => ledger.addRef({ ...args, refKind: 'bot-group-attachment', originKind: 'user' }, db),
    removeRefById: id => ledger.removeRefById(id, db),
    parseBlobUrl,
  });
}
const keyOf = (groupId: string, clientId: string) => JSON.stringify([groupId, clientId]);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

const storage = createCoreStorage({
  currentOwner: getActiveAppSession,
  boundaryPending: isAppSessionBoundaryPending,
  ownerRoot: () => ownerScopedUserDataPath('bot-group-outbox'),
  retain: retainMedia,
  legacyPolicy: 'adopt',
  readReceipt: (input, assertCurrent) => readChatGroupSendReceipt(getDesktopChatServerEndpoint(), input, assertCurrent),
  release: async (groupId, clientId) => {
    await ledger.removeRefs({ refKind: 'bot-group-attachment', refId: `outbox:${hash(keyOf(groupId, clientId))}` }, getDbClient().drizzle);
  },
  publish: event => publisher?.(event),
});
onAppSessionInvalidated(() => queueMicrotask(storage.observeOwner));
let publisher: ((event: BotGroupOutboxChanged) => void) | undefined;
export function setBotGroupOutboxPublisher(publish: (event: BotGroupOutboxChanged) => void): void { publisher = publish; }
export const accessBotGroupOutbox = storage.access;
export const commandBotGroupOutbox = storage.command;
export const sendCoordinatedBotGroupMessage = storage.send;
