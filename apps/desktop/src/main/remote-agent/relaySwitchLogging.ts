import { performance } from 'node:perf_hooks';
import { createLogger } from '../logger';
import { isRemovedClaudeSubscriptionStartupRejection } from './subscriptionAccountRejection';

export const RELAY_SWITCH_LOG_SCOPE = 'remote-agent:account-switch';
export const RELAY_SWITCH_LOG_EVENT = 'remote agent account switch';

type SwitchRole = 'visitor' | 'host';
type SwitchStage = 'rejection' | 'candidate' | 'credential' | 'redemption' | 'handoff' | 'startup' | 'terminal';
type SwitchReason = 'quota' | 'paused' | 'removed' | 'login' | 'member-unavailable' | 'account-unavailable'
  | 'no-candidate' | 'cancelled' | 'invalid-offer' | 'other';
type SwitchOutcome = 'classified' | 'ignored' | 'selected' | 'unavailable' | 'issued' | 'received'
  | 'abandoned' | 'accepted' | 'rejected' | 'attempted' | 'started' | 'failed' | 'unconfirmed' | 'completed' | 'closed';
type RelaySwitchTarget = 'same-device' | 'other-device' | 'host-local' | 'none' | 'unknown';
export type RelaySwitchLog = (message: string, fields: Record<string, unknown>) => void;

const localLog = createLogger(RELAY_SWITCH_LOG_SCOPE);

function runRef(runId: string | undefined): string | undefined {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(runId ?? '')
    ? runId?.slice(0, 8)
    : undefined;
}

export function relaySwitchReason(
  failure: { code?: string; name?: string; message?: string; sdkError?: string; usageLimit?: boolean },
): SwitchReason {
  if (failure.message === 'the assigned provider group member is paused or no longer available'
    || failure.message === '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] the assigned provider group member is paused or no longer available') {
    return 'member-unavailable';
  }
  if (failure.name === 'AgentNotAuthenticatedError' && failure.message === 'Subscription account was removed') return 'removed';
  if (isRemovedClaudeSubscriptionStartupRejection({
    code: failure.code ?? '', name: failure.name, message: failure.message ?? '',
  }) || failure.message === '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected') return 'removed';
  if (failure.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' || failure.name === 'AgentNotAuthenticatedError'
    || failure.sdkError === 'authentication_failed') return 'login';
  if (failure.code === 'SUBSCRIPTION_ACCOUNT_LIMITED' || failure.usageLimit === true) return 'quota';
  if (failure.message === '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts') {
    return 'paused';
  }
  return failure.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' ? 'account-unavailable' : 'other';
}

export class RelaySwitchTrace {
  private readonly start = performance.now();
  private readonly emitted = new Set<SwitchStage>();
  private readonly originalRef: string | undefined;
  private replacementRef: string | undefined;
  private downstreamRef: string | undefined;
  target: RelaySwitchTarget = 'unknown';

  constructor(
    private readonly role: SwitchRole,
    originalRunId: string,
    public reason: SwitchReason,
    private readonly write: RelaySwitchLog = (message, fields) => localLog.info(message, JSON.stringify(fields)),
  ) {
    this.originalRef = runRef(originalRunId);
  }

  replacement(runId: string): void {
    this.replacementRef = runRef(runId);
    this.downstreamRef = undefined;
  }

  downstream(runId: string): void {
    this.downstreamRef = runRef(runId);
  }

  record(stage: SwitchStage, outcome: SwitchOutcome, reason: SwitchReason = this.reason): void {
    if (!this.originalRef || this.emitted.has(stage)) return;
    this.emitted.add(stage);
    try {
      this.write(RELAY_SWITCH_LOG_EVENT, {
        role: this.role, stage, reason, outcome, target: this.target,
        elapsedMs: Math.max(0, Math.round(performance.now() - this.start)),
        runRef: this.replacementRef ?? this.originalRef,
        ...(this.replacementRef ? { previousRunRef: this.originalRef } : {}),
        ...(this.downstreamRef ? { downstreamRunRef: this.downstreamRef } : {}),
      });
    } catch {}
  }
}
