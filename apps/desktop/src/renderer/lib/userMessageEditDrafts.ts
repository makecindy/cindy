import {
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { registerUnsentWork } from '@/lib/unsentWork';

const drafts = createOwnerScopedLruCache<string, string>();
registerUnsentWork('message-edit', () => !drafts.isEmpty());

const sessionPrefix = (sessionId: string): string => `${sessionId}\u0000`;
const draftKey = (sessionId: string, clientId: string): string =>
  `${sessionPrefix(sessionId)}${clientId}`;

export function readUserMessageEditDraft(sessionId: string, clientId: string): string | undefined {
  return drafts.get(draftKey(sessionId, clientId));
}

export function writeUserMessageEditDraft(
  sessionId: string,
  clientId: string,
  text: string | null,
  owner: DataOwnerGeneration,
): void {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const key = draftKey(sessionId, clientId);
  if (text === null) drafts.delete(key, owner);
  else drafts.set(key, text, owner);
}

export function clearUserMessageEditDrafts(sessionId: string, clientIds?: Iterable<string>): void {
  if (clientIds) {
    for (const clientId of clientIds) drafts.delete(draftKey(sessionId, clientId));
    return;
  }
  const prefix = sessionPrefix(sessionId);
  drafts.deleteWhere((key) => key.startsWith(prefix));
}
