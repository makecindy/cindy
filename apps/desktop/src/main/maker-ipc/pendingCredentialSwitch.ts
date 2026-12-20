import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import type { PublicAgentSwitchIntent } from './sessionAgentSwitchHandler.js';
import type { CredentialTaskRow } from './pendingCredentialSwitchAccess.js';

import {
  isCredentialModeSwitchBusyError,
  isLocalSessionBusy,
  prepareLocalSessionCredentialModeSwitch,
} from '../maker-host/codex-credential-switch.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getSessionProvider, setSessionProvider } from '../maker-host/session-provider-store.js';

const PENDING_APPLY_RETRY_DELAY_MS = 10_000;

export interface CredentialTaskSettings {
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export interface DeferredCredentialState {
  db: CurrentDbClientSnapshot;
  createdAt: number;
  before: CredentialTaskSettings;
  effectiveBefore: Omit<CredentialTaskSettings, 'model' | 'effort'> & { effort: string | null };
  written: { effort?: true; fastMode?: boolean | 'ultrafast' };
}

interface VerifiedCredentialTaskRow {
  db: CurrentDbClientSnapshot;
  row: CredentialTaskRow;
}

export class CredentialRouteNotCommittedError extends Error {
  constructor(message: string, options?: ErrorOptions, readonly verifiedSettings?: VerifiedCredentialTaskRow) {
    super(message, options);
  }
}

export class CredentialSettlementDeferredError extends Error {}

export interface PendingCredentialSwitch {
  model: string;
  providerId: string | null;
  forceSessionRebuild?: boolean;
  selectionSource?: 'agent';
  agentKind?: AgentKind;
  previousRoute?: { model: string; providerId: string | null; effort?: string; fastMode?: boolean | 'ultrafast' };
  deferredSelection?: {
    agentKind: 'claude-code' | 'codex';
    effort: string | null;
    fastMode: boolean | 'ultrafast';
    explicitAxes?: { effort: boolean; fastMode: boolean };
    clearScheduledBaseline: boolean;
    onCommitted?: () => Promise<void>;
  };
  deferredState?: DeferredCredentialState;
  requestedAt: number;
  ownerEpoch?: string;
}

export type PendingCredentialSwitchTarget = Pick<PendingCredentialSwitch,
  'model' | 'providerId' | 'forceSessionRebuild' | 'selectionSource' | 'deferredSelection' | 'deferredState' | 'ownerEpoch'>;

export function projectDeferredCredentialSwitchIntent(
  target: PendingCredentialSwitchTarget | undefined,
): PublicAgentSwitchIntent | null {
  const selection = target?.deferredSelection;
  if (!target || !selection) return null;
  return {
    targetAgentKind: selection.agentKind,
    model: target.model,
    providerId: target.providerId,
    ...(selection.effort ? { effort: selection.effort } : {}),
    fastMode: selection.fastMode,
  };
}

interface ResolvedCredentialRoute {
  providerId: string | null;
  model?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  apply: boolean;
}

interface PendingSwitchSession {
  id: string;
  agentKind: EngineKind;
  remoteHostId?: string | null;
  isTurnRunning?: () => boolean;
}

export interface CredentialSettlementPermit {
  registered(sessionId: string, target: PendingCredentialSwitch): void;
  allows(sessionId: string, target: PendingCredentialSwitch): boolean;
}

export interface PendingCredentialSwitchDeps {
  settlementPermit?: CredentialSettlementPermit;
  maker: {
    listActiveSessions: () => PendingSwitchSession[];
    closeSession: (sessionId: string, reason?: 'runtime-refresh') => Promise<void>;
  };
  isSessionInTurn?: (sessionId: string) => boolean;
  broadcastApplied?: (payload: {
    sessionId: string;
    model: string;
    providerId: string | null;
  }) => void;
  onApplied?: (sessionId: string) => void;
  onQueueReleased?: (sessionId: string, reason: 'released' | 'refreshed') => void;
  applyPiPending?: (
    sessionId: string,
    target: PendingCredentialSwitch,
    resolved: { model: string; providerId: string | null },
    isCurrent: () => boolean,
  ) => Promise<'applied' | 'deferred'>;
  broadcastFailed?: (payload: {
    sessionId: string;
    reason: 'apply-failed' | 'rollback-failed';
    previousSettingsRetained?: boolean;
  }) => void;
  onDeferredSelectionCleared?: (sessionId: string, settings?: CredentialTaskSettings) => void;
  readDeferredFailure?: (sessionId: string, target: PendingCredentialSwitch, verifiedSettings?: VerifiedCredentialTaskRow) => Promise<{
    settings?: CredentialTaskSettings;
    retained?: boolean;
    taskRetired?: boolean;
    scopeChanged?: boolean;
  }>;
  isPiOwnerCurrent?: (ownerEpoch: string) => boolean;
  withPiSessionLock?: (sessionId: string, run: () => Promise<void>) => Promise<void>;
  withDeferredSelectionLock?: (sessionId: string, run: () => Promise<void>) => Promise<void>;
  resolveRoute?: (
    agent: AgentKind,
    model: string,
    providerId: string | null,
    opts?: { desiredFastMode?: boolean | 'ultrafast' },
  ) => Promise<{
    model?: string;
    providerId: string | null;
    degraded: boolean;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
  }>;
  persistRoute?: (
    sessionId: string,
    route: { providerId: string | null; model?: string; effort?: string; fastMode?: boolean | 'ultrafast' },
  ) => Promise<void>;
  retryDelayMs?: number;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error?: (message: string, meta?: Record<string, unknown>) => void;
  };
}

