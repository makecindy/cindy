import { createId } from '@paralleldrive/cuid2';

import type { IMAttachment } from '@cindy/im';

import type { createMessage, patchMessageAgentMeta, broadcastMessageAgentMetaUpdate } from '../localDb/ipc/messages';
import type { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop';
import type { ImMessageSource } from '../../shared/imMessageSource';
import type { AutoResumeInfo } from '../../shared/agentInputQueue';
import { isValidJsonString } from '../../shared/messageContentShape.js';
import { createLogger } from '../logger';

const log = createLogger('im:msg-persist');

export function createImUserMessagePersistence(ports: {
  rejected?(sessionId: string, clientId: string): boolean;
  createMessage(...args: Parameters<typeof createMessage>): Promise<unknown>;
  patchMessageAgentMeta: typeof patchMessageAgentMeta;
  broadcastMessageAgentMetaUpdate: typeof broadcastMessageAgentMetaUpdate;
  enqueueDurableWrite<T>(sessionId: string, ...args: Parameters<typeof enqueueDurableWrite<T>>): Promise<T>;
}) {
  const { createMessage, patchMessageAgentMeta, broadcastMessageAgentMetaUpdate, enqueueDurableWrite } = ports;
  return async function persistUserMessage(args: {
    sessionId: string;
    text: string;
    attachments?: readonly IMAttachment[];
    source?: ImMessageSource;
    autoResume?: boolean;
    autoReviewOwnerTurn?: boolean;
    autoResumeInfo?: AutoResumeInfo;
    existingClientId?: string;
    inputClientId?: string;
    acceptInboxInput?: boolean;
    claimIsNew?: boolean;
  }): Promise<{ clientId: string } | null> {
    const { sessionId, text, attachments = [] } = args;
    const clientId = args.existingClientId ?? args.inputClientId ?? createId();
    const content = buildPersistedUserContent(text, attachments);
    const ownerReviewMeta =
      args.autoReviewOwnerTurn === true && !args.autoResume
        ? { autoReviewUserText: text, delivery: 'turn' as const }
        : null;

    try {
      if (args.existingClientId && ports.rejected?.(sessionId, clientId)) return null;
      if (args.existingClientId && !args.claimIsNew) {
        if (args.source || ownerReviewMeta) {
          return await enqueueDurableWrite(sessionId, 'im-context-snapshot', async (ownerScope) => {
            const patched = await patchMessageAgentMeta(sessionId, clientId, {
              ...(args.source ? { imSource: args.source } : {}),
              ...(ownerReviewMeta ?? {}),
            });
            if (!patched) return null;
            await broadcastMessageAgentMetaUpdate(sessionId, clientId, ownerScope);
            return { clientId };
          });
        }
        return { clientId };
      }
      const agentMeta =
        args.source || args.autoResume || args.autoResumeInfo || ownerReviewMeta
          ? {
              ...(args.source ? { imSource: args.source } : {}),
              ...(args.autoResume ? { autoResume: true } : {}),
              ...(args.autoResumeInfo ? { autoResumeInfo: args.autoResumeInfo } : {}),
              ...(ownerReviewMeta ?? {}),
            }
          : undefined;
      await createMessage(sessionId, {
        clientId,
        role: 'user',
        content,
        ...(agentMeta ? { agentMeta } : {}),
      }, ...(args.acceptInboxInput ? [{ acceptInboxInput: true }] as const : [] as const));
      return args.claimIsNew && ports.rejected?.(sessionId, clientId) ? null : { clientId };
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'OWNER_SCOPE_SUPERSEDED') {
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`persistUserMessage failed (non-fatal) sessionId=...${sessionId.slice(-8)}: ${msg}`);
      return args.existingClientId && !args.claimIsNew ? { clientId } : null;
    }
  };
}

export function buildPersistedUserContent(
  text: string,
  attachments: readonly IMAttachment[],
): unknown {
  if (attachments.length === 0) {
    return isValidJsonString(text) ? { text } : text;
  }
  return {
    text,
    images: attachments
      .filter((att) => att.kind === 'image')
      .map((att) => ({
        originalName: att.originalName,
        mimeType: att.mimeType,
        ...(att.url ? { url: att.url } : {}),
      })),
    files: attachments
      .filter((att) => att.kind === 'file')
      .map((att) => ({
        name: att.originalName,
        path: att.absPath,
        ...(att.url ? { url: att.url } : {}),
      })),
  };
}
