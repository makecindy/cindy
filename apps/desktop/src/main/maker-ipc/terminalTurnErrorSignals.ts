import { ACP_ACTION_REQUIRED_REASON, isProviderSafetyRefusalError, readAcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { hasPiStructuredUsageResetAt, type AgentEvent } from '@cindy/maker-core';
import { parseOutputLimitDetails } from '@cindy/maker-shared';
import { parseAgentInputToolLoopDetails, type ReconnectHandoff } from '../../shared/agentInputQueue.js';
import type { ModelGroupRecoveryStop } from '../../shared/modelGroupRecoveryStop.js';
import { hasReported429StatusPrefix, isBillingDepletionError } from '../../shared/usageLimitRecovery.js';
import { classifyStreamedProviderError } from '../../shared/providerErrors.js';

const recoveryStops = new WeakMap<object, {
  stop?: ModelGroupRecoveryStop;
  piRetry?: { sessionId: string; at: number };
  retryAtMatched?: boolean;
}>();

export function retainRecoveryStop(data: object, deferred: object): void {
  const recovery = recoveryStops.get(data);
  if (recovery) recoveryStops.set(deferred, recovery);
}

export function piRetryHintForFailure(data: object, sessionId: string): object | undefined {
  const retry = recoveryStops.get(data)?.piRetry;
  if (retry?.sessionId === sessionId && retry.at > Date.now()) return retry;
}

export function recordRecoveryStop(data: object, stop: ModelGroupRecoveryStop, retryHint?: object): void {
  const recovery = recoveryStops.get(data);
  if (recovery) {
    recovery.stop = stop;
    recovery.retryAtMatched = retryHint !== undefined && retryHint === recovery.piRetry;
  } else {
    recoveryStops.set(data, { stop });
  }
}

export function recoveryStopForError(data: object): ModelGroupRecoveryStop | undefined {
  return recoveryStops.get(data)?.stop;
}

export function modelGroupRetryAtForError(data: object, sessionId: string): number | undefined {
  const recovery = recoveryStops.get(data);
  if (recovery?.stop?.stop !== 'candidates-exhausted' || !recovery.retryAtMatched) return;
  const retry = recovery.piRetry;
  if (retry?.sessionId === sessionId && retry.at > Date.now()) return retry.at;
}

function piCoolingDeadline(data: { message?: unknown; errorStatus?: unknown; usageResetAt?: unknown; reason?: unknown }): number | undefined {
  const message = typeof data.message === 'string' ? data.message : '';
  if (isBillingDepletionError(data) || isProviderSafetyRefusalError(message, data.reason)) return;
  const structured = typeof data.usageResetAt === 'number' ? data.usageResetAt : undefined;
  if (data.errorStatus === 429 && data.usageResetAt !== undefined) return structured;
  if (data.errorStatus !== undefined && data.errorStatus !== 429) return;
  const legacyBody = /^\s*(?:HTTP\s+)?429\s*:\s*(\{[\s\S]*\})\s*$/i.exec(message)?.[1];
  const bodyStart = message.indexOf('{');
  const body = legacyBody ?? (structured !== undefined && bodyStart >= 0
    && hasReported429StatusPrefix(message.slice(0, bodyStart), true) ? message.slice(bodyStart) : undefined);
  if (!body) return;
  try {
    const response = JSON.parse(body);
    const error = response.error ?? response;
    if (classifyStreamedProviderError(error).code !== 'RATE_LIMITED') return;
    const explicitStatus = [error.status, error.status_code, error.code].find(value => typeof value === 'number');
    if (explicitStatus !== undefined && explicitStatus !== 429) return;
    if (!legacyBody && [response.status, response.status_code, response.code, error.status, error.status_code, error.code]
      .some(value => (typeof value === 'number' || typeof value === 'string')
        && /^[1-5]\d{2}$/.test(String(value).trim()) && Number(value) !== 429)) return;
    if (data.usageResetAt !== undefined) {
      if ((legacyBody && error.type === 'rate_limit_error') || hasPiStructuredUsageResetAt(response, Date.now())) return structured;
      return;
    }
    if (!legacyBody || error.type !== 'rate_limit_error' || typeof error.message !== 'string') return;
    const parts = error.message.split(/\bnot asked again before\b/i);
    if (parts.length !== 2) return;
    const date = /^[ \t]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))(?=$|[\s),;.!])/.exec(parts[1])?.[1];
    if (!date) return;
    const calendar = date.slice(0, 10);
    const day = new Date(calendar);
    if (Number.isFinite(day.getTime()) && day.toISOString().startsWith(calendar)) return Date.parse(date);
  } catch {
    return;
  }
}

