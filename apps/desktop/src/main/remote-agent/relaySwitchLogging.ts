import { performance } from 'node:perf_hooks';
import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';
import { createLogger } from '../logger';
import { decideProviderGroupFailure, describeProviderGroupFailure, providerGroupFailureSignals, REMOTE_AGENT_CLOSED_REASON, type ProviderGroupFailurePhase } from '../provider-group/failurePolicy';
import type { InterruptedTurnErrorSignals } from '../maker-ipc/interruptedTurnAutoResume';
import { claudeSubscriptionUnavailableReason } from './subscriptionAccountRejection';

export const RELAY_SWITCH_LOG_SCOPE = 'remote-agent:account-switch';
export const RELAY_SWITCH_LOG_EVENT = 'remote agent account switch';

type SwitchRole = 'visitor' | 'host';
type SwitchStage = 'rejection' | 'candidate' | 'credential' | 'redemption' | 'handoff' | 'startup' | 'terminal';
type SwitchReason = 'quota' | 'paused' | 'removed' | 'login' | 'member-unavailable' | 'account-unavailable'
  | 'connection-unavailable' | 'no-candidate' | 'cancelled' | 'invalid-offer' | 'other';
type SwitchOutcome = 'classified' | 'ignored' | 'selected' | 'unavailable' | 'issued' | 'received'
  | 'abandoned' | 'accepted' | 'rejected' | 'attempted' | 'started' | 'failed' | 'unconfirmed' | 'completed' | 'closed';
type RelaySwitchTarget = 'same-device' | 'other-device' | 'host-local' | 'none' | 'unknown';
export type RelaySwitchLog = (message: string, fields: Record<string, unknown>) => void;

export interface RelaySwitchOpenTiming {
  receivedAt: number;
  upload?: { firstChunkAt: number; lastChunkAt: number; bytes: number; chunks: number };
}

const localLog = createLogger(RELAY_SWITCH_LOG_SCOPE);

function runRef(runId: string | undefined): string | undefined {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(runId ?? '')
    ? runId?.slice(0, 13)
    : undefined;
}

export function relaySwitchReason(
  failure: InterruptedTurnErrorSignals & { code?: string; name?: string },
  phase: ProviderGroupFailurePhase,
): SwitchReason {
  if (failure.reason === ACP_ACTION_REQUIRED_REASON) return 'other';
  const observed: typeof failure = failure.reason === REMOTE_AGENT_CLOSED_REASON ? { reason: failure.reason } : failure;
  const { code, name, message = '' } = observed;
  const signals = providerGroupFailureSignals({
    ...observed,
    message: code && !message.startsWith('[') ? `[${code}] ${message}` : message,
    ...(name === 'AgentNotAuthenticatedError' ? { sdkError: 'authentication_failed' } : {}),
  });
  const decision = decideProviderGroupFailure(signals, phase);
  const details = describeProviderGroupFailure(signals, decision);
  const availability = claudeSubscriptionUnavailableReason({
    code: typeof details.code === 'string' ? details.code : code ?? '',
    name,
    message,
  });
  if (availability) return availability;
  if (decision.action !== 'switch') return 'other';
  if (decision.cause === 'usage-limit') return 'quota';
  if (decision.cause === 'auth') return 'login';
  if (decision.cause === 'unavailable') return decision.connection ? 'connection-unavailable' : 'member-unavailable';
  return 'other';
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

  private sinceStart(at: number): number {
    return Math.max(0, Math.round(at - this.start));
  }

  record(stage: SwitchStage, outcome: SwitchOutcome, reason: SwitchReason = this.reason, open?: RelaySwitchOpenTiming): void {
    if (!this.ref || this.emitted.has(stage)) return;
    this.emitted.add(stage);
    if (stage === 'rejection') this.reasonCode = reason;
    try {
      this.write(RELAY_SWITCH_LOG_EVENT, {
        role: this.role, stage, reason, outcome, target: this.target,
        elapsedMs: this.sinceStart(performance.now()),
        ...(open?.upload ? {
          firstChunkReceivedMs: this.sinceStart(open.upload.firstChunkAt),
          lastChunkReceivedMs: this.sinceStart(open.upload.lastChunkAt),
          uploadBytes: open.upload.bytes,
          uploadChunks: open.upload.chunks,
        } : {}),
        ...(open ? { openReceivedMs: this.sinceStart(open.receivedAt) } : {}),
        runRef: this.ref,
        ...(this.origin ? { previousRunRef: this.origin.ref } : {}),
        ...(this.downstreamRef ? { downstreamRunRef: this.downstreamRef } : {}),
      });
    } catch {}
  }
}
