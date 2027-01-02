import {
  COMPACT_RECOVERY_FAILED_MARKER,
  COMPACT_STILL_TOO_LARGE_MARKER,
  isRecoveredRequestBodyTooLargeErrorMessage,
  isRequestBodyTooLargeAfterRecovery,
  isRequestBodyTooLargeErrorMessage,
} from '@cindy/maker-shared/context-overflow-error';
import { createIpcError } from '../../shared/ipc-errors.js';
import { extractPlainText, isHostInternalAssistantMeta } from './agentHandoff.js';
import {
  errorContentToData,
  isBotChatContext,
  isSyntheticUser,
  readPiRequestBodyRejectionError,
  type OverflowSourceMessage,
} from './contextOverflowRollover.js';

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
  rebuildSession(
    onCommitted?: () => Promise<void>,
    beforeMutation?: () => Promise<void>,
    beforeCommit?: () => void,
  ): Promise<boolean>;
  persistCompactRecovery(): Promise<void>;
  onCompactRecovered(sessionId: string): void;
  beforeMutation?: () => Promise<void>;
  beforeDelivery?: () => Promise<void>;
  beforeCommit?: () => void;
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

const liveProviderCheckFailures = new WeakSet<object>();

function isTooLargeInErrorChain(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (isRequestBodyTooLargeErrorMessage(errorTextOf(current))) return true;
    current = current instanceof Error ? current.cause : undefined;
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
  const wrappedBeforeCommit = deps.beforeCommit
    ? () => {
        try {
          deps.beforeCommit!();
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
      if (guardFailed || (typeof err === 'object' && err !== null && liveProviderCheckFailures.has(err))) throw err;
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code === 'SESSION_RUNNING') throw err;
      if (isTooLargeInErrorChain(err)) {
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
    rebuilt = await deps.rebuildSession(persistOnce, wrappedBeforeMutation, wrappedBeforeCommit);
  } catch (err) {
    if (guardFailed || persistFailed) throw err;
    rebuildError = err;
    if (isTooLargeInErrorChain(err)) {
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

export interface OversizedCompanionLiveSession {
  isTurnRunning(): boolean;
  getUsageSnapshot(): { needsRollover?: boolean };
  capabilities: { manualCompact?: { supported?: boolean } };
  compactSession(
    instructions?: string,
    beforeDelivery?: () => Promise<void>,
  ): Promise<{ tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean } | null | undefined>;
}

export interface OversizedCompanionCompactPorts {
  readonly sessionId: string;
  readonly instructions?: string;
  readonly assertCurrent: () => void | Promise<void>;
  readonly readSession: (sessionId: string) => Promise<CompanionRequestTooLargeRecoveryDeps['row'] | null>;
  readonly isExternalSession?: (sessionId: string) => boolean;
  readonly drainPersistQueue: () => Promise<void>;
  readonly listHistory: (sessionId: string) => Promise<OverflowSourceMessage[]>;
  readonly findLatestRebuildMeta: (
    sessionId: string,
  ) => Promise<{ createdAt?: number; rowid?: number; sourceUserClientId?: string | null } | null>;
  readonly findLatestUser: (
    sessionId: string,
  ) => Promise<Pick<OverflowSourceMessage, 'clientId' | 'createdAt' | 'rowid'> | null>;
  readonly getLiveSession: (sessionId: string) => OversizedCompanionLiveSession | null | undefined;
  readonly checkLiveProvider?: (live: OversizedCompanionLiveSession) => Promise<void>;
  readonly rebuildSession: (
    onCommitted?: () => Promise<void>,
    beforeMutation?: () => Promise<void>,
    beforeCommit?: () => void,
  ) => Promise<boolean>;
  readonly markErrorDiagnosticOnly: (
    errorClientId: string,
    diagnosticContent: Record<string, unknown>,
  ) => Promise<void>;
  readonly onCompactRecovered: (sessionId: string) => void;
  readonly beforeMutation?: () => Promise<void>;
  readonly beforeDelivery?: (live?: OversizedCompanionLiveSession) => Promise<void>;
  readonly beforeCommit?: () => void;
  readonly log: CompanionRequestTooLargeRecoveryDeps['log'];
}

export type OversizedCompanionCompactOutcome =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly result: { tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean };
    };

export function isEligibleOversizedCompanionSessionRow(
  row: CompanionRequestTooLargeRecoveryDeps['row'] | null | undefined,
): row is CompanionRequestTooLargeRecoveryDeps['row'] {
  return Boolean(
    row &&
      row.status === 'active' &&
      !row.remoteHostId &&
      !row.agentDeviceId &&
      row.agentKind === 'pi' &&
      isBotChatContext(row),
  );
}

export async function tryCompactOversizedCompanionWithPorts(
  ports: OversizedCompanionCompactPorts,
): Promise<OversizedCompanionCompactOutcome> {
  const row = await ports.readSession(ports.sessionId);
  if (!isEligibleOversizedCompanionSessionRow(row) || ports.isExternalSession?.(ports.sessionId)) {
    return { handled: false };
  }
  await ports.assertCurrent();
  await ports.drainPersistQueue();
  await ports.assertCurrent();
  const history = await ports.listHistory(ports.sessionId);
  await ports.assertCurrent();
  const latestRejection = readPiRequestBodyRejectionError(history, undefined, row.providerId, true);
  const errorRow = history.at(-1);
  if (!latestRejection || !errorRow) {
    return { handled: false };
  }
  if (ports.getLiveSession(ports.sessionId)?.isTurnRunning()) {
    throw createIpcError('SESSION_RUNNING', 'Cannot compact while a turn is running');
  }
  const latestRebuildMeta = await ports.findLatestRebuildMeta(ports.sessionId);
  await ports.assertCurrent();
  let liveForDelivery: OversizedCompanionLiveSession | undefined;
  const result = await compactOversizedCompanionSession({
    sessionId: ports.sessionId,
    instructions: ports.instructions,
    row,
    latestError: latestRejection,
    latestRebuildMeta,
    history,
    findLatestUser: async () => {
      await ports.assertCurrent();
      try {
        return await ports.findLatestUser(ports.sessionId);
      } catch (cause) {
        throw createIpcError(
          'PRECONDITION_FAILED',
          `${COMPACT_RECOVERY_FAILED_MARKER} Could not read the request that exceeded the size limit.`,
          { cause },
        );
      } finally {
        await ports.assertCurrent();
      }
    },
    hasLiveSession: () => {
      const live = ports.getLiveSession(ports.sessionId);
      return Boolean(live && !live.getUsageSnapshot().needsRollover);
    },
    tryCompactLive: async (compactInstructions, guardMutation, guardDelivery) => {
      const live = ports.getLiveSession(ports.sessionId);
      if (!live?.capabilities.manualCompact?.supported) return { noop: true };
      if (live.isTurnRunning()) {
        throw createIpcError('SESSION_RUNNING', 'Cannot compact while a turn is running');
      }
      if (ports.checkLiveProvider) {
        try {
          await ports.checkLiveProvider(live);
        } catch (err) {
          const failure = err instanceof Error ? err : new Error(errorTextOf(err));
          liveProviderCheckFailures.add(failure);
          throw failure;
        }
      }
      await guardMutation?.();
      liveForDelivery = live;
      return live.compactSession(compactInstructions, guardDelivery);
    },
    rebuildSession: ports.rebuildSession,
    persistCompactRecovery: async () => {
      await ports.assertCurrent();
      await ports.markErrorDiagnosticOnly(errorRow.clientId, {
        ...(errorContentToData(errorRow.content) as Record<string, unknown>),
        diagnosticOnly: true,
      });
      await ports.assertCurrent();
    },
    onCompactRecovered: ports.onCompactRecovered,
    beforeMutation: async () => {
      await ports.assertCurrent();
      await ports.beforeMutation?.();
      await ports.assertCurrent();
    },
    beforeDelivery: async () => {
      await ports.assertCurrent();
      await ports.beforeDelivery?.(liveForDelivery);
      await ports.assertCurrent();
    },
    beforeCommit: ports.beforeCommit,
    log: ports.log,
  });
  return { handled: true, result };
}
