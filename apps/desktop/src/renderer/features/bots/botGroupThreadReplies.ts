import { z } from 'zod';
import { forgetThreadRecovery, readThreadRecovery, writeThreadRecovery } from '@/lib/threadReplyRecovery';
import { useCallback, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import {
  captureDraftDiscardToken, getDraft, isDraftDiscardTokenCurrent, setBotGroupThreadAttachmentUrls,
  saveDraft, subscribeDraftContent, type ComposerDraftDiscardToken,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { formatBotGroupSelectionQuotes, type BotGroupMemberView, type BotGroupMention, type BotGroupQuoteView } from '../../../shared/botGroupChat';
import type { BotGroupTrackedMention } from './botGroupMentions';
import { botGroupAttachmentSignature, botGroupDraftDoc, toBotGroupAttachmentInputs } from './botGroupAttachments';

export interface BotGroupThreadReplyAttempt {
  text: string;
  draft: string;
  clientId: string;
  quoteMessageId?: string;
  attachmentSignature: string;
  files: readonly AttachedFile[];
  prepared?: readonly AttachedFile[];
  mentions: BotGroupMention;
  roster: readonly BotGroupMemberView[];
  tracked: readonly BotGroupTrackedMention[];
  sending: boolean;
  errorKey?: string;
}

const recovery = z.object({
  clientId: z.string().uuid(), draft: z.string().max(8000), alsoSend: z.boolean(),
  mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()).max(100) }),
  tracked: z.array(z.object({ botId: z.string(), label: z.string(), start: z.number().int().nonnegative(), replyAuthor: z.literal(true).optional() })),
  quote: z.object({ messageId: z.string(), authorName: z.string(), authorKind: z.enum(['user', 'bot']), excerpt: z.string(),
    attachmentCount: z.number(), attachmentName: z.string().nullable(), sequence: z.number().nullable(), originalDeleted: z.boolean().optional() }).nullable(),
  quotes: z.array(z.object({ authorName: z.string(), text: z.string() })),
  files: z.array(z.object({ id: z.string(), name: z.string(), path: z.string(), ext: z.string(), size: z.number(),
    category: z.enum(['image', 'pdf', 'text', 'office', 'file']), mimeType: z.string(), url: z.string().optional(),
    originalName: z.string().optional(), annotated: z.boolean().optional() })),
});

export function rememberThreadReply(scope: string, clientId: string, quote: BotGroupQuoteView | null, alsoSend: boolean) {
  const attempt = getBotGroupThreadReplyAttempt(scope);
  if (!attempt || attempt.clientId !== clientId) return;
  const { draft, mentions, tracked, prepared } = attempt;
  const quotes = getDraft(scope)?.botGroupSelectionQuotes ?? [];
  writeThreadRecovery(scope, { clientId, draft, mentions, tracked, quote, alsoSend, quotes,
    files: toBotGroupAttachmentInputs(prepared ?? []) });
}

export function recoverThreadReply(scope: string, roster: readonly BotGroupMemberView[]) {
  if (getBotGroupThreadReplyAttempt(scope) || getDraft(scope)) return;
  const raw = readThreadRecovery(scope);
  if (!raw) return;
  const parsed = recovery.safeParse(raw);
  if (!parsed.success) return;
  const { clientId, draft, mentions, tracked, files, quote, quotes, alsoSend } = parsed.data;
  saveDraft(scope, { text: draft ? botGroupDraftDoc(draft) : null, attachments: files, botGroupQuote: quote ?? undefined,
    botGroupSelectionQuotes: quotes, botGroupMentions: tracked });
  setBotGroupThreadReplyAttempt(scope, {
    clientId, draft, mentions, tracked, roster, files, prepared: files, quoteMessageId: quote?.messageId,
    text: formatBotGroupSelectionQuotes(quotes, draft.trim()), attachmentSignature: botGroupAttachmentSignature(files),
    sending: false, errorKey: 'newChat.remoteOutbox.deliveryUnconfirmed',
  });
  return { files, alsoSend };
}

interface HeldAttempt {
  token: ComposerDraftDiscardToken;
  value: BotGroupThreadReplyAttempt;
  unsubscribe: () => void;
}
const attempts = new Map<string, HeldAttempt>();
const listeners = new Set<() => void>();
let owner = getDataOwnerGeneration();

function protectMedia(): void {
  const files: AttachedFile[] = [];
  const urls: string[] = [];
  for (const { value } of attempts.values()) {
    for (const file of [...value.files, ...(value.prepared ?? [])]) {
      files.push(file);
      if (file.url) urls.push(file.url);
      if (file.annotationSourceUrl) urls.push(file.annotationSourceUrl);
    }
  }
  setBotGroupThreadAttachmentUrls(urls, files);
}

function ensureOwner(): void {
  if (isDataOwnerGenerationCurrent(owner)) return;
  owner = getDataOwnerGeneration();
  for (const entry of attempts.values()) entry.unsubscribe();
  attempts.clear();
  protectMedia();
}

export function getBotGroupThreadReplyAttempt(scope: string): BotGroupThreadReplyAttempt | undefined {
  ensureOwner();
  return attempts.get(captureDraftDiscardToken(scope).ownerScopedKey)?.value;
}

export function setBotGroupThreadReplyAttempt(scope: string, value: BotGroupThreadReplyAttempt | null): void {
  ensureOwner();
  const token = captureDraftDiscardToken(scope);
  const existing = attempts.get(token.ownerScopedKey);
  if (value) {
    if (existing) existing.value = value;
    else attempts.set(token.ownerScopedKey, {
      token, value,
      unsubscribe: subscribeDraftContent(scope, () => {
        const current = attempts.get(token.ownerScopedKey)?.value;
        if (!isDraftDiscardTokenCurrent(token) || (current && !current.sending
          && current.attachmentSignature !== botGroupAttachmentSignature(getDraft(scope)?.attachments ?? []))) {
          setBotGroupThreadReplyAttempt(scope, null);
        }
      }),
    });
  } else {
    if (existing) forgetThreadRecovery(scope, existing.value.clientId);
    existing?.unsubscribe();
    attempts.delete(token.ownerScopedKey);
  }
  protectMedia();
  for (const listener of listeners) listener();
}

export function updateBotGroupThreadReplyAttempt(
  scope: string, clientId: string, changes: Partial<BotGroupThreadReplyAttempt>,
): void {
  const current = getBotGroupThreadReplyAttempt(scope);
  if (current?.clientId === clientId) setBotGroupThreadReplyAttempt(scope, { ...current, ...changes });
}

export function useBotGroupThreadReplyAttempt(scope: string | null): BotGroupThreadReplyAttempt | undefined {
  const subscribe = useCallback((listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  const snapshot = useCallback(() => scope ? getBotGroupThreadReplyAttempt(scope) : undefined, [scope]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
