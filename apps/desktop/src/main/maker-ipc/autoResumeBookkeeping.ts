import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { snapshotTurnStallDiagnostics, type TurnStallDiagnostics } from '../turnStallDiagnostics.js';
import type { ReconnectHandoff } from '../../shared/agentInputQueue.js';
import type { BotGroupLaneTerminal } from './botGroupChatService.js';
import { readAcpUsageLimitAttribution } from '../../shared/usageLimitRecovery.js';

export type AutoResumeOutcome = 'succeeded' | 'failed';

export interface SuppressedTurnError extends TurnStallDiagnostics {
  errorInstanceId?: string;
  message?: string;
  reason?: string;
  sdkError?: string;
  providerId?: string;
  usageResetAt?: number;
  modelFallbackDetails?: string;
  reconnectHandoff?: ReconnectHandoff;
}

interface ModelFallbackHistory {
  priorFailures: readonly string[];
  activeModel: string;
}

export interface SuppressedTurnErrorOwner {
  generation: number;
  clientId: string;
}

export interface OrcaSuppressedTerminal {
  status: 'done' | 'error';
  finalText: string;
  diagnostic?: string;
  capture?: unknown;
}

interface SuppressedTurnErrorEntry {
  detail: SuppressedTurnError;
  attemptToken: number | null;
  deferredOwner: SuppressedTurnErrorOwner | null;
  orcaTerminal: OrcaSuppressedTerminal | null;
  groupTerminal: BotGroupLaneTerminal | null;
  retryOwnerClientId: string | null;
  islandReplacementPreviewed: boolean;
  replacementDispatching: boolean;
  modelGroupSwitch?: ModelFallbackHistory;
}

export interface AutoResumeScheduleAttempt {
  isCurrent: () => boolean;
}

export interface AutoResumeBookkeepingDeps {
  persistSuppressedError: (sessionId: string, detail: SuppressedTurnError) => string | undefined | void;
  surfaceSuppressedError?: (sessionId: string, detail: SuppressedTurnError) => void;
  finalizeOrcaSuppressedTerminal?: (
    sessionId: string,
    payload: OrcaSuppressedTerminal,
    restoredRecovery?: boolean,
  ) => void;
  finalizeBotGroupSuppressedTerminal?: (terminal: BotGroupLaneTerminal) => void;
  markOutcome: (sessionId: string, clientId: string, outcome: AutoResumeOutcome) => void;
  rollbackGuardPendingResume: (sessionId: string, attemptToken?: number) => void;
  abandonTakeover: (sessionId: string, message?: string, attemptToken?: number, persistId?: string, errorInstanceId?: string, modelFallbackDetails?: string) => void;
  onAutoResumeFailed?: (sessionId: string, attemptToken?: number) => void;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export class AutoResumeBookkeeping {
  private readonly suppressedErrors = new Map<string, SuppressedTurnErrorEntry>();

  private readonly pendingOutcomes = new Map<
    string,
    { clientId: string; attemptToken: number | null }
  >();

  private readonly switchedModelInputs = new Map<string, { clientId: string; token: number | null; history: ModelFallbackHistory }>();
  private readonly modelFallbackAttempts = new Map<string, { token: number; history: ModelFallbackHistory }>();

  private readonly currentAttempts = new Map<string, number>();

  private readonly suppressedErrorClients = new Map<string, string>();

  private readonly schedules = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout> | null;
      token: number;
      attemptToken: number | null;
      deadlineMs: number;
      fire: () => void;
    }
  >();

  private readonly failedTurnCompletionTails = new Map<string, number>();

  private scheduleSeq = 0;

  constructor(private readonly deps: AutoResumeBookkeepingDeps) {}

  beginAttempt(sessionId: string, attemptToken: number, failedClientId?: string): void {
    const switchedInput = this.switchedModelInputs.get(sessionId);
    const previous = this.suppressedErrors.get(sessionId);
    const history = failedClientId && switchedInput?.clientId === failedClientId
      ? switchedInput.history
      : failedClientId && previous?.replacementDispatching && previous.retryOwnerClientId === failedClientId
        ? this.modelFallbackHistoryForEntry(sessionId, previous)
        : undefined;
    this.switchedModelInputs.delete(sessionId);
    this.modelFallbackAttempts.delete(sessionId);
    if (history) this.modelFallbackAttempts.set(sessionId, { token: attemptToken, history });
    this.currentAttempts.set(sessionId, attemptToken);
    const suppressed = this.suppressedErrors.get(sessionId);
    if (suppressed?.attemptToken === null) suppressed.attemptToken = attemptToken;
  }

