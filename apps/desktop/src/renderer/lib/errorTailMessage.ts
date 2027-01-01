import type { Session } from './ccAgent.types';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';
import { providerLimitFromMessage } from '@/utils/quotaError';
import type { ChatMessage } from './makerChatStore';
import type { UsageLimitRecoveryHint } from './usageLimitRecovery';

export function resolvePiGroupLiveUsageLimitRecovery(
  boundFailure: ChatMessage | undefined,
  usageLimitRecovery: UsageLimitRecoveryHint | null,
): UsageLimitRecoveryHint | null {
  if (boundFailure?.role !== 'error' || boundFailure.persistedAgentKind !== 'pi' ||
    boundFailure.errorReason === 'acp-usage-limit' || boundFailure.modelGroupRecoveryStop?.stop !== 'candidates-exhausted' ||
    providerLimitFromMessage(boundFailure.content) !== 'RATE_LIMITED') return usageLimitRecovery;
  const resetAtMs = boundFailure.errorUsageResetAt;
  return typeof resetAtMs === 'number' && resetAtMs > Date.now() ? { resetAtMs } : null;
}

export function findErrorTailMessage(
  messages: readonly ChatMessage[],
  disposedErrorPersistId: string | null = null,
): ChatMessage | null {
  const tail = findLastErrorBoundary(messages);
  return tail &&
    !tail.errorDismissed &&
    tail.clientId !== disposedErrorPersistId
    ? tail
    : null;
}

export function findDismissedErrorTailMessage(
  messages: readonly ChatMessage[],
  disposedErrorPersistId: string | null = null,
): ChatMessage | null {
  const tail = findLastErrorBoundary(messages);
  return tail && (tail.errorDismissed || tail.clientId === disposedErrorPersistId) ? tail : null;
}

function findLastErrorBoundary(messages: readonly ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'assistant' && (
      message.systemCardType === 'agent-switch' ||
      message.systemCardType === 'context-rebuild' ||
      message.systemCardType === 'session-import' ||
      message.systemCardType === 'task-move' ||
      message.systemCardType === 'compact'
    )) continue;
    return message.role === 'error' && !message.diagnosticOnly ? message : null;
  }
  return null;
}

export function isLocalPiExecution(
  session: Pick<Session, 'agentKind' | 'remoteHostId' | 'agentDeviceId'> | undefined,
  deviceLinkDeviceId: string | null | undefined,
): boolean {
  return session?.agentKind === 'pi'
    && deviceLinkDeviceId === null && !session.remoteHostId && !session.agentDeviceId;
}

export function hasSavedPiInterruptedReply(
  messages: readonly ChatMessage[],
  error: ChatMessage | undefined,
): boolean {
  if (!error?.id || error.role !== 'error' || error.persistedAgentKind !== 'pi') return false;
  const interrupted = error.errorReason === UPSTREAM_STREAM_INTERRUPTED_REASON
    || (!error.errorReason && error.content.trim() === 'Stream ended without finish_reason');
  if (!interrupted) return false;

  if (!error.replyToClientId) {
    const errorIndex = messages.findIndex(message => message === error
      || (message.id && message.id === error.id) || message.clientId === error.clientId);
    if (errorIndex >= 0) {
      for (let i = errorIndex + 1; i < messages.length; i += 1) {
        const message = messages[i]!;
        if (message.systemCardType === 'agent-switch' || message.systemCardType === 'task-move') return false;
      }
    }
    for (let i = errorIndex >= 0 ? errorIndex - 1 : messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]!;
      if (message.systemCardType === 'agent-switch' || message.systemCardType === 'task-move'
        || message.systemCardType === 'context-rebuild' || message.systemCardType === 'session-import'
        || message.systemCardType === 'compact' || message.role === 'user' || message.role === 'error') return false;
      if (message.role !== 'assistant' || message.systemCardType || message.parentToolUseId) continue;
      if (!message.id || !message.content.trim()) continue;
      if (message.persistedAgentKind !== 'pi') return false;
      return Boolean(message.turnCompleted === false
        && (message.rowid === undefined || error.rowid === undefined || message.rowid < error.rowid));
    }
    return false;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.systemCardType === 'agent-switch' || message.systemCardType === 'task-move') return false;
    if (message.role !== 'assistant' || message.systemCardType || message.replyToClientId !== error.replyToClientId) continue;
    if (message.persistedAgentKind !== 'pi') return false;
    if (message.id && message.turnCompleted === false && message.content.trim()
      && (message.rowid === undefined || error.rowid === undefined || message.rowid < error.rowid)) return true;
  }
  return false;
}
