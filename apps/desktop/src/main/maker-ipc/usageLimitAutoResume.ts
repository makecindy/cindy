import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import type { AutoResumeInfo } from '../../shared/agentInputQueue.js';
import { USAGE_LIMIT_RESET_AUTO_RESUME_REASON } from '../../shared/agentInputQueue.js';
import { classifyTurnOverload, classifyTurnUsageLimit } from '../goal-host/usageLimit.js';
import type { InterruptedTurnErrorSignals } from './interruptedTurnAutoResume.js';
import type { AutomaticContinueOptions } from './automaticContinueEligibility.js';
import type { SessionUsageReset } from './sessionUsageReset.js';

export const USAGE_LIMIT_RESUME_BUFFER_MS = 60_000;
export const USAGE_LIMIT_RESUME_JITTER_MS = 30_000;
export const USAGE_LIMIT_MAX_WAIT_MS = 8 * 24 * 60 * 60 * 1000;
export const USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES = 3;
export const USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS = 2_000;

export type UsageLimitContinueOutcome = 'resumed' | 'superseded' | 'no-progress' | 'capacity-wait';

export interface UsageLimitWaitRouteRow {
  status?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  clearedAt?: number | null;
  userSendAt?: number | null;
}

export interface UsageLimitWaitGuard {
  route: string;
  savedAt: number;
}

export function usageLimitSavedRoute(row: UsageLimitWaitRouteRow | null): string {
  return JSON.stringify([row?.agentKind, row?.providerId, row?.model, row?.agentDeviceId, row?.remoteHostId]);
}

export function isUsageLimitWaitRowCurrent(row: UsageLimitWaitRouteRow | null, guard: UsageLimitWaitGuard): boolean {
  return Boolean(row && row.status === 'active' && (row.clearedAt ?? 0) < guard.savedAt &&
    (row.userSendAt ?? 0) <= guard.savedAt && usageLimitSavedRoute(row) === guard.route);
}

export interface UsageLimitRecoveryOptions {
  accountSwitchChecked?: true;
  groupResetAtMs?: number;
  liveAcpResetAt?: number;
  liveAcpGuard?: UsageLimitWaitGuard;
}

export interface UsageLimitAutoResumeDeps {
  now(): number;
  random(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  isEligible(sessionId: string, options?: AutomaticContinueOptions): Promise<boolean>;
  resolveResetAt(sessionId: string, signals: InterruptedTurnErrorSignals): Promise<SessionUsageReset>;
  canSwitchAccount?(sessionId: string): Promise<boolean>;
  arm(sessionId: string, token: number, resumeAt: number): boolean;
  isCurrent(sessionId: string, token: number): boolean;
  isLiveAcpWaitValid?(sessionId: string, guard: UsageLimitWaitGuard): Promise<boolean>;
  saveWait?(sessionId: string, token: number, resumeAt: number, attempts: number, groupQuota: boolean,
    accountSwitch?: boolean): Promise<boolean>;
  cancel(sessionId: string, token: number): void;
  continueSession(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
  ): Promise<UsageLimitContinueOutcome>;
  log(message: string, fields?: Record<string, unknown>): void;
}

export function isAccountUsageLimitError(signals: InterruptedTurnErrorSignals): boolean {
  if (signals.reason === ACP_ACTION_REQUIRED_REASON || signals.reason === ACP_POLICY_REFUSAL_REASON) return false;
  return classifyTurnUsageLimit(signals) && !classifyTurnOverload(signals);
}

export class UsageLimitAutoResume {
  private readonly timers = new Map<string, {
    token: number;
    handle: unknown;
    groupQuota: boolean;
    minuteLimit: boolean;
    liveOnly?: true;
    accountSwitch?: true;
    liveAcpGuard?: UsageLimitWaitGuard;
  }>();
  private readonly consecutive = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private suspendEpoch = 0;
  private disposed = false;

  constructor(private readonly deps: UsageLimitAutoResumeDeps) {}

  async onTurnError(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    candidateToken: number,
    options: UsageLimitRecoveryOptions = {},
  ): Promise<boolean> {
    if (this.disposed || !isAccountUsageLimitError(signals)) return false;
    const used = this.consecutive.get(sessionId) ?? 0;
    const limit = signals.providerGroupUsageLimit || options.liveAcpResetAt !== undefined ? null : parseGeminiInputRateLimit(signals.message);
    if (limit && limit.retryDelayMs === null) {
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }
    const delay = limit?.retryDelayMs ?? null;
    const retryAt = delay === null ? null : this.deps.now() + delay;
    if (used >= (retryAt === null ? USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES : 1)) {
      this.deps.log('usage-limit auto-resume exhausted', { sessionId, used });
      this.deps.cancel(sessionId, candidateToken);
      return false;
    }
    const generation = this.bumpGeneration(sessionId);
    const suspendEpoch = this.suspendEpoch;
    try {
      const armed = await this.schedule(sessionId, signals, candidateToken, generation, options, retryAt);
      if (!armed && !this.disposed && this.suspendEpoch === suspendEpoch) {
        this.deps.cancel(sessionId, candidateToken);
      }
      return armed;
    } catch (err) {
      this.deps.log('usage-limit auto-resume scheduling failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!this.disposed && this.suspendEpoch === suspendEpoch) {
        this.deps.cancel(sessionId, candidateToken);
      }
      return false;
    }
  }