export class PendingCredentialSwitchService {
  private readonly pending = new Map<string, PendingCredentialSwitch>();
  private readonly applying = new Set<string>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly idleWaiters = new Map<string, Set<() => void>>();
  private readonly unconfirmedWrites = new WeakSet<PendingCredentialSwitch>();
  private readonly failedPiTargets = new WeakSet<PendingCredentialSwitch>();

  constructor(private readonly deps: PendingCredentialSwitchDeps) {}

  register(
    sessionId: string,
    target: PendingCredentialSwitchTarget & {
      agentKind?: AgentKind;
      previousRoute?: { model: string; providerId: string | null; effort?: string; fastMode?: boolean | 'ultrafast' };
    },
  ): void {
    const registered: PendingCredentialSwitch = {
      model: target.model,
      providerId: target.providerId,
      ...(target.forceSessionRebuild ? { forceSessionRebuild: true } : {}),
      ...(target.selectionSource ? { selectionSource: target.selectionSource } : {}),
      ...(target.agentKind ? { agentKind: target.agentKind } : {}),
      ...(target.previousRoute ? { previousRoute: target.previousRoute } : {}),
      ...(target.deferredSelection ? { deferredSelection: target.deferredSelection } : {}),
      ...(target.deferredState ? { deferredState: target.deferredState } : {}),
      requestedAt: Date.now(),
      ...(target.ownerEpoch ? { ownerEpoch: target.ownerEpoch } : {}),
    };
    this.deps.settlementPermit?.registered(sessionId, registered);
    this.pending.set(sessionId, registered);
    this.scheduleRetry(sessionId);
    this.deps.logger?.info('pending credential switch registered', {
      sessionId,
      model: target.model,
      providerId: target.providerId,
    });
  }

  entries() { return this.pending.entries(); }

  waitForIdle(sessionId: string): Promise<void> | undefined {
    if (!this.applying.has(sessionId)) return;
    return new Promise(resolve => {
      const waiters = this.idleWaiters.get(sessionId) ?? new Set();
      waiters.add(resolve);
      this.idleWaiters.set(sessionId, waiters);
    });
  }

  private finishApplying(sessionId: string): void {
    this.applying.delete(sessionId);
    this.idleWaiters.get(sessionId)?.forEach(resolve => resolve());
    this.idleWaiters.delete(sessionId);
  }

  discard(sessionId: string, target: PendingCredentialSwitch, sameOwner: boolean): void {
    if (this.pending.get(sessionId) !== target) return;
    this.clear(sessionId);
    this.deps.logger?.warn('stale pending credential switch discarded', { sessionId });
    if (sameOwner && target.agentKind === 'pi') {
      this.deps.broadcastFailed?.({ sessionId, reason: 'apply-failed' });
    }
  }

  private permitted(sessionId: string, target: PendingCredentialSwitch): boolean {
    return this.deps.settlementPermit?.allows(sessionId, target) !== false;
  }

