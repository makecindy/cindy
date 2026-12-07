/**
 * Host-side memory write (`agent_meta.botLearning`) and memory read (`agent_meta.memoryReads`)
 * receipt tracker and durable message patcher.
 *
 * Mirrors Desktop's `botLearningFeedback.ts` while routing durable writes and broadcasts
 * through the Host's `createHostEventPersistence` queue (`history`).
 */

import type { AgentEvent, Session } from '@cindy/maker-core';
import type { MemoryMcpDeps } from '@cindy/mcps';
import {
  mergeBotLearningReceipts,
  readBotLearningReceipts,
  type BotLearningReceipt,
} from '@cindy/maker-shared/bot-learning';
import {
  mergeMemoryReadReceipts,
  readMemoryReadReceipts,
  redactMemoryReadReceiptsForSharedGuest,
  type MemoryReadReceipt,
} from '@cindy/maker-shared/memory-reads';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { isSharedChannelSession } from '../../../desktop/src/main/im/shared/channelSessionLanes.js';
import { tryGetDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createBotLearningTracker } from '../../../desktop/src/main/maker-ipc/botLearningTracker.js';
import type { AgentMeta } from '../../../desktop/src/renderer/lib/ccAgent.types.js';
import { LOGGER } from './runtime.js';

const log = LOGGER.child('memory-receipts');

export interface HostReceiptPersistence {
  enqueueDurableWrite<T = unknown>(
    label: string,
    fn: (scope: { ownerScopeKey?: string } | null) => Promise<T>,
  ): Promise<T>;
  patchReplyAgentMeta(
    sessionId: string,
    replyId: string,
    patch: Partial<AgentMeta>,
    scope?: { ownerScopeKey?: string } | null,
  ): Promise<boolean>;
}

function turnIdentity(session: Session, generation = session.getTurnGeneration()): string {
  return `${session.instanceId}:${generation}`;
}

function sessionShowsReceipts(source: string | null, botRole: string | null): boolean {
  if (botRole === null) return source !== 'bot';
  return source === 'bot' && (botRole === 'canonical' || botRole === 'history');
}

