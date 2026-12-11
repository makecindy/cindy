import { readModelRecoveryAction, type ModelRecoveryAction } from '@cindy/maker-shared/agent-input-projection';
import {
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
  type AutoResumeAgentReconnect,
  type AutoResumeAgentSwitch,
  type AutoResumeAgentSwitchCause,
  type AutoResumeGroupSwitch,
} from '../../shared/agentInputQueue';
import type { ChatMessage, ContinuationInFlightProjectionCapability } from './makerChatStore';

export interface AutoResumeCardInfo {
  recoveryAction?: ModelRecoveryAction;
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
    ...(num(data?.attempt) !== undefined ? { attempt: num(data?.attempt) } : {}),
    ...(num(data?.maxAttempts) !== undefined ? { maxAttempts: num(data?.maxAttempts) } : {}),
    ...(num(data?.sessionTotal) !== undefined ? { sessionTotal: num(data?.sessionTotal) } : {}),
    ...(data?.outcome === 'succeeded' || data?.outcome === 'failed'
      ? { outcome: data.outcome }
      : {}),
  };
}

const AGENT_SWITCH_CAUSES: readonly AutoResumeAgentSwitchCause[] = ['usage-limit', 'auth', 'unavailable', 'overload', 'failed'];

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
