import {
  COMPACT_RECOVERY_FAILED_MARKER,
  COMPACT_STILL_TOO_LARGE_MARKER,
  isRecoveredRequestBodyTooLargeErrorMessage,
  isRequestBodyTooLargeAfterRecovery,
  isRequestBodyTooLargeErrorMessage,
} from '@cindy/maker-shared/context-overflow-error';
import { createIpcError } from '../../shared/ipc-errors.js';
import { extractPlainText, isHostInternalAssistantMeta } from './agentHandoff.js';
import { isSyntheticUser, type OverflowSourceMessage } from './contextOverflowRollover.js';

export { COMPACT_RECOVERY_FAILED_MARKER, COMPACT_STILL_TOO_LARGE_MARKER };

export interface CompanionRequestTooLargeRecoveryDeps {
  sessionId: string;
  instructions?: string;
  row: {
    status: string;
    source?: string | null;
    botRole?: string | null;
    agentKind: string;
    remoteHostId?: string | null;
    agentDeviceId?: string | null;
    providerId?: string | null;
    contextTokens?: number | null;
  };
  latestError: { sdkError?: string; createdAt?: number; rowid?: number } | null;
  latestRebuildMeta?: { createdAt?: number; rowid?: number; sourceUserClientId?: string | null } | null;
  history: OverflowSourceMessage[];
  findLatestUser(): Promise<Pick<OverflowSourceMessage, 'clientId' | 'createdAt' | 'rowid'> | null>;
  hasLiveSession(): boolean;
  tryCompactLive(
    instructions?: string,
    beforeMutation?: () => Promise<void>,
    beforeDelivery?: () => Promise<void>,
  ): Promise<{ tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean } | null | undefined>;
  rebuildSession(onCommitted?: () => Promise<void>): Promise<boolean>;
  persistCompactRecovery(): Promise<void>;
  onCompactRecovered(sessionId: string): void;
  beforeMutation?: () => Promise<void>;
  beforeDelivery?: () => Promise<void>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

function follows(
  message: { createdAt?: number; rowid?: number },
  previous: { createdAt?: number; rowid?: number },
): boolean {
  if (message.createdAt === undefined || previous.createdAt === undefined) return false;
  return message.createdAt > previous.createdAt ||
    (message.createdAt === previous.createdAt && (message.rowid ?? 0) > (previous.rowid ?? 0));
}

function isRecoveryProgress(message: OverflowSourceMessage): boolean {
  const { agentMeta, content } = message;
  if (message.historyOnly || content == null) return false;
  if (message.role === 'tool_result') return true;
  return message.role === 'assistant' &&
    agentMeta?.turnCompleted !== false &&
    agentMeta?.stopReason !== 'error' &&
    agentMeta?.stopReason !== 'aborted' &&
    !isHostInternalAssistantMeta(agentMeta) &&
    !message.clientId.startsWith('collab-entry:') &&
    (typeof content === 'string' ? content : extractPlainText(content)).trim().length > 0;
}

async function isRebuildRejectionWithoutProgress({
  latestError,
  latestRebuildMeta,
  history,
  findLatestUser,
}: CompanionRequestTooLargeRecoveryDeps): Promise<boolean> {
  if (!latestRebuildMeta?.sourceUserClientId || !latestError || !follows(latestError, latestRebuildMeta)) {
    return false;
  }
  const recentRequest = history.findLast(message => message.role === 'user' && !isSyntheticUser(message));
  const request = recentRequest ?? await findLatestUser();
  if (request?.clientId === latestRebuildMeta.sourceUserClientId) {
    return !history.some(message =>
      follows(message, latestRebuildMeta) && follows(latestError, message) && isRecoveryProgress(message));
  }
  if (!recentRequest && (!request || !follows(request, latestRebuildMeta) || !follows(latestError, request))) {
    throw createIpcError(
      'PRECONDITION_FAILED',
      `${COMPACT_RECOVERY_FAILED_MARKER} Could not identify the request that exceeded the size limit.`,
    );
  }
  return false;
}

function errorTextOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? '');
}

