import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, readAcpActionRequiredDetails, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { readProviderErrorDetails } from './errorDiagnosisPrompt';
import { parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { isProviderSafetyRefusalError } from '@cindy/maker-shared/error-redaction';
import { pendingSessionInterruptionKind, type SessionInterruptionState } from '@cindy/maker-shared/session-activity';
import { readModelRecoveryAction } from '@cindy/maker-shared/agent-input-projection';
import {
  APP_EXIT_INTERRUPTED_REASON,
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
} from '@cindy/maker-shared/synthetic-trigger';
import {
  messageContentToPreview,
  sortMessagesByCreatedAt,
} from '@cindy/maker-shared/message-normalize';
import type { InputProjection, QueuedRemoteMessage, RemoteMessage, RemoteSession } from '@/session/types';
import {
  describeNonRetryableAgentError,
  hasInputAttachments,
  isTransientRetryableAgentError,
  localizeAgentError,
  localizeTurnOutcomeUnknown,
  requiresAgentErrorConfigurationChange,
  localizeUnclassifiedAgentError,
  unclassifiedAgentErrorI18nKey,
  parseMobileToolLoopErrorDetails,
  type MobileToolLoopErrorDetails,
} from '@/session/agentErrorI18n';

export interface SessionTailErrorBanner {
  kind: 'error-tail';
  clientId: string;
  text: string;
  rawError?: string;
  errorDetails?: string;
  reason?: string | null;
  providerId?: string | null;
  actionRequired?: AcpActionRequiredDetails;
  summaryKey?: string;
  continueKind: 'interrupted' | 'error';
  retryable: boolean;
}

export interface SessionTailInterruptedBanner {
  kind: 'interrupted';
}

export type SessionTailBannerState = SessionTailErrorBanner | SessionTailInterruptedBanner | null;

export interface ResolveSessionTailBannerInput {
  messages: readonly RemoteMessage[];
  session: (SessionInterruptionState & Pick<RemoteSession, 'source' | 'providerId'>) | null;
  projection: Pick<InputProjection, 'error' | 'credentialSwitchWait' | 'autoResumePending'>;
  isSessionStreaming: boolean;
  continuationInFlight: boolean;
  sessionMetadataSyncedForConnection: boolean;
  interruptAcked: boolean;
  hiddenErrorClientIds: ReadonlySet<string>;
}

export function isSessionTailContinuationSuppressed(
  input: Pick<ResolveSessionTailBannerInput, 'projection' | 'isSessionStreaming' | 'continuationInFlight'>,
): boolean {
  return Boolean(
    input.projection.error
      || input.projection.credentialSwitchWait
      || input.projection.autoResumePending?.reason === 'codex_reconnect_stalled'
      || readModelRecoveryAction(input.projection.autoResumePending?.recoveryAction)
      || input.isSessionStreaming
      || input.continuationInFlight,
  );
}

export function isContinuationQueueItem(item: Pick<QueuedRemoteMessage, 'text'>): boolean {
  return item.text === CONTINUE_AFTER_APP_EXIT_PROMPT || item.text === CONTINUE_AFTER_ERROR_PROMPT;
}

export function resolveSessionTailBanner(input: ResolveSessionTailBannerInput): SessionTailBannerState {
  if (isSessionTailContinuationSuppressed(input)) return null;

  const tail = findErrorTailMessage(input.messages);
  if (tail && !input.hiddenErrorClientIds.has(tail.clientId)) {
    const errorProviderId = tail.providerId ?? input.session?.providerId ?? null;
    const isPolicyRefusal = tail.reason === ACP_POLICY_REFUSAL_REASON;
    const isSafetyRefusal = isProviderSafetyRefusalError(tail.text, tail.reason ?? undefined);
    const nonRetryableGuidance = describeNonRetryableAgentError(tail.text, tail.reason);
    const retryable = tail.reason === ACP_ACTION_REQUIRED_REASON
      || (!isPolicyRefusal && !isSafetyRefusal && nonRetryableGuidance === null && !requiresAgentErrorConfigurationChange(tail.text));
    const agentErrorGuidance = localizeAgentError(
      tail.reason,
      tail.toolLoop,
      tail.text,
      tail.outputLimit,
      tail.reconnectHandoff,
      { providerId: errorProviderId, retry: retryable, actionRequired: tail.actionRequired },
    );
    return {
      kind: 'error-tail',
      clientId: tail.clientId,
      text: localizeTurnOutcomeUnknown(tail.reason, hasFailedInputAttachments(input.messages)) ?? nonRetryableGuidance ?? agentErrorGuidance ?? localizeUnclassifiedAgentError(tail.text, input.session?.source),
      rawError: tail.text,
      errorDetails: tail.errorDetails,
      reason: tail.reason,
      ...(tail.actionRequired ? { actionRequired: tail.actionRequired } : {}),
      ...(errorProviderId ? { providerId: errorProviderId } : {}),
      ...(!nonRetryableGuidance && !agentErrorGuidance ? { summaryKey: unclassifiedAgentErrorI18nKey(tail.text, input.session?.source) } : {}),
      continueKind: tail.reason === APP_EXIT_INTERRUPTED_REASON ? 'interrupted' : 'error',
      retryable,
    };
  }
  if (tail) return null;

  if (!input.sessionMetadataSyncedForConnection) return null;
  if (input.interruptAcked || !input.session) return null;
  return pendingSessionInterruptionKind(input.session) === 'interrupted' ? { kind: 'interrupted' } : null;
}

interface ErrorTailMessage {
  errorDetails?: string;
  clientId: string;
  text: string;
  reason: string | null;
  providerId: string | null;
  toolLoop: MobileToolLoopErrorDetails | null;
  outputLimit: OutputLimitDetails | null;
  actionRequired?: AcpActionRequiredDetails;
  reconnectHandoff?: unknown;
}

export function findErrorTailClientId(messages: readonly RemoteMessage[]): string | null {
  return findErrorTailMessage(messages)?.clientId ?? null;
}

function hasFailedInputAttachments(messages: readonly RemoteMessage[]): boolean {
  const input = sortMessagesByCreatedAt(messages).findLast((message) => message.role === 'user');
  return hasInputAttachments(input && parseRecord(input.content));
}

function findErrorTailMessage(messages: readonly RemoteMessage[]): ErrorTailMessage | null {
  const tail = findLastErrorBoundary(messages);
  return tail && !tail.dismissed ? tail.row : null;
}

export function findRetryableDismissedErrorTailClientId(
  messages: readonly RemoteMessage[],
  locallyDismissed: ReadonlySet<string>,
): string | null {
  const tail = findLastErrorBoundary(messages);
  if (!tail || !(tail.dismissed || locallyDismissed.has(tail.row.clientId))) return null;
  if (tail.row.reason === APP_EXIT_INTERRUPTED_REASON) return null;
  if (describeNonRetryableAgentError(tail.row.text, tail.row.reason) !== null) return null;
  return isTransientRetryableAgentError(tail.row.text, tail.row.reason) ? tail.row.clientId : null;
}

function findLastErrorBoundary(
  messages: readonly RemoteMessage[],
): { row: ErrorTailMessage; dismissed: boolean } | null {
  const sorted = sortMessagesByCreatedAt(messages);
  for (let index = sorted.length - 1; index >= 0; index--) {
    const message = sorted[index];
    if (message.clientId?.startsWith('mobile-system-')) continue;
    if (message.role !== 'error') return null;
    const content = parseRecord(message.content);
    const rawText = typeof content?.message === 'string'
      ? content.message
      : messageContentToPreview(message.content);
    return {
      dismissed: content?.dismissed === true,
      row: {
        clientId: message.clientId,
        text: rawText,
        errorDetails: readProviderErrorDetails(content?.sdkError),
        reason: typeof content?.reason === 'string' ? content.reason : null,
        providerId:
          (typeof content?.providerId === 'string' && content.providerId.trim()) ||
          (typeof message.agentMeta?.errorProviderId === 'string' && message.agentMeta.errorProviderId.trim()) ||
          null,
        ...(content?.reason === ACP_ACTION_REQUIRED_REASON
          ? { actionRequired: readAcpActionRequiredDetails(content.actionRequired) } : {}),
        toolLoop: parseMobileToolLoopErrorDetails(content?.toolLoop),
        reconnectHandoff: content?.reconnectHandoff,
        outputLimit: parseOutputLimitDetails(content?.outputLimit) ?? null,
      },
    };
  }
  return null;
}

function parseRecord(content: unknown): Record<string, unknown> | null {
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    return content as Record<string, unknown>;
  }
  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
    }
  }
  return null;
}
