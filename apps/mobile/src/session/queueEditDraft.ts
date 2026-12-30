import type { MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { composerDocumentProjectedText, textComposerDocument, type ComposerDocument } from './composerDocument';
import type { MobilePendingSendItem } from './pendingSendItems';
import type { InputProjection, QueuedRemoteMessage } from './types';

interface QueueEditDraft {
  clientId: string;
  text: string;
  persistedContent: string;
  draft: string;
}

export interface QueueEditDraftTarget {
  matches(item: QueuedRemoteMessage | undefined): boolean;
  suspend(document: ComposerDocument): void;
}

const drafts = new WeakMap<MobileAuthOwnerGeneration, Map<string, QueueEditDraft>>();
const maxDraftsPerOwner = 20;

function plainText(document: ComposerDocument) {
  return document.nodes.every(node => node.type === 'text' && !node.slashCommand);
}

function matches(base: Omit<QueueEditDraft, 'draft'>, item: QueuedRemoteMessage | undefined) {
  return item?.clientId === base.clientId && item.text === base.text
    && item.persistedContent === base.persistedContent && !item.files?.length;
}

export function createQueueEditDraftScope(owner: MobileAuthOwnerGeneration, deviceId: string, sessionId: string) {
  const key = JSON.stringify([deviceId, sessionId]);
  return {
    begin(item: QueuedRemoteMessage, document: ComposerDocument): QueueEditDraftTarget | undefined {
      drafts.get(owner)?.delete(key);
      if (item.files?.length || !plainText(document)) return;
      const { clientId, text, persistedContent } = item;
      const base = { clientId, text, persistedContent };
      return {
        matches: (current: QueuedRemoteMessage | undefined) => matches(base, current),
        suspend(current: ComposerDocument) {
          if (!plainText(current)) return;
          const draft = composerDocumentProjectedText(current);
          if (draft === text) return;
          const entries = drafts.get(owner) ?? new Map<string, QueueEditDraft>();
          entries.set(key, { ...base, draft });
          if (entries.size > maxDraftsPerOwner) entries.delete(entries.keys().next().value!);
          drafts.set(owner, entries);
        },
      };
    },
    take(projection: InputProjection, rows: readonly MobilePendingSendItem[]) {
      const entries = drafts.get(owner);
      const saved = entries?.get(key);
      if (!saved || projection.sessionId !== sessionId) return;
      const item = projection.pendingQueue.find(entry => entry.clientId === saved.clientId);
      if (!item || !matches(saved, item)) {
        entries?.delete(key);
        return;
      }
      if (projection.queueEditLocks.includes(item.clientId)) return;
      entries?.delete(key);
      const row = rows.find(entry => entry.clientId === item.clientId);
      if (row?.phase !== 'queued' || !row.actions || row.actions.edit.disabled) return;
      return { item, document: textComposerDocument(saved.draft) };
    },
  };
}