  private bumpGeneration(sessionId: string): number {
    const generation = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, generation);
    return generation;
  }

  private async schedule(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    generation: number,
    options: UsageLimitRecoveryOptions,
    retryAt: number | null,
  ): Promise<boolean> {
    const liveOnly = options.liveAcpResetAt !== undefined;
    const maySwitch = !liveOnly && retryAt === null && signals.providerGroupUsageLimit === undefined
      && !options.accountSwitchChecked;
    const canSwitch = () => this.deps.canSwitchAccount?.(sessionId).catch(() => false) ?? false;
    let switchAccount = maySwitch && await canSwitch();
    if (!(switchAccount
      ? await this.deps.isEligible(sessionId, { accountSwitch: true })
      : await this.deps.isEligible(sessionId))) return false;
    let resolvedResetAt = options.liveAcpResetAt ?? retryAt ?? (switchAccount ? null : await this.deps.resolveResetAt(sessionId, signals));
    if (resolvedResetAt !== null && typeof resolvedResetAt === 'object') {
      if (this.disposed || this.generations.get(sessionId) !== generation) return false;
      if (maySwitch && resolvedResetAt.recheckAccountSwitch && await canSwitch()) {
        if (!await this.deps.isEligible(sessionId, { accountSwitch: true })) return false;
        switchAccount = true;
      }
      resolvedResetAt = resolvedResetAt.resetAt;
    }
    const groupResetAt = retryAt === null && !switchAccount
      && typeof options.groupResetAtMs === 'number' && Number.isFinite(options.groupResetAtMs)
      ? options.groupResetAtMs
      : null;
    const resetAt = resolvedResetAt !== null && groupResetAt !== null
      ? Math.min(resolvedResetAt, groupResetAt)
      : resolvedResetAt ?? groupResetAt;
    if (this.disposed || this.generations.get(sessionId) !== generation) return false;
    const now = this.deps.now();
    if (!switchAccount && (resetAt === null || resetAt - now > USAGE_LIMIT_MAX_WAIT_MS)) {
      this.deps.log('usage-limit auto-resume skipped: no usable reset time', {
        sessionId,
        hasResetAt: resetAt !== null,
      });
      return false;
    }
    const resumeAt = switchAccount || resetAt === null
      ? now + USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS
      : Math.max(resetAt, now) +
        (retryAt === null ? USAGE_LIMIT_RESUME_BUFFER_MS : 0) +
        this.retryJitterMs();
    if (!this.deps.arm(sessionId, token, resumeAt)) return false;
    const groupQuota = signals.providerGroupUsageLimit !== undefined;
    if (!liveOnly && this.deps.saveWait) {
      const attempts = this.consecutive.get(sessionId) ?? 0;
      const saved = switchAccount
        ? await this.deps.saveWait(sessionId, token, resumeAt, attempts, groupQuota, true)
        : await this.deps.saveWait(sessionId, token, resumeAt, attempts, groupQuota);
      if (!saved) return false;
    }
    if (this.disposed || this.generations.get(sessionId) !== generation || !this.deps.isCurrent(sessionId, token)) return false;
    this.clear(sessionId);
    const handle = this.deps.setTimer(() => {
      void this.fire(sessionId, token);
    }, Math.max(0, resumeAt - this.deps.now()));
    this.timers.set(sessionId, {
      token, handle, groupQuota, minuteLimit: retryAt !== null,
      ...(liveOnly ? { liveOnly: true } : {}),
      ...(liveOnly && options.liveAcpGuard ? { liveAcpGuard: options.liveAcpGuard } : {}),
      ...(switchAccount ? { accountSwitch: true } : {}),
    });
    this.deps.log('usage-limit auto-resume scheduled', { sessionId, resumeAt });
    return true;
  }

