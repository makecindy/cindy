import type { ManualCompactResult } from '@cindy/maker-core';
import { throwIpcError } from '../utils/ipcValidate.js';

export class NativeSessionUnrecoverableError extends Error {
  constructor(readonly sdkSessionId: string, options?: ErrorOptions) {
    super('The native session cannot be recovered', options);
  }
}

export interface AcpCompactionRow {
  status: string;
  remoteHostId: string | null;
  agentDeviceId: string | null;
  sdkSessionId: string | null;
  contextTokens: number | null;
}

export interface AcpCompactableSession {
  agentKind: string;
  isTurnRunning(): boolean;
  compactSession(instructions?: string, beforeDispatch?: () => Promise<void>): Promise<ManualCompactResult>;
}

export interface AcpNativeCompactionDeps {
  restorePolicy?: 'host';
  readRow(sessionId: string): Promise<AcpCompactionRow | undefined>;
  getLive(sessionId: string): AcpCompactableSession | undefined;
  hasPendingHandoff(sessionId: string): Promise<boolean>;
  restore(sessionId: string): Promise<AcpCompactableSession | null>;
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
  if (!row || row.status !== 'active' || row.remoteHostId || row.agentDeviceId) {
    if (deps.restorePolicy === 'host') throwIpcError(row ? 'PRECONDITION_FAILED' : 'NOT_FOUND', 'Task unavailable for local compaction');
    return null;
  }
  const live = deps.getLive(sessionId);
  if (live?.isTurnRunning()) {
    if (deps.restorePolicy === 'host') throwIpcError('PRECONDITION_FAILED', 'Task is running');
    return null;
  }
  if (await deps.hasPendingHandoff(sessionId)) return null;
  if (!live && (!row.sdkSessionId || row.sdkSessionId === '<pending>')) return null;

  let session: AcpCompactableSession | null;
  try {
    session = await deps.restore(sessionId);
  } catch (error) {
    if (deps.restorePolicy === 'host' && !(error instanceof NativeSessionUnrecoverableError &&
        error.sdkSessionId === row.sdkSessionId)) {
      try { await deps.release(sessionId); } finally { throw error; }
    }
    deps.log.warn('plugin engine compaction: native session not restored; rebuilding from the handoff', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    await deps.release(sessionId);
    return null;
  }
  try {
    if (deps.restorePolicy === 'host' && session?.agentKind !== 'acp') {
      throwIpcError('PRECONDITION_FAILED', 'The native session restore result is unknown');
    }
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
    const savedBefore = row.contextTokens && row.contextTokens > 0 ? row.contextTokens : undefined;
    return { result: !result.noop && result.tokensBefore === undefined && savedBefore !== undefined
      ? { ...result, tokensBefore: savedBefore }
      : result };
  } finally {
    await deps.release(sessionId);
  }
}