export function createHostMemoryReceipts(opts?: {
  isSharedSession?: (sessionId: string) => boolean;
}) {
  const tracker = createBotLearningTracker();
  const checkShared = opts?.isSharedSession ?? isSharedChannelSession;

  function makeSavePublisher(sessionId: string, history: HostReceiptPersistence) {
    const owner = activeOwnerScopeKey();
    const db = tryGetDbClient();
    return (replyId: string, receipts: BotLearningReceipt[]) => {
      if (!db || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) return;
      void history.enqueueDurableWrite(`bot-learning:${sessionId}:${replyId}`, async (scope) => {
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || tryGetDbClient() !== db) {
          return;
        }
        const row = await db.queryOne<{ meta: string; source: string | null; botRole: string | null }>(
          `
          SELECT m.agent_meta AS meta, s.source AS source, b.role AS botRole FROM messages m
          JOIN sessions s ON s.id=m.session_id LEFT JOIN bot_session_links b ON b.session_id=s.id
          WHERE m.session_id=? AND m.client_id=? AND m.role='assistant' AND m.rewind_at IS NULL
            AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        `,
          [sessionId, replyId],
        );
        if (!row || !sessionShowsReceipts(row.source ?? null, row.botRole ?? null)) return;
        let meta: Record<string, unknown>;
        try {
          meta = JSON.parse(row.meta || '{}');
        } catch {
          return;
        }
        if (meta.parentUuid || meta.botPrivateReply || meta.botGroupLane) return;
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || tryGetDbClient() !== db) {
          return;
        }
        const botLearning = mergeBotLearningReceipts(
          readBotLearningReceipts(meta.botLearning),
          receipts,
        );
        await history.patchReplyAgentMeta(sessionId, replyId, { botLearning }, scope);
      }).catch(() => log.warn('Could not persist Host learning receipt', { sessionId, replyId }));
    };
  }

  function makeReadPublisher(sessionId: string, history: HostReceiptPersistence) {
    const owner = activeOwnerScopeKey();
    const db = tryGetDbClient();
    return (replyId: string, reads: MemoryReadReceipt[]) => {
      if (!db || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) return;
      void history.enqueueDurableWrite(`bot-learning:${sessionId}:${replyId}`, async (scope) => {
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || tryGetDbClient() !== db) {
          return;
        }
        const row = await db.queryOne<{ meta: string; source: string | null; botRole: string | null }>(
          `
          SELECT m.agent_meta AS meta, s.source AS source, b.role AS botRole FROM messages m
          JOIN sessions s ON s.id=m.session_id LEFT JOIN bot_session_links b ON b.session_id=s.id
          WHERE m.session_id=? AND m.client_id=? AND m.role='assistant' AND m.rewind_at IS NULL
            AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        `,
          [sessionId, replyId],
        );
        if (!row || !sessionShowsReceipts(row.source ?? null, row.botRole ?? null)) return;
        let meta: Record<string, unknown>;
        try {
          meta = JSON.parse(row.meta || '{}');
        } catch {
          return;
        }
        if (meta.parentUuid || meta.botPrivateReply || meta.botGroupLane) return;
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || tryGetDbClient() !== db) {
          return;
        }
        const isShared = checkShared(sessionId);
        const existing = isShared
          ? redactMemoryReadReceiptsForSharedGuest(meta.memoryReads)
          : readMemoryReadReceipts(meta.memoryReads);
        const incoming = isShared
          ? redactMemoryReadReceiptsForSharedGuest(reads)
          : readMemoryReadReceipts(reads);
        const memoryReads = mergeMemoryReadReceipts(existing, incoming);
        if (!memoryReads.length) return;
        await history.patchReplyAgentMeta(sessionId, replyId, { memoryReads }, scope);
      }).catch(() => log.warn('Could not persist Host memory read receipt', { sessionId, replyId }));
    };
  }

  const beginWrite: NonNullable<MemoryMcpDeps['beginWrite']> = (context) => {
    const saved = tracker.capture(context?.sessionId ?? '');
    return (receipt) => saved({ ...receipt, kind: 'memory' });
  };

  const beginRead: NonNullable<MemoryMcpDeps['beginRead']> = (context) =>
    tracker.captureRead(context?.sessionId ?? '');

  function observeTurn(session: Session, generation: number | undefined, history: HostReceiptPersistence) {
    if (session.remoteHostId) return;
    tracker.observe(
      session.id,
      turnIdentity(session, generation),
      makeSavePublisher(session.id, history),
      makeReadPublisher(session.id, history),
    );
  }

  function observeEvent(session: Session, event: AgentEvent, history: HostReceiptPersistence) {
    if (
      session.remoteHostId
      || event.turnScope === 'background'
      || event.agentMeta?.parentUuid
      || (event.type !== 'tool_use' && event.type !== 'tool_result_full')
      || (event.sessionInstanceId !== undefined && event.sessionInstanceId !== session.instanceId)
      || (event.sessionTurnGeneration !== undefined && event.sessionTurnGeneration !== session.getTurnGeneration())
    ) {
      return;
    }
    if (event.type === 'tool_use') observeTurn(session, event.sessionTurnGeneration, history);
    tracker.noteToolEvent(session.id, turnIdentity(session, event.sessionTurnGeneration), event, session.agentKind);
  }

  function sealTurn(session: Session, event: AgentEvent | undefined, replyId: string | undefined) {
    if (session.remoteHostId) return;
    if (event && (event.turnScope === 'background' || event.agentMeta?.parentUuid)) return;
    tracker.seal(session.id, turnIdentity(session, event?.sessionTurnGeneration), replyId);
  }

  return {
    beginWrite,
    beginRead,
    observeTurn,
    observeEvent,
    sealTurn,
  };
}

export type HostMemoryReceipts = ReturnType<typeof createHostMemoryReceipts>;
