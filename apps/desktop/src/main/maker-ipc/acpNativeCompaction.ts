/**
 * Manual compaction of a plugin engine (ACP) task in the engine's own session.
 *
 * An agent that advertises its own `/compact` (`available_commands_update`, for example
 * `agy acp`) compacts with it in the same native session, keeping its conversation and prompt
 * cache (AcpSession.compactSession). Everything else returns null and the caller keeps the
 * handoff rebuild it always had (register.ts compactAcpSessionFromHost): a task on another
 * computer or SSH, a missing, archived or busy task (its errors come from that path), a task
 * whose native conversation is not the one to compact (a pending handoff, no native session),
 * a native session that cannot be restored, and an agent without `/compact`.
 *
 * The context ring, `/compact` typed in the task and Agent control_session all reach this
 * through compactSessionFromHost, under the task's send lock.
 */
import type { ManualCompactResult } from '@cindy/maker-core';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface AcpCompactionRow {
  status: string;
  remoteHostId: string | null;
  agentDeviceId: string | null;
  sdkSessionId: string | null;
  /** Context the engine last reported for the task (saved from its usage updates). */
  contextTokens: number | null;
}

export interface AcpCompactableSession {
  agentKind: string;
  isTurnRunning(): boolean;
  compactSession(instructions?: string, beforeDispatch?: () => Promise<void>): Promise<ManualCompactResult>;
}

export interface AcpNativeCompactionDeps {
  readRow(sessionId: string): Promise<AcpCompactionRow | undefined>;
  getLive(sessionId: string): AcpCompactableSession | undefined;
  /** A handoff waits for the next send: the native conversation does not hold the task yet. */
  hasPendingHandoff(sessionId: string): Promise<boolean>;
  /** Returns the live session or restores the persisted one without a model turn. */
  restore(sessionId: string): Promise<AcpCompactableSession | null>;
  /** Closes a session `restore` started for this action; a no-op for one that was live. */
  release(sessionId: string): Promise<void>;
  log: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

function isManualCompactUnsupported(error: unknown): boolean {
  return error instanceof Error && error.name === 'NotSupportedError'
    && (error as { capability?: unknown }).capability === 'manualCompact';
}

export async function compactAcpSessionNatively(
  sessionId: string,
  instructions: string | undefined,
  hooks: { beforeMutation?: () => Promise<void>; beforeDelivery?: () => Promise<void> },
  deps: AcpNativeCompactionDeps,
): Promise<{ result: ManualCompactResult } | null> {
  const row = await deps.readRow(sessionId);
  if (!row || row.status !== 'active' || row.remoteHostId || row.agentDeviceId) return null;
  const live = deps.getLive(sessionId);
  if (live?.isTurnRunning()) return null;
  if (await deps.hasPendingHandoff(sessionId)) return null;
  if (!live && (!row.sdkSessionId || row.sdkSessionId === '<pending>')) return null;

  let session: AcpCompactableSession | null;
  try {
    session = await deps.restore(sessionId);
  } catch (error) {
    deps.log.warn('plugin engine compaction: native session not restored; rebuilding from the handoff', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    await deps.release(sessionId);
    return null;
  }
  try {
    if (session?.agentKind !== 'acp') return null;
    await hooks.beforeMutation?.();
    let result: ManualCompactResult;
    try {
      result = await session.compactSession(instructions, hooks.beforeDelivery);
    } catch (error) {
      if (isManualCompactUnsupported(error)) return null;
      if ((error as { code?: unknown } | null)?.code === 'UNSUPPORTED_CAPABILITY') {
        throwIpcError('UNSUPPORTED_CAPABILITY', (error as Error).message);
      }
      throw error;
    }
    deps.log.info('plugin engine compacted in its own session', { sessionId, ...result });
    // After a resume the engine may not have reported usage yet; its last report is on the task.
    const savedBefore = row.contextTokens && row.contextTokens > 0 ? row.contextTokens : undefined;
    return { result: !result.noop && result.tokensBefore === undefined && savedBefore !== undefined
      ? { ...result, tokensBefore: savedBefore }
      : result };
  } finally {
    await deps.release(sessionId);
  }
}
