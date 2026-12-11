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
    ? runId?.slice(0, 13)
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
  private readonly emitted = new Set<SwitchStage>();
  private readonly ref: string | undefined;
  private readonly start: number;
  private downstreamRef: string | undefined;
  target: RelaySwitchTarget = 'unknown';

  constructor(
    private readonly role: SwitchRole,
    runId: string,
    private reasonCode: SwitchReason,
    private readonly write: RelaySwitchLog = (message, fields) => localLog.info(message, JSON.stringify(fields)),
    private readonly origin?: { ref: string; start: number },
  ) {
    this.ref = runRef(runId);
    this.start = origin?.start ?? performance.now();
  }

  get reason(): SwitchReason {
    return this.reasonCode;
  }

  forOpen(runId: string): RelaySwitchTrace | undefined {
    if (!this.ref) return undefined;
    return new RelaySwitchTrace(this.role, runId, this.reason, this.write, { ref: this.ref, start: this.start });
  }

  handoffTo(open: RelaySwitchTrace): void {
    this.emitted.add('handoff');
    open.record('handoff', 'attempted');
  }

  selectTarget(target: RelaySwitchTarget): void {
    this.target = target;
    this.downstreamRef = undefined;
  }

  downstream(runId: string): void {
    this.downstreamRef = runRef(runId);
  }

  record(stage: SwitchStage, outcome: SwitchOutcome, reason: SwitchReason = this.reason): void {
    if (!this.ref || this.emitted.has(stage)) return;
    this.emitted.add(stage);
    if (stage === 'rejection') this.reasonCode = reason;
    try {
      this.write(RELAY_SWITCH_LOG_EVENT, {
        role: this.role, stage, reason, outcome, target: this.target,
        elapsedMs: Math.max(0, Math.round(performance.now() - this.start)),
        runRef: this.ref,
        ...(this.origin ? { previousRunRef: this.origin.ref } : {}),
        ...(this.downstreamRef ? { downstreamRunRef: this.downstreamRef } : {}),
      });
    } catch {}
  }
}