export function readTerminalTurnErrorSignals(
  attributedEvent: AgentEvent,
  broadcastEvent: AgentEvent,
  context?: {
    sessionId?: string;
    providerId?: string | null;
    hasRecoverableSessionContext?: boolean;
  },
) {
  const errData =
    attributedEvent.type === 'error'
      ? (attributedEvent.data as
          | {
              message?: unknown;
              reason?: unknown;
              sdkError?: unknown;
              errorStatus?: unknown;
              unreadableMedia?: unknown;
              pendingToolCount?: unknown;
              reconnectHandoff?: unknown;
              toolLoop?: unknown;
              outputLimit?: unknown;
              actionRequired?: unknown;
              usageLimit?: unknown;
              usageResetAt?: unknown;
              codexErrorInfo?: unknown;
            }
          | undefined)
      : undefined;
  const toolLoop = parseAgentInputToolLoopDetails(errData?.toolLoop);
  const outputLimit = parseOutputLimitDetails(errData?.outputLimit);
  const result = {
    errData,
    message:
      typeof broadcastEvent.data === 'object' &&
      broadcastEvent.data !== null &&
      typeof (broadcastEvent.data as { message?: unknown }).message === 'string'
        ? (broadcastEvent.data as { message: string }).message
        : undefined,
    signals:
      {
        ...(typeof errData?.sdkError === 'string' ? { sdkError: errData.sdkError } : {}),
        ...(typeof errData?.reason === 'string' ? { reason: errData.reason } : {}),
        ...(typeof errData?.errorStatus === 'number' ? { errorStatus: errData.errorStatus } : {}),
        ...(errData?.unreadableMedia === true ? { unreadableMedia: true } : {}),
        ...(errData?.reason === 'codex_reconnect_stalled' &&
          typeof errData.pendingToolCount === 'number' &&
          Number.isSafeInteger(errData.pendingToolCount) && errData.pendingToolCount > 0
          ? { pendingToolCount: errData.pendingToolCount } : {}),
        ...(errData?.reason === 'codex_reconnect_stalled' ? {
          recordReconnectHandoff: (handoff: ReconnectHandoff) => {
            errData.reconnectHandoff = handoff;
            if (broadcastEvent.data && typeof broadcastEvent.data === 'object') {
              (broadcastEvent.data as { reconnectHandoff?: ReconnectHandoff }).reconnectHandoff = handoff;
            }
          },
        } : {}),
        ...(toolLoop ? { toolLoop } : {}),
        ...(errData?.reason === ACP_ACTION_REQUIRED_REASON
          ? { actionRequired: readAcpActionRequiredDetails(errData.actionRequired) } : {}),
        ...(outputLimit ? { outputLimit } : {}),
        ...(errData?.usageLimit === true ? { usageLimit: true } : {}),
        ...(typeof errData?.usageResetAt === 'number' && Number.isFinite(errData.usageResetAt)
          ? { usageResetAt: errData.usageResetAt }
          : {}),
        ...(typeof errData?.codexErrorInfo === 'string'
          ? { codexErrorInfo: errData.codexErrorInfo }
          : {}),
        ...(typeof context?.providerId === 'string' && context.providerId.length > 0
          ? { providerId: context.providerId }
          : {}),
        ...(context?.hasRecoverableSessionContext === true
          ? { hasRecoverableSessionContext: true }
          : errData?.reason === 'acp-request-failed' && context?.hasRecoverableSessionContext === false
            ? { hasRecoverableSessionContext: false }
            : {}),
      },
  };
  if (errData && typeof errData === 'object') {
    if (!recoveryStops.has(errData)) {
      const now = Date.now();
      const retryAt = attributedEvent.source === 'pi' && context?.sessionId ? piCoolingDeadline(errData) : undefined;
      recoveryStops.set(errData, {
        ...(context?.sessionId && typeof retryAt === 'number' && Number.isSafeInteger(retryAt) && retryAt > now
          ? { piRetry: { sessionId: context.sessionId, at: retryAt } } : {}),
      });
    }
    retainRecoveryStop(errData, result.signals);
  }
  return result;
}
