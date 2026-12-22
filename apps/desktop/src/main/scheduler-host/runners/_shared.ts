import { eq } from 'drizzle-orm';

import { isTerminalAgentErrorEvent } from '@cindy/maker-core';
import type { Session, AgentEvent } from '@cindy/maker-core';
import type { Logger } from '@cindy/maker-scheduler';

import { sessions as sessionsTable } from '../../localDb/schema';
import type { SchedulerDrizzleDb } from '../storage.desktop';

export interface BackfillSessionMetaPatch {
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  model?: string;
  providerId?: string;
  workspaceKind?: 'project' | 'dialogue';
  source?: 'scheduler' | 'learn';
  permissionMode?: string | null;
}

export async function backfillSessionMeta(
  db: SchedulerDrizzleDb,
  sessionId: string,
  meta: BackfillSessionMetaPatch,
  logger: Logger,
): Promise<void> {
  try {
    const patch: Record<string, unknown> = {
      updatedAt: Date.now(),
    };
    if (meta.permissionMode !== null) patch.permissionMode = meta.permissionMode ?? 'bypassPermissions';
    if (meta.effort) patch.effort = meta.effort;
    if (meta.fastMode !== undefined) patch.fastMode = meta.fastMode;
    if (meta.model) patch.model = meta.model;
    if (meta.providerId) patch.providerId = meta.providerId;
    if (meta.workspaceKind) patch.workspaceKind = meta.workspaceKind;
    if (meta.source) patch.source = meta.source;
    await db.update(sessionsTable).set(patch).where(eq(sessionsTable.id, sessionId));
  } catch (err) {
    logger.warn?.(
      '[runner] backfill sessions metadata failed (non-fatal)',
      err,
    );
  }
}

export interface RunOneTurnResult {
  assistantText: string;
  error?: string;
  timedOut?: boolean;
}

export async function runOneTurn(
  session: Session,
  timeoutMs: number,
  logger: Logger,
): Promise<RunOneTurnResult> {
  let assistantText = '';
  let timedOut = false;

  try {
    await new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        timedOut = true;
        off();
        try {
          void session.abort();
        } catch (err) {
          logger.warn?.('[runner] session.abort() on timeout failed', err);
        }
        reject(new Error(`timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      const off = session.onEvent((ev: AgentEvent) => {
        if (ev.type === 'text') {
          const data = ev.data as { text?: string; isFinal?: boolean } | null;
          if (data && typeof data.text === 'string') {
            if (data.isFinal) assistantText = data.text;
            else assistantText += data.text;
          }
          return;
        }
        if (ev.type === 'done') {
          clearTimeout(timeoutId);
          off();
          resolve();
        } else if (isTerminalAgentErrorEvent(ev)) {
          clearTimeout(timeoutId);
          off();
          const errData = ev.data as { message?: unknown } | null;
          reject(new Error(errData?.message ? String(errData.message) : 'agent error'));
        }
      });
    });
    return { assistantText };
  } catch (err) {
    return {
      assistantText,
      error: err instanceof Error ? err.message : String(err),
      timedOut,
    };
  }
}
