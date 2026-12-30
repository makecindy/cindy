import { OPEN_CODE_GO_REGION_GUIDANCE, readModelRecoveryAction, type ModelRecoveryAction } from '@cindy/maker-shared/agent-input-projection';
import { UPSTREAM_SERVER_ERROR_REASON } from '@cindy/maker-shared/error-redaction';
import { isStreamInterruptedErrorMessage } from '@/utils/streamInterruptError';
import {
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
  type AutoResumeAgentReconnect,
  type AutoResumeAgentSwitch,
  type AutoResumeAgentSwitchCause,
  type AutoResumeGroupSwitch,
} from '../../shared/agentInputQueue';
import { APP_EXIT_INTERRUPTED_REASON } from '../../shared/interruptedTurn';
import type { ChatMessage, ContinuationInFlightProjectionCapability } from './makerChatStore';

export interface AutoResumeCardInfo {
  recoveryAction?: ModelRecoveryAction;
  providerGuidance?: string;
  usageLimitReset?: boolean;
  networkRecovery?: boolean;
  reconnectStalled?: boolean;
  geminiInputRetry?: true;
  agentSwitch?: AutoResumeAgentSwitch;
  agentReconnect?: AutoResumeAgentReconnect;
  groupSwitch?: AutoResumeGroupSwitch;
  groupSwitchPending?: AutoResumeGroupSwitch;
  providerRestarting?: true;
  error?: string;
  hasFoldedError?: true;
  interruptionReason?: string;
  attempt?: number;
  maxAttempts?: number;
  sessionTotal?: number;
  outcome?: 'succeeded' | 'failed';
}

export function hasInterruptionContext(info: AutoResumeCardInfo): boolean {
  return (
    info.usageLimitReset === true ||
    info.networkRecovery === true ||
    info.recoveryAction !== undefined ||
    info.error !== undefined ||
    info.attempt !== undefined ||
    info.maxAttempts !== undefined ||
    info.sessionTotal !== undefined ||
    info.outcome !== undefined
  );
}

export function readAutoResumeInfo(data?: Record<string, unknown>): AutoResumeCardInfo {
  const num = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  return {
    recoveryAction: readModelRecoveryAction(data?.recoveryAction),
    ...(data?.providerGuidance === OPEN_CODE_GO_REGION_GUIDANCE ? { providerGuidance: OPEN_CODE_GO_REGION_GUIDANCE } : {}),
    ...(data?.reason === 'codex_reconnect_stalled' ? { reconnectStalled: true } : {}),
    ...(data?.geminiInputRetry === true ? { geminiInputRetry: true as const } : {}),
    ...(data?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON ? { usageLimitReset: true } : {}),
    ...(data?.reason === NETWORK_RECOVERY_AUTO_RESUME_REASON ? { networkRecovery: true } : {}),
    ...(readAgentSwitch(data?.agentSwitch) ? { agentSwitch: readAgentSwitch(data?.agentSwitch)! } : {}),
    ...(readAgentReconnect(data?.agentReconnect)
      ? { agentReconnect: readAgentReconnect(data?.agentReconnect)! }
      : {}),
    ...(readGroupSwitch(data?.groupSwitch) ? { groupSwitch: readGroupSwitch(data?.groupSwitch)! } : {}),
    ...(readGroupSwitch(data?.groupSwitchPending)
      ? { groupSwitchPending: readGroupSwitch(data?.groupSwitchPending)! }
      : {}),
    ...(data?.providerRestarting === true ? { providerRestarting: true as const } : {}),
    ...(typeof data?.error === 'string' && data.error.length > 0 ? { error: data.error } : {}),
    ...(data?.hasFoldedError === true ? { hasFoldedError: true as const } : {}),
    ...(typeof data?.interruptionReason === 'string' && data.interruptionReason.length > 0
      ? { interruptionReason: data.interruptionReason.slice(0, 128) }
      : {}),
    ...(num(data?.attempt) !== undefined ? { attempt: num(data?.attempt) } : {}),
    ...(num(data?.maxAttempts) !== undefined ? { maxAttempts: num(data?.maxAttempts) } : {}),
    ...(num(data?.sessionTotal) !== undefined ? { sessionTotal: num(data?.sessionTotal) } : {}),
    ...(data?.outcome === 'succeeded' || data?.outcome === 'failed'
      ? { outcome: data.outcome }
      : {}),
  };
}

const AGENT_SWITCH_CAUSES: readonly AutoResumeAgentSwitchCause[] = ['usage-limit', 'auth', 'source-unavailable', 'unavailable', 'overload', 'failed'];

function readAgentSwitch(value: unknown): AutoResumeAgentSwitch | null {
  if (!value || typeof value !== 'object') return null;
  const { from, to, cause } = value as Record<string, unknown>;
  if (typeof from !== 'string' || !from || typeof to !== 'string' || !to) return null;
  if (!AGENT_SWITCH_CAUSES.includes(cause as AutoResumeAgentSwitchCause)) return null;
  return { from: from.slice(0, 128), to: to.slice(0, 128), cause: cause as AutoResumeAgentSwitchCause };
}

function readAgentReconnect(value: unknown): AutoResumeAgentReconnect | null {
  if (!value || typeof value !== 'object') return null;
  const { computer } = value as Record<string, unknown>;
  return { computer: typeof computer === 'string' ? computer.slice(0, 128) : '' };
}

function readGroupSwitch(value: unknown): AutoResumeGroupSwitch | null {
  if (!value || typeof value !== 'object') return null;
  const { cause } = value as Record<string, unknown>;
  if (!AGENT_SWITCH_CAUSES.includes(cause as AutoResumeAgentSwitchCause)) return null;
  return { cause: cause as AutoResumeAgentSwitchCause };
}