export async function compactOversizedCompanionSession(
  deps: CompanionRequestTooLargeRecoveryDeps,
): Promise<{ tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean }> {
  const sdkError = deps.latestError?.sdkError ?? '';
  let sawTooLarge = isRequestBodyTooLargeAfterRecovery(sdkError);

  if (
    (sawTooLarge || isRecoveredRequestBodyTooLargeErrorMessage(sdkError)) &&
    await isRebuildRejectionWithoutProgress(deps)
  ) {
    deps.log.warn('companion 413 recovery blocked: request text still exceeds limit after rebuild', {
      sessionId: deps.sessionId,
    });
    throw createIpcError(
      'PRECONDITION_FAILED',
      `${COMPACT_STILL_TOO_LARGE_MARKER} Request still exceeds the size limit after compaction and rebuild.`,
    );
  }

  let guardFailed = false;
  let persistFailed = false;
  let persisted = false;
  const wrappedBeforeMutation = deps.beforeMutation
    ? async () => {
        try {
          await deps.beforeMutation!();
        } catch (err) {
          guardFailed = true;
          throw err;
        }
      }
    : undefined;
  const wrappedBeforeDelivery = deps.beforeDelivery
    ? async () => {
        try {
          await deps.beforeDelivery!();
        } catch (err) {
          guardFailed = true;
          throw err;
        }
      }
    : undefined;
  const persistOnce = async () => {
    if (persisted) return;
    await wrappedBeforeMutation?.();
    try {
      await deps.persistCompactRecovery();
      persisted = true;
    } catch (err) {
      persistFailed = true;
      throw err;
    }
  };

  await wrappedBeforeMutation?.();

  if (deps.hasLiveSession()) {
    let result: Awaited<ReturnType<CompanionRequestTooLargeRecoveryDeps['tryCompactLive']>>;
    try {
      result = await deps.tryCompactLive(
        deps.instructions,
        wrappedBeforeMutation,
        wrappedBeforeDelivery,
      );
    } catch (err) {
      if (guardFailed) throw err;
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'SESSION_RUNNING') throw err;
      if (isRequestBodyTooLargeErrorMessage(errorTextOf(err))) {
        sawTooLarge = true;
      }
      deps.log.warn('companion 413 native compaction failed; falling back to text handoff rebuild', {
        sessionId: deps.sessionId,
        error: errorTextOf(err),
      });
    }

    if (result) {
      const ineffective = result.noop === true ||
        (typeof result.tokensBefore === 'number' &&
          typeof result.estimatedTokensAfter === 'number' &&
          result.tokensBefore > 0 &&
          result.estimatedTokensAfter >= result.tokensBefore);
      if (!ineffective) {
        await persistOnce();
        deps.onCompactRecovered(deps.sessionId);
        deps.log.info('companion 413 recovered via native compaction', {
          sessionId: deps.sessionId,
        });
        return result;
      }
      deps.log.info('companion 413 native compaction had no effect; falling back to text handoff rebuild', {
        sessionId: deps.sessionId,
        noop: result.noop === true,
      });
    }
  }

  await wrappedBeforeMutation?.();

  let rebuilt = false;
  let rebuildError: unknown;
  try {
    rebuilt = await deps.rebuildSession(persistOnce);
  } catch (err) {
    if (guardFailed || persistFailed) throw err;
    rebuildError = err;
    if (isRequestBodyTooLargeErrorMessage(errorTextOf(err))) {
      sawTooLarge = true;
    }
    deps.log.warn('companion 413 text handoff rebuild failed', {
      sessionId: deps.sessionId,
      error: errorTextOf(err),
    });
  }

  if (rebuilt) {
    if (!persisted) await persistOnce();
    deps.log.info('companion 413 recovered via text handoff rebuild', {
      sessionId: deps.sessionId,
    });
    const beforeTokens =
      typeof deps.row.contextTokens === 'number' && deps.row.contextTokens > 0
        ? deps.row.contextTokens
        : undefined;
    return {
      ...(beforeTokens !== undefined ? { tokensBefore: beforeTokens } : {}),
      estimatedTokensAfter: 0,
    };
  }

  if (sawTooLarge) {
    throw createIpcError(
      'PRECONDITION_FAILED',
      `${COMPACT_STILL_TOO_LARGE_MARKER} Request still exceeds the size limit after compaction and rebuild.`,
      rebuildError !== undefined ? { cause: rebuildError } : undefined,
    );
  }
  throw createIpcError(
    'PRECONDITION_FAILED',
    `${COMPACT_RECOVERY_FAILED_MARKER} Failed to compact or rebuild the companion session.`,
    rebuildError !== undefined ? { cause: rebuildError } : undefined,
  );
}
