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
  /** 账号用量上限重置后自动继续（不是重连：不展示重试次数）。 */
  usageLimitReset?: boolean;
  /** 断网/远端设备恢复后自动继续。 */
  networkRecovery?: boolean;
  reconnectStalled?: boolean;
  geminiInputRetry?: true;
  /** 供应商组自动换电脑后继续(与 usageLimitReset 同时出现)。 */
  agentSwitch?: AutoResumeAgentSwitch;
  /** 供应商组等原电脑恢复后在原电脑继续(与 usageLimitReset 同时出现)。 */
  agentReconnect?: AutoResumeAgentReconnect;
  /** 分享者的供应商组替分享的人换了一台电脑后继续(不知道是哪台，不显示电脑名称)。 */
  groupSwitch?: AutoResumeGroupSwitch;
  /** 进行中：供应商组正在为这次失败换电脑(错误先不呈现)。 */
  groupSwitchPending?: AutoResumeGroupSwitch;
  /** 进行中：已收到对端供应商重启通知，静默等待其恢复并自动重试。 */
  providerRestarting?: true;
  error?: string;
  attempt?: number;
  maxAttempts?: number;
  sessionTotal?: number;
  outcome?: 'succeeded' | 'failed';
}

/** Silent-stop continuations have no interruption context and are not reconnects. */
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

/** Synthetic continuation inputs own turns; steering messages do not replace that owner. */
export function findLastUserInputClientId(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && messages[i].delivery !== 'steer') {
      return messages[i].clientId;
    }
  }
  return null;
}

/**
 * Only legacy hosts may fall back to the last user input; newer hosts publish the turn owner.
 * That legacy heuristic cannot distinguish a Goal turn without a user row from a continuation,
 * so never apply it to supported/unknown hosts.
 */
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

/** The composer follows the same live rows and outcomes as the message stream. */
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
      // Also covers backoff: there may not be a running vendor turn yet.
      return readAutoResumeInfo(message.systemCardData);
    }
    if (message.role !== 'user' || message.systemCardType !== 'auto-resume') continue;
    const info = readAutoResumeInfo(message.systemCardData);
    if (
      // 用量上限重置或断网恢复后的自动继续不是重连：输入框不显示「重新连接中」。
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