export function findLastUserInputClientId(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && messages[i].delivery !== 'steer') {
      return messages[i].clientId;
    }
  }
  return null;
}

export function isAutoResumeRowInFlight(args: {
  isContinuationTurnOwner: boolean;
  sessionRunning: boolean;
  isLastUserInput: boolean;
  projectionCapability: ContinuationInFlightProjectionCapability;
}): boolean {
  return (
    args.isContinuationTurnOwner ||
    (args.projectionCapability === 'legacy' && args.sessionRunning && args.isLastUserInput)
  );
}

export function findActiveReconnect(args: {
  messages: readonly ChatMessage[];
  sessionRunning: boolean;
  continuationTurnClientId: string | null;
  projectionCapability: ContinuationInFlightProjectionCapability;
}): AutoResumeCardInfo | null {
  const lastInput =
    args.projectionCapability === 'legacy' ? findLastUserInputClientId(args.messages) : null;
  for (let i = args.messages.length - 1; i >= 0; i--) {
    const message = args.messages[i];
    if (message.systemCardType === 'auto-resume-pending') {
      return readAutoResumeInfo(message.systemCardData);
    }
    if (message.role !== 'user' || message.systemCardType !== 'auto-resume') continue;
    const info = readAutoResumeInfo(message.systemCardData);
    if (
      !info.usageLimitReset &&
      !info.networkRecovery &&
      hasInterruptionContext(info) &&
      info.outcome === undefined &&
      isAutoResumeRowInFlight({
        isContinuationTurnOwner: message.clientId === args.continuationTurnClientId,
        sessionRunning: args.sessionRunning,
        isLastUserInput: message.clientId === lastInput,
        projectionCapability: args.projectionCapability,
      })
    )
      return info;
  }
  return null;
}

const NOTES_BETWEEN_ERROR_AND_CONTINUATION = new Set([
  'agent-switch',
  'context-rebuild',
  'session-import',
  'task-move',
  'compact',
]);

function isAutoContinuationRow(message: ChatMessage): boolean {
  return (
    (message.role === 'user' && message.systemCardType === 'auto-resume') ||
    message.systemCardType === 'auto-resume-pending'
  );
}

function isNoteBetweenErrorAndContinuation(message: ChatMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.systemCardType !== undefined &&
    NOTES_BETWEEN_ERROR_AND_CONTINUATION.has(message.systemCardType)
  );
}

function isShownInRow(error: ChatMessage): boolean {
  return error.errorReason !== APP_EXIT_INTERRUPTED_REASON && error.diagnosticOnly !== true;
}

function withFoldedError(row: ChatMessage, error: ChatMessage | undefined): ChatMessage {
  if (!error) return row;
  const data = row.systemCardData ?? {};
  const hasError = typeof data.error === 'string' && data.error.length > 0;
  return {
    ...row,
    systemCardData: {
      ...data,
      hasFoldedError: true,
      ...(!hasError && error.content ? { error: error.content } : {}),
      ...(error.errorReason ? { interruptionReason: error.errorReason } : {}),
    },
  };
}

export function foldAutoResumedErrors(messages: ChatMessage[]): ChatMessage[] {
  let folded: ChatMessage[] | null = null;
  const dropped = new Set<number>();
  let waiting: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'error') {
      waiting.push(index);
      continue;
    }
    if (waiting.length === 0) continue;
    if (isAutoContinuationRow(message)) {
      folded ??= messages.slice();
      for (const errorIndex of waiting) dropped.add(errorIndex);
      const shown = waiting.map((errorIndex) => messages[errorIndex]!).filter(isShownInRow);
      folded[index] = withFoldedError(message, shown[shown.length - 1]);
      waiting = [];
      continue;
    }
    if (!isNoteBetweenErrorAndContinuation(message)) waiting = [];
  }
  return folded ? folded.filter((_, index) => !dropped.has(index)) : messages;
}

export type AutoResumeInterruptionKind = 'stream' | 'no-response' | 'server' | 'empty' | 'network';

const NO_RESPONSE_REASONS = new Set([
  'turn_no_event_timeout',
  'upstream_response_idle_timeout',
  'codex_reconnect_stalled',
]);

const SERVER_ERROR_REASONS = new Set([UPSTREAM_SERVER_ERROR_REASON, 'provider_server_error']);

const STREAM_ERROR_PREFIX_RE =
  /^(?:API Error:|stream disconnected before completion:)?\s*(?:\[upstream_stream_error\]\s*)?/i;

function isUntaggedStreamError(error: string): boolean {
  const message = error.trim().replace(STREAM_ERROR_PREFIX_RE, '');
  return /^OpenAI Responses stream ended before a terminal response event$/i.test(message)
    || /^upstream SSE stream ended before a terminal marker$/i.test(message)
    || /^upstream stream error:/i.test(message);
}

export function autoResumeInterruptionKind(info: AutoResumeCardInfo): AutoResumeInterruptionKind {
  const reason = info.interruptionReason;
  if (reason === 'pi-gateway-drop' || isStreamInterruptedErrorMessage(info.error ?? '', reason)) {
    return 'stream';
  }
  if (reason && NO_RESPONSE_REASONS.has(reason)) return 'no-response';
  if (reason && SERVER_ERROR_REASONS.has(reason)) return 'server';
  if (reason === 'empty-response') return 'empty';
  if (!reason && isUntaggedStreamError(info.error ?? '')) return 'stream';
  return 'network';
}
