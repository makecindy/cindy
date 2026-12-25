import { guardedPrRefsScope, recomputePrRefsForSession, recordPrRefsForMessage } from '../git-context/prRefsStore';
import type { DbClient } from './client/DbClient';
import { createLogger } from '../logger';

const log = createLogger('localDb/messages');

const pendingPrRefWrites = new WeakMap<DbClient, Map<string, Promise<void>>>();

export interface PrRefsMessage {
  id: string;
  sessionId: string;
  role: string;
  content: unknown;
  createdAt: string | number;
}

export interface PrRefsMessageRow {
  id: string;
  sessionId: string;
  clientId: string;
}

export function trackMessagePrRefs(dbClient: DbClient, msg: PrRefsMessage): void {
  const prRefsWrite = recordPrRefsForMessage(msg).catch(() => {
  });
  let pendingPrRefs = pendingPrRefWrites.get(dbClient);
  if (!pendingPrRefs) {
    pendingPrRefs = new Map();
    pendingPrRefWrites.set(dbClient, pendingPrRefs);
  }
  pendingPrRefs.set(msg.id, prRefsWrite);
  void prRefsWrite.then(() => {
    if (pendingPrRefs.get(msg.id) === prRefsWrite) pendingPrRefs.delete(msg.id);
  });
}

export async function reconcileCorrectedMessagePrRefs(
  row: PrRefsMessageRow,
  dbClient: DbClient,
  isCurrent: () => boolean,
): Promise<void> {
  await pendingPrRefWrites.get(dbClient)?.get(row.id);
  try {
    if (isCurrent()) await recomputePrRefsForSession(row.sessionId, { dbClient, isCurrent });
  } catch (error) {
    log.warn('assistant correction PR reference reconciliation failed', {
      sessionId: row.sessionId, clientId: row.clientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function reconcileUpdatedToolResultCards(row: PrRefsMessage, request?: { client: DbClient; guard(): void }): Promise<void> {
  if (request) await recordPrRefsForMessage(row, guardedPrRefsScope(request.client, request.guard));
  else await recordPrRefsForMessage(row);
}

export async function reconcileUpdatedMessagePrRefs(
  dbClient: DbClient,
  sessionId: string,
  rowId: string,
  isCurrent: () => boolean,
  guard?: () => void,
): Promise<void> {
  await pendingPrRefWrites.get(dbClient)?.get(rowId);
  guard?.();
  if (isCurrent()) await recomputePrRefsForSession(sessionId, guard ? guardedPrRefsScope(dbClient, guard) : { dbClient, isCurrent });
}