  has(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  get(sessionId: string): PendingCredentialSwitch | undefined {
    return this.pending.get(sessionId);
  }

  noteCommittedAxis(sessionId: string, axis: DeferredCredentialState['written']): void {
    const target = this.pending.get(sessionId);
    if (target?.deferredState && this.deferredOwnerCurrent(target)) {
      Object.assign(target.deferredState.written, axis);
    }
  }

  clearDeferredSelection(sessionId: string): void {
    if (this.pending.get(sessionId)?.deferredSelection) this.clear(sessionId);
  }

  clear(sessionId: string, settings?: CredentialTaskSettings): void {
    const target = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    this.clearRetry(sessionId);
    if (target?.deferredSelection && this.deferredOwnerCurrent(target)) {
      try {
        this.deps.onDeferredSelectionCleared?.(sessionId, settings);
      } catch (error) {
        this.deps.logger?.warn('pending credential switch: clear projection failed', { sessionId, error: String(error) });
      }
    }
  }

  async onTurnSettled(sessionId: string): Promise<void> {
    const target = this.pending.get(sessionId);
    if (!target || this.applying.has(sessionId)) return;
    if (target.deferredSelection && !this.deferredOwnerCurrent(target)) {
      this.clear(sessionId);
      return;
    }
    if (target.deferredSelection && this.deps.withDeferredSelectionLock) {
      try {
        await this.deps.withDeferredSelectionLock(sessionId, () => this.applyOnTurnSettled(sessionId, target));
      } catch (error) {
        this.deps.logger?.warn('deferred credential switch settlement interrupted', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      await this.applyOnTurnSettled(sessionId, target);
    }
  }

  private async applyOnTurnSettled(sessionId: string, target: PendingCredentialSwitch): Promise<void> {
    if (this.applying.has(sessionId) || !this.isCurrent(sessionId, target) || this.failedPiTargets.has(target)) return;
    if (target.deferredState && !getCurrentDbClientSnapshot()) return;
    if (target.agentKind === 'pi' && target.ownerEpoch &&
        this.deps.isPiOwnerCurrent?.(target.ownerEpoch) === false) {
      this.pending.delete(sessionId);
      this.clearRetry(sessionId);
      return;
    }
    const session = this.deps.maker
      .listActiveSessions()
      .find((candidate) => candidate.id === sessionId);
    if (session && isLocalSessionBusy(session, this.deps.isSessionInTurn)) return;

    this.applying.add(sessionId);
    try {
      if ((session?.agentKind ?? target.agentKind) === 'pi' && this.deps.applyPiPending) {
        const resolved = await this.resolveApplyRoute(target);
        if (this.pending.get(sessionId) !== target || !this.permitted(sessionId, target)) return;
        if (!resolved.apply) {
          await this.failPiPending(sessionId, target, new Error('Pi model route could not be revalidated'));
          return;
        }
        try {
          const outcome = await this.deps.applyPiPending(sessionId, target, {
            model: resolved.model ?? target.model,
            providerId: resolved.providerId,
          }, () => this.pending.get(sessionId) === target && this.piOwnerCurrent(target) && this.permitted(sessionId, target));
          if (outcome === 'deferred' || this.pending.get(sessionId) !== target || !this.piOwnerCurrent(target) || !this.permitted(sessionId, target)) return;
          this.pending.delete(sessionId);
          this.clearRetry(sessionId);
          const refreshOnly = target.selectionSource === 'agent' && !target.deferredSelection && !target.forceSessionRebuild;
          try {
            if (refreshOnly && this.deps.onQueueReleased) this.deps.onQueueReleased(sessionId, 'refreshed');
            else this.deps.onApplied?.(sessionId);
          } catch (error) {
            this.deps.logger?.warn('pending Pi switch queue wake failed', {
              sessionId, error: error instanceof Error ? error.message : String(error),
            });
          }
          try {
            this.deps.broadcastApplied?.({
              sessionId, model: resolved.model ?? target.model, providerId: resolved.providerId,
            });
          } catch (error) {
            this.deps.logger?.warn('pending Pi switch applied broadcast failed', {
              sessionId, error: error instanceof Error ? error.message : String(error),
            });
          }
        } catch (error) {
          await this.failPiPending(sessionId, target, error);
        }
        return;
      }
      if (target.deferredSelection) {
        const resolved = await this.resolveApplyRoute(target);
        if (!this.isCurrent(sessionId, target)) return;
        if (!resolved.apply || !session) {
          await this.finalizeApply(sessionId, target, resolved, 'turn end');
          return;
        }
      }
      if (session) {
        try {
          if (session.remoteHostId && target.forceSessionRebuild) {
            await withRehydrateCloseSuppressed(sessionId, () => this.deps.maker.closeSession(sessionId, 'runtime-refresh'));
          } else {
            await prepareLocalSessionCredentialModeSwitch({
              maker: this.deps.maker,
              sessionId,
              isSessionInTurn: this.deps.isSessionInTurn,
            });
          }
        } catch (err) {
          if (isCredentialModeSwitchBusyError(err)) {
            return;
          }
          if (target.deferredSelection) {
            await this.failDeferredSelection(sessionId, target);
            return;
          }
          if (target.forceSessionRebuild) {
            this.deps.logger?.warn('pending context reload failed; retaining pending configuration', {
              sessionId, error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          this.deps.logger?.warn('pending credential switch: close session failed; applying route anyway', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const latest = target.deferredSelection ? target : this.pending.get(sessionId);
      if (!latest || !this.isCurrent(sessionId, latest)) return;
      await this.finalizeApplyChecked(sessionId, latest, 'turn end');
    } finally {
      this.finishApplying(sessionId);
    }
  }

  private isCurrent(sessionId: string, target: PendingCredentialSwitch): boolean {
    return this.pending.get(sessionId) === target &&
      (!target.deferredSelection || this.deferredOwnerCurrent(target)) &&
      this.permitted(sessionId, target);
  }

  private async failPiPending(sessionId: string, target: PendingCredentialSwitch, error: unknown): Promise<void> {
    if (this.pending.get(sessionId) !== target || !this.permitted(sessionId, target)) return;
    if (!this.piOwnerCurrent(target)) {
      this.pending.delete(sessionId);
      this.clearRetry(sessionId);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.failedPiTargets.add(target);
    this.clearRetry(sessionId);
    this.deps.logger?.error?.('pending Pi model switch failed', { sessionId, error: message });
    let rollbackFailed = false;
    let restored = false;
    try {
      const rollback = async () => {
        if (this.pending.get(sessionId) !== target || !this.piOwnerCurrent(target) || !this.permitted(sessionId, target)) return;
        if (target.previousRoute && this.deps.persistRoute) {
          await this.deps.persistRoute(sessionId, target.previousRoute);
        }
        if (this.pending.get(sessionId) !== target || !this.piOwnerCurrent(target) || !this.permitted(sessionId, target)) return;
        if (target.previousRoute) setSessionProvider(sessionId, target.previousRoute.providerId);
        this.pending.delete(sessionId);
        restored = true;
      };
      if (this.deps.withPiSessionLock) await this.deps.withPiSessionLock(sessionId, rollback);
      else await rollback();
    } catch (rollbackError) {
      if (!this.permitted(sessionId, target)) {
        this.failedPiTargets.delete(target);
        return;
      }
      rollbackFailed = true;
      this.deps.logger?.error?.('pending Pi model switch rollback failed; queue remains gated', {
        sessionId, error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      });
    }
    if (!this.permitted(sessionId, target)) {
      this.failedPiTargets.delete(target);
      return;
    }
    if ((!restored && !rollbackFailed) ||
        (this.pending.has(sessionId) && this.pending.get(sessionId) !== target)) return;
    if (this.piOwnerCurrent(target)) {
      if (restored) {
        try {
          if (this.deps.onQueueReleased) this.deps.onQueueReleased(sessionId, 'released');
          else this.deps.onApplied?.(sessionId);
        } catch (wakeError) {
          this.deps.logger?.warn('pending Pi rollback queue wake failed', {
            sessionId, error: wakeError instanceof Error ? wakeError.message : String(wakeError),
          });
        }
      }
      try {
        this.deps.broadcastFailed?.({ sessionId, reason: rollbackFailed ? 'rollback-failed' : 'apply-failed' });
      } catch (broadcastError) {
        this.deps.logger?.warn('pending Pi failure broadcast failed', {
          sessionId, error: broadcastError instanceof Error ? broadcastError.message : String(broadcastError),
        });
      }
    }
  }

  private piOwnerCurrent(target: PendingCredentialSwitch): boolean {
    return !target.ownerEpoch || this.deps.isPiOwnerCurrent?.(target.ownerEpoch) !== false;
  }

  private deferredOwnerCurrent(target: PendingCredentialSwitch): boolean {
    const db = getCurrentDbClientSnapshot();
    return this.piOwnerCurrent(target) && (!target.deferredState || !db || target.deferredState.db.userId === db.userId);
  }

  onSessionClosed(sessionId: string): void {
    if (this.applying.has(sessionId)) return;
    const target = this.pending.get(sessionId);
    if (!target) return;
    if (this.failedPiTargets.has(target) || !this.permitted(sessionId, target)) return;
    if (target.deferredSelection || (target.agentKind === 'pi' && this.deps.applyPiPending)) {
      void this.onTurnSettled(sessionId);
      return;
    }
    this.applying.add(sessionId);
    void this.finalizeApplyChecked(sessionId, target, 'session close').finally(() => {
      this.finishApplying(sessionId);
    });
  }

  private async resolveApplyRoute(
    target: PendingCredentialSwitch,
  ): Promise<ResolvedCredentialRoute> {
    const { resolveRoute } = this.deps;
    if (!resolveRoute) return { providerId: target.providerId, apply: true };
    try {
      if (!target.agentKind) {
        for (const agent of ['claude-code', 'codex', 'pi'] as AgentKind[]) {
          const resolved = await resolveRoute(agent, target.model, target.providerId);
          if (
            resolved.model !== target.model ||
            resolved.providerId !== target.providerId ||
            resolved.degraded
          ) {
            return { providerId: null, apply: true };
          }
        }
        return { providerId: target.providerId, apply: true };
      }
      const resolved = await resolveRoute(target.agentKind, target.model, target.providerId, {
        desiredFastMode: target.deferredState?.written.fastMode ??
          target.deferredSelection?.fastMode ?? target.previousRoute?.fastMode ?? false,
      });
      if (!resolved.model) {
        if (target.deferredSelection) return { providerId: target.providerId, apply: false };
        if (target.previousRoute) {
          const prev = target.previousRoute;
          return {
            providerId: prev.providerId,
            ...(prev.model !== target.model
              ? {
                  model: prev.model,
                  ...(prev.effort ? { effort: prev.effort } : {}),
                  ...(prev.fastMode !== undefined ? { fastMode: prev.fastMode } : {}),
                }
              : {}),
            apply: true,
          };
        }
        return { providerId: null, apply: true };
      }
      if (resolved.model !== target.model) {
        return {
          providerId: resolved.providerId,
          model: resolved.model,
          ...(resolved.effort ? { effort: resolved.effort } : {}),
          ...(resolved.fastMode !== undefined ? { fastMode: resolved.fastMode } : {}),
          apply: true,
        };
      }
      return { providerId: resolved.providerId, apply: true };
    } catch (err) {
      this.deps.logger?.warn('pending credential switch revalidation failed; route not applied', {
        model: target.model,
        providerId: target.providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { providerId: target.providerId, apply: false };
    }
  }

  private async finalizeApplyChecked(
    sessionId: string,
    target: PendingCredentialSwitch,
    reason: string,
  ): Promise<void> {
    if (!this.deps.resolveRoute) {
      await this.finalizeApply(
        sessionId,
        target,
        { providerId: target.providerId, apply: true },
        reason,
      );
      return;
    }
    const resolved = await this.resolveApplyRoute(target);
    if (!this.isCurrent(sessionId, target)) return;
    await this.finalizeApply(sessionId, target, resolved, reason);
  }

  private async finalizeApply(
    sessionId: string,
    target: PendingCredentialSwitch,
    resolved: ResolvedCredentialRoute,
    reason: string,
  ): Promise<void> {
    if (resolved.apply) {
      const modelChanged = !!resolved.model && resolved.model !== target.model;
      const routeChanged = resolved.providerId !== target.providerId || modelChanged;
      if (this.deps.persistRoute && (routeChanged || this.deps.resolveRoute || target.deferredSelection)) {
        try {
          await this.deps.persistRoute(sessionId, {
            providerId: resolved.providerId,
            model: resolved.model ?? target.model,
            ...(modelChanged
              ? {
                  ...(resolved.effort ? { effort: resolved.effort } : {}),
                  ...(resolved.fastMode !== undefined ? { fastMode: resolved.fastMode } : {}),
                }
              : {}),
          });
        } catch (err) {
          if (!this.isCurrent(sessionId, target)) return;
          this.deps.logger?.error?.('pending credential switch: persist resolved route failed', {
            sessionId,
            providerId: resolved.providerId,
            model: resolved.model,
            error: err instanceof Error ? err.message : String(err),
          });
          if (target.deferredSelection && err instanceof CredentialRouteNotCommittedError) {
            await this.failDeferredSelection(sessionId, target, err.verifiedSettings);
          } else {
            if (target.deferredSelection && !(err instanceof CredentialSettlementDeferredError)) {
              this.unconfirmedWrites.add(target);
            }
            this.scheduleRetry(sessionId);
          }
          return;
        }
        if (!this.isCurrent(sessionId, target)) return;
      }
      if (getSessionProvider(sessionId) !== resolved.providerId) {
        setSessionProvider(sessionId, resolved.providerId);
      }
      this.deps.logger?.info(`pending credential switch applied on ${reason}`, {
        sessionId,
        model: resolved.model ?? target.model,
        providerId: resolved.providerId,
      });
    } else {
      if (target.deferredSelection) await this.failDeferredSelection(sessionId, target);
      else this.scheduleRetry(sessionId);
      return;
    }
    const refreshOnly = target.selectionSource === 'agent' && !target.deferredSelection && !target.forceSessionRebuild;
    this.releaseQueue(sessionId, { applied: true, refreshOnly });
    try {
      this.deps.broadcastApplied?.({
        sessionId,
        model: resolved.model ?? target.model,
        providerId: resolved.providerId,
      });
    } catch (err) {
      this.deps.logger?.warn('pending credential switch: applied broadcast failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async failDeferredSelection(
    sessionId: string,
    target: PendingCredentialSwitch,
    verifiedSettings?: VerifiedCredentialTaskRow,
  ): Promise<void> {
    if (!this.isCurrent(sessionId, target)) return;
    if (this.unconfirmedWrites.has(target) && !verifiedSettings) {
      this.scheduleRetry(sessionId);
      return;
    }
    const failure = await this.deps.readDeferredFailure?.(sessionId, target, verifiedSettings);
    if (!this.isCurrent(sessionId, target) || failure?.scopeChanged) return;
    if (failure?.taskRetired) {
      this.pending.delete(sessionId);
      this.clearRetry(sessionId);
      return;
    }
    if (this.deps.readDeferredFailure && !failure?.settings) {
      this.scheduleRetry(sessionId);
      return;
    }
    this.clear(sessionId, failure?.settings);
    this.wakeQueue(sessionId, { applied: false });
    try {
      this.deps.broadcastFailed?.({
        sessionId,
        reason: 'apply-failed',
        ...(failure?.retained ? { previousSettingsRetained: true } : {}),
      });
    } catch (error) {
      this.deps.logger?.warn('pending credential switch: failure broadcast failed', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private releaseQueue(sessionId: string, outcome: { applied: boolean; refreshOnly?: boolean } = { applied: false }): void {
    this.clear(sessionId);
    this.wakeQueue(sessionId, outcome);
  }

  private wakeQueue(sessionId: string, outcome?: { applied: boolean; refreshOnly?: boolean }): void {
    try {
      if (outcome?.applied === false && this.deps.onQueueReleased) {
        this.deps.onQueueReleased(sessionId, 'released');
      } else if (outcome?.refreshOnly === true && this.deps.onQueueReleased) {
        this.deps.onQueueReleased(sessionId, 'refreshed');
      } else {
        this.deps.onApplied?.(sessionId);
      }
    } catch (error) {
      this.deps.logger?.warn('pending credential switch: queue wake failed', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private scheduleRetry(sessionId: string): void {
    this.clearRetry(sessionId);
    const timer = setTimeout(() => {
      this.retryTimers.delete(sessionId);
      if (!this.pending.has(sessionId)) return;
      void this.onTurnSettled(sessionId).finally(() => {
        const target = this.pending.get(sessionId);
        if (target && !this.failedPiTargets.has(target) && !this.retryTimers.has(sessionId)) {
          this.scheduleRetry(sessionId);
        }
      });
    }, this.deps.retryDelayMs ?? PENDING_APPLY_RETRY_DELAY_MS);
    this.retryTimers.set(sessionId, timer);
  }

  private clearRetry(sessionId: string): void {
    const timer = this.retryTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(sessionId);
  }
}
