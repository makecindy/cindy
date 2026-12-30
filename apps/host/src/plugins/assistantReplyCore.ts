import { and, eq, isNull } from 'drizzle-orm';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { buildAssistantRenderCard } from '../../../desktop/src/main/cindy-brain/assistantRenderCard.js';
import { hasEnabledAssistantReplyHook, runAssistantReplyHook } from '../../../desktop/src/main/cindy-brain/assistantReplyHook.js';
import type { GhostCardRow } from '../../../desktop/src/main/cindy-brain/cardService.js';
import type { createRuntimePluginHost } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { withGhostAssistantHookModel } from '../../../desktop/src/main/cindy-brain/subscriptionGateway.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { messages } from '../../../desktop/src/main/localDb/schema.js';
import type { Logger } from '../../../desktop/src/main/logger.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';

export const HOST_ASSISTANT_REPLY_NOTES = {
  source: 'The turn executor reports each finished reply once, after the reply itself is saved. Nothing scans saved replies, so a restart never asks a plugin about an old one.',
  rules: 'Which plugins and tasks qualify, how long a plugin may take and what counts as a usable answer are decided by the same hook runner and gateway the desktop uses.',
  writes: 'The delivery signal of the moment the reply finished stays with it. A pause, an account change or a shutdown aborts that signal for good, so a late answer is dropped even when the Host is writable again.',
  maintenance: 'A reply being checked counts as running plugin work, so an update waits for it or is put off. Plugin requests made while the Host winds down are refused by the shared rule, but an answer that had already arrived is still saved.',
  deletion: 'Deleting a task purges its messages in the same database statement, so a reply that is gone or was undone is simply not found and the answer is dropped.',
  undo: 'An undo can land after that lookup. The write itself therefore skips an undone reply, so neither the text nor a card changes and no window is told.',
  notices: 'The processing mark is cleared for the same account even while the profile is paused, otherwise open windows would keep showing it.',
};

export interface FinishedAssistantReply {
  sessionId: string;
  clientId: string;
  text: string;
  model?: string;
  save(content: string, guard: { isCurrent(): boolean; assertCommit(): void }): Promise<unknown>;
}

export function createHostAssistantReplies(ports: {
  taskPlugins: Pick<ReturnType<typeof createRuntimePluginHost>, 'getGhostSubscriptionGateway' | 'isGhostEligibleSession'>;
  plugins(): InstalledGhost[];
  deliverySignal(): AbortSignal;
  assertWritable(): void;
  saveCard(row: GhostCardRow & { sessionId: string }): Promise<boolean>;
  publish(channel: string, payload: unknown, ownerStamp: DataOwnerPushStamp): void;
  track<T>(job: Promise<T>): Promise<T>;
  log: Pick<Logger, 'warn'>;
}) {
  const { taskPlugins, publish, log } = ports;

  async function assertReplyExists(sessionId: string, clientId: string): Promise<void> {
    const [row] = await getDbClient().drizzle.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), isNull(messages.rewindAt))).limit(1);
    if (!row) throw new Error('PLUGIN_REPLY_NOT_FOUND');
  }

  return function replyFinished({ sessionId, clientId, text, model, save }: FinishedAssistantReply): void {
    const owner = getActiveDataOwnerPushStamp();
    const signal = ports.deliverySignal();
    if (!owner || signal.aborted) return;
    const isCurrent = () => !isAppSessionBoundaryPending() && matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp());
    const assertWritable = () => {
      if (signal.aborted) throw new Error('PLUGIN_REPLY_WRITE_BLOCKED');
      ports.assertWritable();
    };
    const canWrite = () => {
      try { assertWritable(); return true; } catch { return false; }
    };
    void ports.track(withGhostAssistantHookModel(Promise.resolve(model || 'unknown'), () => runAssistantReplyHook({
      isCurrent, log,
      ownerScope: activeOwnerScopeKey,
      hasHook: () => hasEnabledAssistantReplyHook(ports.plugins()),
      isEligible: async id => (await taskPlugins.isGhostEligibleSession(id)).outcome === 'eligible',
      async screen(id, reply) {
        const result = await taskPlugins.getGhostSubscriptionGateway().screenAssistantMessage({ sessionId: id, text: reply }, owner);
        return canWrite() ? result : { action: 'allow' };
      },
      async persistRewrite(_id, _messageId, content) {
        if (!await save(content, { isCurrent: canWrite, assertCommit: assertWritable })) throw new Error('PLUGIN_REPLY_NOT_FOUND');
      },
      async applyRenderCard(id, messageId, card) {
        const built = buildAssistantRenderCard(id, messageId, card);
        if (!built.ok) {
          log.warn('ghost assistant render card rejected by sanitizer', { sessionId: id, reason: built.reason });
          return;
        }
        await assertReplyExists(id, messageId);
        assertWritable();
        if (!await ports.saveCard(built.row)) throw new Error('PLUGIN_REPLY_NOT_FOUND');
        publish('ghosts:card-updated', built.update, owner);
      },
      broadcastRewritten: payload => publish('ghosts:assistant-message-rewritten', payload, owner),
      setPending: (id, messageId, pending) => publish('ghosts:assistant-message-pending', { sessionId: id, clientId: messageId, pending }, owner),
    }, sessionId, clientId, text)));
  };
}