  private async fire(sessionId: string, token: number): Promise<void> {
    const pending = this.timers.get(sessionId);
    if (pending?.token !== token) return;
    const generation = this.generations.get(sessionId);
    const suspendEpoch = this.suspendEpoch;
    const isStale = () =>
      this.disposed || this.suspendEpoch !== suspendEpoch || this.generations.get(sessionId) !== generation;
    this.timers.delete(sessionId);
    if (this.disposed) return;
    if (!this.deps.isCurrent(sessionId, token)) {
      if (pending.liveOnly) this.deps.cancel(sessionId, token);
      return;
    }
    if (!(pending.accountSwitch
      ? await this.deps.isEligible(sessionId, { accountSwitch: true })
      : await this.deps.isEligible(sessionId))) {
      if (!isStale()) this.deps.cancel(sessionId, token);
      return;
    }
    if (isStale()) return;
    if (pending.liveAcpGuard && this.deps.isLiveAcpWaitValid &&
        !await this.deps.isLiveAcpWaitValid(sessionId, pending.liveAcpGuard)) {
      if (!isStale()) this.deps.cancel(sessionId, token);
      return;
    }
    if (isStale()) return;
    if (!this.deps.isCurrent(sessionId, token)) {
      if (pending.liveOnly) this.deps.cancel(sessionId, token);
      return;
    }
    const attempt = (this.consecutive.get(sessionId) ?? 0) + 1;
    this.consecutive.set(sessionId, attempt);
    let outcome: UsageLimitContinueOutcome;
    try {
      outcome = await this.deps.continueSession(sessionId, token, {
        reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
        attempt,
        ...(pending.minuteLimit ? { geminiInputRetry: true as const } : {}),
        maxAttempts: pending.minuteLimit ? 1 : USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES,
        sessionTotal: 0,
      });
    } catch (err) {
      this.deps.log('usage-limit auto-resume failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!isStale()) this.deps.cancel(sessionId, token);
      return;
    }
    if (isStale()) return;
    if (outcome === 'capacity-wait') {
      if (!this.deps.isCurrent(sessionId, token)) return;
      this.consecutive.set(sessionId, attempt - 1);
      const resumeAt = this.deps.now() + USAGE_LIMIT_RESUME_BUFFER_MS;
      if (!this.deps.arm(sessionId, token, resumeAt)) return;
      try {
        if (!pending.liveOnly && this.deps.saveWait) {
          const saved = pending.accountSwitch
            ? await this.deps.saveWait(sessionId, token, resumeAt, attempt - 1, pending.groupQuota, true)
            : await this.deps.saveWait(sessionId, token, resumeAt, attempt - 1, pending.groupQuota);
          if (isStale()) return;
          if (!saved) {
            this.deps.cancel(sessionId, token);
            return;
          }
        }
      } catch (err) {
        this.deps.log('usage-limit capacity wait save failed', {
          sessionId, error: err instanceof Error ? err.message : String(err),
        });
        if (!isStale()) this.deps.cancel(sessionId, token);
        return;
      }
      if (isStale() || !this.deps.isCurrent(sessionId, token)) return;
      this.clear(sessionId);
      const handle = this.deps.setTimer(() => { void this.fire(sessionId, token); }, USAGE_LIMIT_RESUME_BUFFER_MS);
      this.timers.set(sessionId, { ...pending, handle });
      return;
    }
    if (outcome !== 'resumed') this.deps.cancel(sessionId, token);
    this.deps.log('usage-limit auto-resume fired', { sessionId, outcome, attempt });
  }

  private retryJitterMs(): number {
    return Math.floor(this.deps.random() * USAGE_LIMIT_RESUME_JITTER_MS);
  }

  restore(sessionId: string, token: number, resumeAt: number, attempts: number, groupQuota = false, minuteLimit = false, accountSwitch = false): boolean {
    if (this.disposed || attempts >= (minuteLimit ? 1 : USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES)) return false;
    const now = this.deps.now();
    let due = Math.max(resumeAt, now + USAGE_LIMIT_RESUME_BUFFER_MS);
    if (minuteLimit) due = resumeAt > now ? resumeAt : now + this.retryJitterMs();
    else if (accountSwitch) due = resumeAt > now ? resumeAt : now + USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS;
    if (!this.deps.arm(sessionId, token, due)) return false;
    this.bumpGeneration(sessionId);
    this.clear(sessionId);
    this.consecutive.set(sessionId, attempts);
    const handle = this.deps.setTimer(() => { void this.fire(sessionId, token); }, due - this.deps.now());
    this.timers.set(sessionId, { token, handle, groupQuota, minuteLimit,
      ...(accountSwitch ? { accountSwitch: true } : {}) });
    return true;
  }

  suspend(): void {
    this.suspendEpoch += 1;
    for (const id of this.generations.keys()) this.bumpGeneration(id);
    for (const { handle } of this.timers.values()) this.deps.clearTimer(handle);
    this.timers.clear();
    this.consecutive.clear();
  }

  async resumeRestored(matches: (sessionId: string) => Promise<boolean>): Promise<void> {
    for (const [sessionId, pending] of [...this.timers]) {
      if (pending.groupQuota || pending.minuteLimit || pending.liveOnly) continue;
      if (!await matches(sessionId) || this.timers.get(sessionId) !== pending) continue;
      this.deps.clearTimer(pending.handle);
      await this.fire(sessionId, pending.token);
    }
  }

  noteProgress(sessionId: string): void {
    this.consecutive.delete(sessionId);
  }

  noteUserAction(sessionId: string): void {
    this.consecutive.delete(sessionId);
    this.bumpGeneration(sessionId);
    this.clear(sessionId);
  }

  noteSessionClosed(sessionId: string): void {
    this.bumpGeneration(sessionId);
    this.clear(sessionId);
  }

  clear(sessionId: string): void {
    const pending = this.timers.get(sessionId);
    if (!pending) return;
    this.deps.clearTimer(pending.handle);
    this.timers.delete(sessionId);
  }

  dispose(): void {
    this.disposed = true;
    this.suspend();
  }
}
