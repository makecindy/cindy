import { ACP_ACTION_REQUIRED_REASON, readAcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import type { AgentEvent } from '@cindy/maker-core';
import { parseOutputLimitDetails } from '@cindy/maker-shared';
import { parseAgentInputToolLoopDetails, type ReconnectHandoff } from '../../shared/agentInputQueue.js';
import type { ModelGroupRecoveryStop, RecoveryBudget } from '../../shared/modelGroupRecoveryStop.js';

const recoveryStops = new WeakMap<object, { stop?: ModelGroupRecoveryStop }>();

export function retainRecoveryStop(data: object, deferred: object): void {
  const recovery = recoveryStops.get(data);
  if (recovery) recoveryStops.set(deferred, recovery);
}

export function recordRecoveryStop(data: object, stop: ModelGroupRecoveryStop): void {
  recoveryStops.set(data, { stop });
}

export function recoveryStopForError(data: object): ModelGroupRecoveryStop | undefined {
  return recoveryStops.get(data)?.stop;
}

export function readTerminalTurnErrorSignals(
  attributedEvent: AgentEvent,
  broadcastEvent: AgentEvent,
  context?: {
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
  const recovery: { stop?: ModelGroupRecoveryStop } = {};
  if (errData && typeof errData === 'object') recoveryStops.set(errData, recovery);
  const toolLoop = parseAgentInputToolLoopDetails(errData?.toolLoop);
  const outputLimit = parseOutputLimitDetails(errData?.outputLimit);
  return {
    errData,
    message:
      typeof broadcastEvent.data === 'object' &&
      broadcastEvent.data !== null &&
      typeof (broadcastEvent.data as { message?: unknown }).message === 'string'
        ? (broadcastEvent.data as { message: string }).message
        : undefined,
    signals:
      {
        recordRecoveryBudgetExhausted: (budget: RecoveryBudget) => {
          recovery.stop = { stop: 'recovery-budget-exhausted', budget };
        },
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
}