  noteModelGroupSwitch(
    sessionId: string,
    attemptToken: number,
    transition: { fromModel: string; toModel: string },
  ): void {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.attemptToken !== attemptToken) return;
    const history = this.modelFallbackAttempts.get(sessionId)?.history;
    const previousFailure = modelFailureDetail(transition.fromModel, entry.detail.message);
    if (!previousFailure) return;
    entry.modelGroupSwitch = {
      priorFailures: [...(history?.priorFailures ?? []), previousFailure],
      activeModel: transition.toModel,
    };
  }

  private modelFallbackHistoryForEntry(sessionId: string, entry: SuppressedTurnErrorEntry): ModelFallbackHistory | undefined {
    if (entry.modelGroupSwitch) return entry.modelGroupSwitch;
    const attempt = this.modelFallbackAttempts.get(sessionId);
    if (attempt && attempt.token === entry.attemptToken) return attempt.history;
    return undefined;
  }

  private rememberSwitchedInput(sessionId: string, entry: SuppressedTurnErrorEntry): void {
    const history = this.modelFallbackHistoryForEntry(sessionId, entry);
    if (history && entry.retryOwnerClientId) {
      this.switchedModelInputs.set(sessionId, { clientId: entry.retryOwnerClientId, token: entry.attemptToken, history });
    }
  }

  takeModelFallbackDetails(
    sessionId: string,
    clientId: string,
    message: string,
    attemptToken?: number,
  ): string | undefined {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.replacementDispatching && entry.retryOwnerClientId === clientId &&
        (attemptToken === undefined || entry.attemptToken === attemptToken)) {
      this.discardReplacementProvenByProviderEvent(sessionId);
    }
    const input = this.switchedModelInputs.get(sessionId);
    if (!input || input.clientId !== clientId || (attemptToken !== undefined && input.token !== attemptToken)) return;
    this.switchedModelInputs.delete(sessionId);
    return formatModelFailures(input.history, message);
  }

  isCurrentAttempt(sessionId: string, attemptToken: number): boolean {
    return this.currentAttempts.get(sessionId) === attemptToken;
  }

  stashSuppressedError(
    sessionId: string,
    data: unknown,
    attemptToken: number | null = null,
    deferredOwner: SuppressedTurnErrorOwner | null = null,
  ): void {
    const previous = this.suppressedErrors.get(sessionId);
    if (previous?.replacementDispatching) {
      this.suppressedErrors.delete(sessionId);
      this.suppressedErrorClients.delete(sessionId);
    } else {
      if (previous) {
        this.suppressedErrors.delete(sessionId);
        this.suppressedErrorClients.delete(sessionId);
        this.deps.persistSuppressedError(sessionId, previous.detail);
      }
    }
    const d = (data ?? {}) as SuppressedTurnError;
    this.suppressedErrors.set(sessionId, {
      attemptToken,
      deferredOwner,
      detail: {
        ...snapshotTurnStallDiagnostics(d),
        ...readAcpUsageLimitAttribution(d),
        ...(typeof d.errorInstanceId === 'string' ? { errorInstanceId: d.errorInstanceId } : {}),
        ...(typeof d.message === 'string' ? { message: d.message } : {}),
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
        ...(typeof d.sdkError === 'string' ? { sdkError: d.sdkError } : {}),
      },
      orcaTerminal: null,
      groupTerminal: null,
      retryOwnerClientId: null,
      islandReplacementPreviewed: false,
      replacementDispatching: false,
    });
    if (previous?.attemptToken !== null && previous?.attemptToken !== undefined) {
      this.releaseAttemptIfUnowned(sessionId, previous.attemptToken);
    }
  }

  stashOrcaSuppressedTerminal(sessionId: string, payload: OrcaSuppressedTerminal): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry) return false;
    entry.orcaTerminal = payload;
    return true;
  }

  stashBotGroupSuppressedTerminal(sessionId: string, terminal: BotGroupLaneTerminal): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry) return false;
    entry.groupTerminal = terminal;
    return true;
  }

  bindSuppressedErrorToClient(sessionId: string, attemptToken: number, clientId: string): void {
    const entry = this.suppressedErrors.get(sessionId);
    if (this.isCurrentAttempt(sessionId, attemptToken) && entry?.attemptToken === attemptToken) {
      this.suppressedErrorClients.set(sessionId, clientId);
      entry.retryOwnerClientId = clientId;
    }
  }

  hasPendingLifecycleForClient(sessionId: string, attemptToken: number, clientId: string): boolean {
    if (!this.isCurrentAttempt(sessionId, attemptToken)) return false;
    const entry = this.suppressedErrors.get(sessionId);
    const pending = this.pendingOutcomes.get(sessionId);
    return (
      this.suppressedErrorClients.get(sessionId) === clientId ||
      entry?.retryOwnerClientId === clientId ||
      (pending?.clientId === clientId && pending.attemptToken === attemptToken)
    );
  }

  claimSuppressedErrorForRetry(
    sessionId: string,
    clientId: string,
    source: 'manual' | 'auto' = 'auto',
  ): boolean {
    if (source === 'manual') this.cancelSchedule(sessionId);
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry) return false;
    if (entry.retryOwnerClientId !== null && entry.retryOwnerClientId !== clientId) return false;
    entry.retryOwnerClientId = clientId;
    return true;
  }

  isSuppressedErrorClaimedByRetry(sessionId: string, clientId: string | undefined): boolean {
    if (!clientId) return false;
    return this.suppressedErrors.get(sessionId)?.retryOwnerClientId === clientId;
  }

  markReplacementPreviewed(sessionId: string, clientId: string): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.retryOwnerClientId !== clientId) return false;
    entry.islandReplacementPreviewed = true;
    return true;
  }

  markReplacementDispatching(sessionId: string, clientId: string): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.retryOwnerClientId !== clientId) return false;
    entry.replacementDispatching = true;
    return true;
  }

  rollbackReplacementPreview(sessionId: string, clientId: string): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.retryOwnerClientId !== clientId) return false;
    entry.islandReplacementPreviewed = false;
    entry.replacementDispatching = false;
    return true;
  }

  flushSuppressedError(
    sessionId: string,
    opts?: {
      attemptToken?: number;
      deferredOwner?: SuppressedTurnErrorOwner;
      force?: boolean;
    },
  ): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry) return false;
    if (!opts?.force) {
      const currentAttemptToken = this.currentAttempts.get(sessionId);
      if (opts?.attemptToken !== undefined) {
        if (entry.attemptToken !== opts.attemptToken) return false;
      } else if (opts?.deferredOwner === undefined && currentAttemptToken !== undefined) {
        return false;
      }
      if (
        opts?.deferredOwner !== undefined &&
        !sameSuppressedTurnErrorOwner(entry.deferredOwner, opts.deferredOwner)
      ) {
        return false;
      }
    }
    return this.releaseSuppressedError(sessionId, false);
  }

  surfaceSuppressedError(
    sessionId: string,
    opts?: {
      reconnectHandoff?: ReconnectHandoff;
      attemptToken?: number;
      deferredOwner?: SuppressedTurnErrorOwner;
      force?: boolean;
      restoredRecovery?: boolean;
    },
  ): boolean {
    if (opts && !this.canReleaseSuppressedError(sessionId, opts)) return false;
    return this.releaseSuppressedError(
      sessionId,
      true,
      opts?.reconnectHandoff,
      opts?.restoredRecovery === true,
    );
  }

  private canReleaseSuppressedError(
    sessionId: string,
    opts: {
      attemptToken?: number;
      deferredOwner?: SuppressedTurnErrorOwner;
      force?: boolean;
    },
  ): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry || opts.force) return Boolean(entry);
    const currentAttemptToken = this.currentAttempts.get(sessionId);
    if (opts.attemptToken !== undefined && entry.attemptToken !== opts.attemptToken) return false;
    if (
      opts.deferredOwner !== undefined &&
      !sameSuppressedTurnErrorOwner(entry.deferredOwner, opts.deferredOwner)
    ) {
      return false;
    }
    if (
      opts.attemptToken === undefined &&
      opts.deferredOwner === undefined &&
      currentAttemptToken !== undefined
    ) {
      return false;
    }
    return true;
  }

  private releaseSuppressedError(
    sessionId: string,
    surfaceError: boolean,
    reconnectHandoff?: ReconnectHandoff,
    restoredRecovery = false,
  ): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry) return false;
    const attemptToken = entry.attemptToken;
    const orcaTerminal = entry.orcaTerminal;
    this.suppressedErrors.delete(sessionId);
    this.suppressedErrorClients.delete(sessionId);
    if (reconnectHandoff && entry.detail.reason === 'codex_reconnect_stalled') entry.detail.reconnectHandoff = reconnectHandoff;
    this.deps.persistSuppressedError(sessionId, entry.detail);
    if (surfaceError) this.deps.surfaceSuppressedError?.(sessionId, entry.detail);
    this.releaseOrcaSuppressedTerminal(sessionId, orcaTerminal, surfaceError, restoredRecovery);
    if (surfaceError && entry.groupTerminal) this.deps.finalizeBotGroupSuppressedTerminal?.(entry.groupTerminal);
    if (attemptToken !== null) this.releaseAttemptIfUnowned(sessionId, attemptToken);
    return true;
  }

  private releaseOrcaSuppressedTerminal(
    sessionId: string,
    payload: OrcaSuppressedTerminal | null,
    surfaceError: boolean,
    restoredRecovery = false,
  ): void {
    if (!surfaceError || !payload) return;
    this.deps.finalizeOrcaSuppressedTerminal?.(sessionId, payload, restoredRecovery);
  }

  private releaseSuppressedErrorForRetry(
    sessionId: string,
    clientId: string,
    disposition: 'flush' | 'surface' | 'discard',
  ): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.retryOwnerClientId !== clientId) return false;
    if (disposition === 'discard') {
      const attemptToken = entry.attemptToken;
      this.rememberSwitchedInput(sessionId, entry);
      this.suppressedErrors.delete(sessionId);
      this.suppressedErrorClients.delete(sessionId);
      if (attemptToken !== null) this.releaseAttemptIfUnowned(sessionId, attemptToken);
      return true;
    }
    const surface = disposition === 'surface';
    return this.releaseSuppressedError(sessionId, surface, undefined, surface);
  }

  flushSuppressedErrorForRetry(sessionId: string, clientId: string): boolean {
    return this.releaseSuppressedErrorForRetry(sessionId, clientId, 'flush');
  }

  surfaceSuppressedErrorForRetry(sessionId: string, clientId: string): boolean {
    return this.releaseSuppressedErrorForRetry(sessionId, clientId, 'surface');
  }

  discardSuppressedErrorForRetry(sessionId: string, clientId: string): boolean {
    return this.releaseSuppressedErrorForRetry(sessionId, clientId, 'discard');
  }

  discardReplacementProvenByProviderEvent(sessionId: string): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.replacementDispatching !== true) return false;
    const attemptToken = entry.attemptToken;
    this.rememberSwitchedInput(sessionId, entry);
    this.suppressedErrors.delete(sessionId);
    this.suppressedErrorClients.delete(sessionId);
    if (attemptToken !== null) this.releaseAttemptIfUnowned(sessionId, attemptToken);
    return true;
  }

  discardSuppressedError(sessionId: string, attemptToken?: number): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    if (attemptToken !== undefined) {
      if (!this.isCurrentAttempt(sessionId, attemptToken)) return false;
      if (entry && entry.attemptToken !== attemptToken) return false;
    }
    this.suppressedErrors.delete(sessionId);
    this.suppressedErrorClients.delete(sessionId);
    const ownerToken = entry?.attemptToken ?? attemptToken;
    if (ownerToken !== undefined) this.releaseAttemptIfUnowned(sessionId, ownerToken);
    return true;
  }

  hasSuppressedError(sessionId: string): boolean {
    return this.suppressedErrors.has(sessionId);
  }

  takeDeferredError(
    sessionId: string,
    owner: SuppressedTurnErrorOwner,
  ): Pick<SuppressedTurnErrorEntry, 'detail' | 'orcaTerminal' | 'groupTerminal'> | null {
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry || entry.attemptToken !== null || !sameSuppressedTurnErrorOwner(entry.deferredOwner, owner)) return null;
    this.suppressedErrors.delete(sessionId);
    this.suppressedErrorClients.delete(sessionId);
    return { detail: entry.detail, orcaTerminal: entry.orcaTerminal, groupTerminal: entry.groupTerminal };
  }

  noteFailedTurnCompletionTail(sessionId: string, generation: number): void {
    this.failedTurnCompletionTails.set(sessionId, generation);
  }

  consumeFailedTurnCompletionTail(sessionId: string, generation?: number): boolean {
    const noted = this.failedTurnCompletionTails.get(sessionId);
    if (noted === undefined) return false;
    if (typeof generation !== 'number') return false;
    if (generation === noted) {
      this.failedTurnCompletionTails.delete(sessionId);
      return true;
    }
    if (generation > noted) this.failedTurnCompletionTails.delete(sessionId);
    return false;
  }

  clearFailedTurnCompletionTail(sessionId: string): void {
    this.failedTurnCompletionTails.delete(sessionId);
  }

  hasFailedTurnCompletionTail(sessionId: string): boolean {
    return this.failedTurnCompletionTails.has(sessionId);
  }

  shouldSuppressAgentIslandCompletionTail(sessionId: string): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    return entry !== undefined && !entry.islandReplacementPreviewed;
  }

  shouldSuppressAgentIslandError(sessionId: string): boolean {
    const entry = this.suppressedErrors.get(sessionId);
    return entry !== undefined && !entry.replacementDispatching;
  }

  supersedeUnclaimedErrorForUserIntervention(sessionId: string): boolean {
    this.switchedModelInputs.delete(sessionId);
    this.modelFallbackAttempts.delete(sessionId);
    const cancelled = this.cancelSchedule(sessionId);
    if (!cancelled) {
      const attemptToken = this.currentAttempts.get(sessionId);
      if (attemptToken !== undefined) {
        this.deps.rollbackGuardPendingResume(sessionId, attemptToken);
      }
    }
    const entry = this.suppressedErrors.get(sessionId);
    if (!entry || entry.retryOwnerClientId !== null) return false;
    return this.flushSuppressedError(sessionId, { force: true });
  }

  finalizeSuppressedError(
    sessionId: string,
    attemptOrOptions:
      | number
      | { surfaceError?: boolean; surfaceBanner?: boolean; restoredRecovery?: boolean },
    maybeOptions?: { surfaceBanner: boolean; restoredRecovery?: boolean },
  ): boolean {
    const token = typeof attemptOrOptions === 'number' ? attemptOrOptions : undefined;
    const surfaceError =
      typeof attemptOrOptions === 'number'
        ? maybeOptions?.surfaceBanner === true
        : attemptOrOptions.surfaceError === true || attemptOrOptions.surfaceBanner === true;
    const restoredRecovery =
      typeof attemptOrOptions === 'number'
        ? maybeOptions?.restoredRecovery === true
        : attemptOrOptions.restoredRecovery === true;
    if (token !== undefined && !this.isCurrentAttempt(sessionId, token)) return false;

    if (token !== undefined) this.settleOutcome(sessionId, token, 'failed');
    else this.settleOutcome(sessionId, 'failed');

    const entry = this.suppressedErrors.get(sessionId);
    const ownsEntry = token === undefined || entry?.attemptToken === token;
    let detail = ownsEntry ? entry?.detail : undefined;
    const fallback = this.modelFallbackAttempts.get(sessionId);
    if (surfaceError && fallback && fallback.token === entry?.attemptToken && detail) {
      const modelFallbackDetails = formatModelFailures(fallback.history, detail.message);
      if (modelFallbackDetails) detail = { ...detail, modelFallbackDetails };
    }
    if (fallback?.token === token) this.modelFallbackAttempts.delete(sessionId);
    const orcaTerminal = ownsEntry ? (entry?.orcaTerminal ?? null) : null;
    const entryAttemptToken = ownsEntry ? (entry?.attemptToken ?? null) : null;
    let persistedErrorId: string | undefined;
    if (ownsEntry) {
      this.suppressedErrors.delete(sessionId);
      this.suppressedErrorClients.delete(sessionId);
      if (detail) {
        const persisted = this.deps.persistSuppressedError(sessionId, detail);
        if (typeof persisted === 'string' && persisted) persistedErrorId = persisted;
        if (surfaceError) this.deps.surfaceSuppressedError?.(sessionId, detail);
      }
      this.releaseOrcaSuppressedTerminal(sessionId, orcaTerminal, surfaceError, restoredRecovery);
      if (surfaceError && entry?.groupTerminal) this.deps.finalizeBotGroupSuppressedTerminal?.(entry.groupTerminal);
    }
    this.deps.abandonTakeover(
      sessionId,
      surfaceError ? detail?.message : undefined,
      token,
      surfaceError ? persistedErrorId : undefined,
      ...(surfaceError && detail?.modelFallbackDetails && persistedErrorId
        ? [detail.errorInstanceId, detail.modelFallbackDetails] as const
        : surfaceError && detail?.errorInstanceId ? [detail.errorInstanceId] as const : []),
    );
    this.deps.log?.('auto-resume bookkeeping failed', {
      sessionId,
      attemptToken: token ?? null,
      cause: 'finalized',
      surfaceError,
    });
    this.deps.onAutoResumeFailed?.(sessionId, token);
    if (entryAttemptToken !== null) this.releaseAttemptIfUnowned(sessionId, entryAttemptToken);
    if (token !== undefined) this.releaseAttemptIfUnowned(sessionId, token);
    return true;
  }

  registerPendingOutcome(
    sessionId: string,
    attemptOrClientId: number | string,
    maybeClientId?: string,
  ): void {
    const attemptToken = typeof attemptOrClientId === 'number' ? attemptOrClientId : null;
    const clientId = typeof attemptOrClientId === 'string' ? attemptOrClientId : maybeClientId;
    if (!clientId) return;
    if (attemptToken !== null && !this.isCurrentAttempt(sessionId, attemptToken)) return;
    this.pendingOutcomes.set(sessionId, { clientId, attemptToken });
  }

  releasePendingOutcome(
    sessionId: string,
    attemptOrClientId: number | string,
    maybeClientId?: string,
  ): void {
    const attemptToken = typeof attemptOrClientId === 'number' ? attemptOrClientId : null;
    const clientId = typeof attemptOrClientId === 'string' ? attemptOrClientId : maybeClientId;
    const pending = this.pendingOutcomes.get(sessionId);
    if (!clientId || pending?.clientId !== clientId) return;
    if (attemptToken !== null && pending.attemptToken !== attemptToken) return;
    this.pendingOutcomes.delete(sessionId);
    if (attemptToken !== null) this.releaseAttemptIfUnowned(sessionId, attemptToken);
  }

  isPendingOutcomeClientId(sessionId: string, clientId: string): boolean {
    return this.pendingOutcomes.get(sessionId)?.clientId === clientId;
  }

  settleOutcome(
    sessionId: string,
    attemptOrOutcome: number | AutoResumeOutcome,
    maybeOutcome?: AutoResumeOutcome,
  ): boolean {
    const attemptToken = typeof attemptOrOutcome === 'number' ? attemptOrOutcome : null;
    const outcome = typeof attemptOrOutcome === 'number' ? maybeOutcome : attemptOrOutcome;
    if (!outcome) return false;
    const pending = this.pendingOutcomes.get(sessionId);
    if (!pending) return false;
    if (attemptToken !== null && pending.attemptToken !== attemptToken) return false;
    this.pendingOutcomes.delete(sessionId);
    this.deps.markOutcome(sessionId, pending.clientId, outcome);
    if (attemptToken !== null) this.releaseAttemptIfUnowned(sessionId, attemptToken);
    return true;
  }

  settleOutcomeForClient(
    sessionId: string,
    attemptToken: number,
    clientId: string,
    outcome: AutoResumeOutcome,
  ): boolean {
    const pending = this.pendingOutcomes.get(sessionId);
    if (pending?.clientId !== clientId || pending.attemptToken !== attemptToken) {
      return false;
    }
    return this.settleOutcome(sessionId, attemptToken, outcome);
  }

  abandonUnconfirmedPersistedResume(
    sessionId: string,
    attemptToken: number,
    clientId: string,
  ): boolean {
    if (!this.isCurrentAttempt(sessionId, attemptToken)) return false;
    const pending = this.pendingOutcomes.get(sessionId);
    const entry = this.suppressedErrors.get(sessionId);
    if (pending && (pending.clientId !== clientId || pending.attemptToken !== attemptToken)) {
      return false;
    }
    if (entry?.retryOwnerClientId && entry.retryOwnerClientId !== clientId) return false;
    if (!pending && entry?.retryOwnerClientId !== clientId) return false;
    const orcaTerminal = entry?.orcaTerminal ?? null;
    this.settleOutcomeForClient(sessionId, attemptToken, clientId, 'failed');
    this.discardSuppressedErrorForRetry(sessionId, clientId);
    this.discardSuppressedError(sessionId, attemptToken);
    this.releaseOrcaSuppressedTerminal(sessionId, orcaTerminal, true);
    if (entry?.groupTerminal) this.deps.finalizeBotGroupSuppressedTerminal?.(entry.groupTerminal);
    this.deps.rollbackGuardPendingResume(sessionId, attemptToken);
    this.deps.log?.('auto-resume bookkeeping failed', {
      sessionId,
      attemptToken,
      cause: 'unconfirmed',
      clientId,
    });
    this.deps.onAutoResumeFailed?.(sessionId, attemptToken);
    this.releaseAttemptIfUnowned(sessionId, attemptToken);
    return true;
  }

  private releaseAttemptIfUnowned(sessionId: string, attemptToken: number): void {
    if (this.currentAttempts.get(sessionId) !== attemptToken) return;
    const pending = this.pendingOutcomes.get(sessionId);
    if (pending?.attemptToken === attemptToken) return;
    const entry = this.suppressedErrors.get(sessionId);
    if (entry?.attemptToken === attemptToken) return;
    this.currentAttempts.delete(sessionId);
  }

  schedule(
    sessionId: string,
    attemptOrDelayMs: number,
    delayOrRun: number | ((attempt: AutoResumeScheduleAttempt) => void | Promise<void>),
    maybeRun?: (attempt: AutoResumeScheduleAttempt) => void | Promise<void>,
  ): void {
    const tokenized = typeof delayOrRun === 'number';
    const attemptToken = tokenized
      ? attemptOrDelayMs
      : (this.currentAttempts.get(sessionId) ?? null);
    const delayMs = tokenized ? delayOrRun : attemptOrDelayMs;
    const run = tokenized ? maybeRun : delayOrRun;
    if (typeof run !== 'function') return;
    this.supersedeSchedule(sessionId);
    const token = ++this.scheduleSeq;
    const fire = () => {
      const scheduled = this.schedules.get(sessionId);
      if (scheduled?.token !== token || scheduled.attemptToken !== attemptToken) {
        this.deps.log?.('interrupted-turn auto-resume callback superseded; ignoring', {
          sessionId,
        });
        return;
      }
      if (tokenized) {
        scheduled.timer = null;
        const attempt: AutoResumeScheduleAttempt = {
          isCurrent: () =>
            this.schedules.get(sessionId)?.token === token &&
            this.currentAttempts.get(sessionId) === attemptToken,
        };
        const complete = () => {
          const stillOwnsSchedule = this.schedules.get(sessionId)?.token === token;
          if (!stillOwnsSchedule) return;
          this.schedules.delete(sessionId);
          if (attemptToken !== null) this.releaseAttemptIfUnowned(sessionId, attemptToken);
        };
        try {
          const result = (run as (attempt: AutoResumeScheduleAttempt) => void | Promise<void>)(
            attempt,
          );
          if (result && typeof (result as Promise<void>).then === 'function') {
            void Promise.resolve(result).then(complete, (error: unknown) => {
              complete();
              this.deps.log?.('interrupted-turn auto-resume callback rejected', {
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          } else complete();
        } catch (error) {
          complete();
          this.deps.log?.('interrupted-turn auto-resume callback threw', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      scheduled.timer = null;
      const attempt: AutoResumeScheduleAttempt = {
        isCurrent: () => this.schedules.get(sessionId)?.token === token,
      };
      const complete = () => {
        if (this.schedules.get(sessionId)?.token !== token) return;
        this.schedules.delete(sessionId);
      };
      try {
        const result = run(attempt);
        if (result && typeof result.then === 'function') {
          void Promise.resolve(result).then(complete, (error: unknown) => {
            complete();
            this.deps.log?.('interrupted-turn auto-resume callback rejected', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } else {
          complete();
        }
      } catch (error) {
        complete();
        this.deps.log?.('interrupted-turn auto-resume callback threw', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const deadlineMs = performance.now() + delayMs;
    const timer = setTimeout(fire, delayMs);
    this.schedules.set(sessionId, { timer, token, attemptToken, deadlineMs, fire });
  }

  private supersedeSchedule(sessionId: string): void {
    const scheduled = this.schedules.get(sessionId);
    if (!scheduled) return;
    if (scheduled.timer !== null) clearTimeout(scheduled.timer);
    this.schedules.delete(sessionId);
    this.deps.log?.('interrupted-turn auto-resume schedule superseded by a newer one', {
      sessionId,
    });
  }

  cancelSchedule(sessionId: string): boolean {
    const scheduled = this.schedules.get(sessionId);
    if (!scheduled) return false;
    if (scheduled.timer !== null) clearTimeout(scheduled.timer);
    this.schedules.delete(sessionId);
    if (scheduled.attemptToken === null) this.deps.rollbackGuardPendingResume(sessionId);
    else this.deps.rollbackGuardPendingResume(sessionId, scheduled.attemptToken);
    if (scheduled.attemptToken !== null) {
      this.releaseAttemptIfUnowned(sessionId, scheduled.attemptToken);
    }
    this.deps.log?.('interrupted-turn auto-resume attempt cancelled', { sessionId });
    return true;
  }

  hasSchedule(sessionId: string): boolean {
    return this.schedules.has(sessionId);
  }

  hasLiveSchedule(sessionId: string, attemptToken: number): boolean {
    const scheduled = this.schedules.get(sessionId);
    return (
      scheduled?.attemptToken === attemptToken &&
      this.currentAttempts.get(sessionId) === attemptToken
    );
  }

  hasWaitingSchedule(sessionId: string, attemptToken: number): boolean {
    const scheduled = this.schedules.get(sessionId);
    return (
      scheduled?.attemptToken === attemptToken &&
      scheduled.timer !== null &&
      this.currentAttempts.get(sessionId) === attemptToken
    );
  }

  rescheduleWaitingDelay(
    sessionId: string,
    attemptToken: number,
    nextDelayMs: number,
  ): boolean {
    const scheduled = this.schedules.get(sessionId);
    if (
      !scheduled ||
      scheduled.attemptToken !== attemptToken ||
      scheduled.timer === null ||
      this.currentAttempts.get(sessionId) !== attemptToken
    ) {
      return false;
    }
    const delayMs = Math.max(1, nextDelayMs);
    const now = performance.now();
    const deadlineMs = now + delayMs;
    if (deadlineMs >= scheduled.deadlineMs) return false;
    const previousDelayMs = scheduled.deadlineMs - now;
    clearTimeout(scheduled.timer);
    scheduled.timer = setTimeout(scheduled.fire, delayMs);
    scheduled.deadlineMs = deadlineMs;
    this.deps.log?.('interrupted-turn auto-resume delay shortened', {
      sessionId,
      attemptToken,
      previousDelayMs,
      nextDelayMs: delayMs,
    });
    return true;
  }

  teardown(sessionId: string): void {
    this.switchedModelInputs.delete(sessionId);
    this.modelFallbackAttempts.delete(sessionId);
    const attemptToken =
      this.currentAttempts.get(sessionId) ??
      this.pendingOutcomes.get(sessionId)?.attemptToken ??
      null;
    const hadState =
      attemptToken !== null ||
      this.suppressedErrors.has(sessionId) ||
      this.schedules.has(sessionId) ||
      this.pendingOutcomes.has(sessionId);
    this.flushSuppressedError(sessionId, { force: true });
    const hadSchedule = this.cancelSchedule(sessionId);
    if (!hadSchedule && attemptToken !== null) {
      this.deps.rollbackGuardPendingResume(sessionId, attemptToken);
    }
    this.deps.abandonTakeover(sessionId);
    if (attemptToken !== null) this.settleOutcome(sessionId, attemptToken, 'failed');
    else this.settleOutcome(sessionId, 'failed');
    this.currentAttempts.delete(sessionId);
    this.suppressedErrorClients.delete(sessionId);
    this.failedTurnCompletionTails.delete(sessionId);
    if (hadState) {
      this.deps.log?.('auto-resume bookkeeping failed', {
        sessionId,
        attemptToken,
        cause: 'teardown',
        hadSchedule,
      });
    }
    this.deps.onAutoResumeFailed?.(sessionId, attemptToken ?? undefined);
  }
}

function sameSuppressedTurnErrorOwner(
  left: SuppressedTurnErrorOwner | null,
  right: SuppressedTurnErrorOwner,
): boolean {
  return left?.generation === right.generation && left.clientId === right.clientId;
}

export interface OrcaWorkerTerminalSkipInput {
  isContinuationBoundary: boolean;
  stashedThisErrorEvent: boolean;
  eventType: string;
  isPairedFailedTurnDone: boolean;
  isFailedTurnCompletionTail: boolean;
  hasSuppressedError: boolean;
  isAutoResumePending: boolean;
  isAutoResumeDeferred: boolean;
}

export function shouldSkipOrcaWorkerTerminal(input: OrcaWorkerTerminalSkipInput): boolean {
  if (input.isContinuationBoundary) return true;
  if (input.stashedThisErrorEvent) return true;
  if (input.eventType !== 'done') return false;
  return (
    input.isPairedFailedTurnDone ||
    input.isFailedTurnCompletionTail ||
    input.hasSuppressedError ||
    input.isAutoResumePending ||
    input.isAutoResumeDeferred
  );
}

function formatModelFailures(history: ModelFallbackHistory, message?: string): string | undefined {
  const failure = modelFailureDetail(history.activeModel, message);
  return failure ? [...history.priorFailures, failure].join('\n\n') : undefined;
}

function modelFailureDetail(model: string, message: string | undefined): string | undefined {
  if (!model || !message) return undefined;
  return `${redactSensitiveText(model).replace(/[\r\n]/g, ' ').slice(0, 256)}: ${redactSensitiveText(message).slice(0, 4_000)}`;
}
