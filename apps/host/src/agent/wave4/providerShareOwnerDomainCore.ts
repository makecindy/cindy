import { isProviderSharePeer } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { RemoteAgentHost } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  createOwnerInboundJointSession,
  type OwnerInboundJointActiveSession,
  type OwnerInboundJointDelegationPort,
  type OwnerInboundJointGuests,
  type OwnerInboundJointSession,
  type OwnerInboundJointSessionDeps,
  type OwnerInboundJointSource,
} from './providerShareOwnerInboundJointCore.js';

type Check = () => void;

export interface ActiveKeyedSourceCache<TActive extends object, TValue, TScope = undefined> {
  get(
    active: TActive | null | undefined,
    build: (active: TActive) => TValue | null,
    scope?: TScope,
    sameScope?: (prev: TScope | undefined, next: TScope | undefined) => boolean,
  ): TValue | null;
  peek(): TValue | null;
  invalidate(): void;
}

export function createActiveKeyedSourceCache<
  TActive extends object,
  TValue,
  TScope = undefined,
>(): ActiveKeyedSourceCache<TActive, TValue, TScope> {
  let entry: { readonly active: TActive; readonly scope: TScope | undefined; readonly value: TValue } | null = null;
  return {
    get(active, build, scope, sameScope) {
      if (!active) {
        entry = null;
        return null;
      }
      if (entry?.active === active && (sameScope ? sameScope(entry.scope, scope) : Object.is(entry.scope, scope))) {
        return entry.value;
      }
      const value = build(active);
      if (value === null) {
        entry = null;
        return null;
      }
      entry = { active, scope, value };
      return value;
    },
    peek() {
      return entry?.value ?? null;
    },
    invalidate() {
      entry = null;
    },
  };
}

export interface OwnerDomainGuestBinding {
  readonly usage: OwnerInboundJointSource['usage'] & {
    preload(): Promise<void>;
    transact: (...args: never[]) => Promise<unknown>;
    withWriter: (...args: never[]) => Promise<unknown>;
    openUsage: (...args: never[]) => unknown;
  };
  scope(): { key: string; ownerScope: string; ownerDeviceId: string } | null;
  captureWritable(): Check;
  reconcileLinked: (...args: never[]) => Promise<void>;
  handover: { generation(): number; pending(): boolean; settle(check: Check): Promise<void> };
}

export interface OwnerDomainService<
  TActive extends OwnerInboundJointActiveSession = OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests = OwnerInboundJointGuests,
  THandoverStep = unknown,
> extends OwnerInboundJointSource {
  current(): TActive | null | undefined;
  readonly guests?: TGuests;
  start(): Promise<boolean>;
  stop(): Promise<boolean>;
  handover(step: THandoverStep): Promise<boolean>;
  close(): Promise<void>;
}

export interface OwnerDomainDelegationHandle<TDelegation = unknown, TLease = unknown> {
  readonly signal: AbortSignal;
  readonly delegation: TDelegation;
  readonly lease: TLease;
  readonly port: OwnerInboundJointDelegationPort;
}

export interface OwnerDomainInboundControl {
  noteGenerationChange(
    host: Pick<RemoteAgentHost, 'revalidateModelAccess' | 'abortControllers' | 'abortReshare'>,
    force?: boolean,
  ): Promise<boolean>;
  enforceAccessChange(host: Pick<RemoteAgentHost, 'revalidateModelAccess' | 'abortControllers' | 'abortReshare'>): Promise<void>;
}

export interface OwnerDomainCleanupOptions {
  readonly maxRetries?: number;
  readonly retryDelayMs?: number | ((attempt: number) => number);
  scheduleTimer?(fn: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimer?(handle: ReturnType<typeof setTimeout>): void;
}

export interface OwnerDomainCleanupResult {
  readonly ok: boolean;
  readonly rotated: boolean;
  readonly pending: boolean;
  readonly attempts: number;
  readonly error?: unknown;
}

export interface OwnerDomainCleanupState {
  readonly pending: boolean;
  readonly pendingAccessChange: boolean;
  readonly pendingGenerationChange: boolean;
  readonly retryScheduled: boolean;
  readonly attempts: number;
  readonly failures: number;
  readonly lastError: unknown;
}

export interface OwnerDomainDeps<
  TActive extends OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests,
  TAttribution,
  TBinding,
  TService extends OwnerDomainService<TActive, TGuests, THandoverStep>,
  THandoverStep,
  TAccessLifecycle,
  TAccessInput,
  TExecutionInput,
  TJournalInput,
  TDelegation,
  TLease,
  TInbound extends OwnerDomainInboundControl,
> {
  readonly factories: {
    wireShares(guests: (attribution: TAttribution, binding: TBinding) => TGuests): TService;
    createGuestRuntime(input: {
      readonly binding: TBinding;
      readonly attribution: TAttribution;
      runHost(): RemoteAgentHost | null;
      access(lifecycle: TAccessLifecycle): ProviderShareAccessPort;
      execution(): TExecutionInput | null;
      journal(): TJournalInput | null;
      warn(message: string): void;
    }): TGuests;
    createOwnerAccess(live: () => TAccessInput | null): ProviderShareAccessPort;
    createDelegationSession?(input: {
      readonly active: TActive;
      readonly signal: AbortSignal;
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
      isCurrent(): boolean;
    }): OwnerDomainDelegationHandle<TDelegation, TLease> | null;
    createInbound(live: () => OwnerInboundJointSession | null): TInbound;
  };
  readonly sources: {
    ownerScope(): string;
    ownerDeviceId(): string | null | undefined;
    readonly models: OwnerInboundJointSessionDeps['models'];
    policyRevision(): number;
    isProfileHeld?(): boolean;
    modelAvailable(providerId: string, model: string): boolean;
    buildAccessInput(input: {
      readonly active: TActive;
      readonly lifecycle: TAccessLifecycle;
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
    }): TAccessInput | null;
    buildExecutionInput(input: {
      readonly active: TActive;
      readonly attribution: TAttribution;
      readonly binding: TBinding;
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
    }): TExecutionInput | null;
    buildJournalInput(input: {
      readonly active: TActive;
      readonly attribution: TAttribution;
      readonly binding: TBinding;
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
    }): TJournalInput | null;
    warn(message: string): void;
  };
  readonly cleanup?: OwnerDomainCleanupOptions;
}

export interface ProviderShareOwnerDomain<
  TActive extends OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests,
  TService extends OwnerDomainService<TActive, TGuests, THandoverStep>,
  THandoverStep,
  TDelegation,
  TLease,
  TInbound extends OwnerDomainInboundControl,
> {
  readonly service: TService;
  readonly session: { live(): OwnerInboundJointSession | null };
  readonly inbound: TInbound;
  attachRunHost(host: RemoteAgentHost | null): void;
  currentDelegation(): OwnerDomainDelegationHandle<TDelegation, TLease> | null;
  syncAccess(options?: { readonly force?: boolean }): Promise<OwnerDomainCleanupResult>;
  cleanupState(): OwnerDomainCleanupState;
  syncGeneration(): Promise<boolean>;
  start(): Promise<boolean>;
  stop(): Promise<boolean>;
  handover(step: THandoverStep): Promise<boolean>;
  close(): Promise<OwnerDomainCleanupResult>;
}

export function createProviderShareOwnerDomainCore<
  TActive extends OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests,
  TAttribution,
  TBinding,
  TService extends OwnerDomainService<TActive, TGuests, THandoverStep>,
  THandoverStep,
  TAccessLifecycle,
  TAccessInput,
  TExecutionInput,
  TJournalInput,
  TDelegation,
  TLease,
  TInbound extends OwnerDomainInboundControl,
>(
  deps: OwnerDomainDeps<
    TActive,
    TGuests,
    TAttribution,
    TBinding,
    TService,
    THandoverStep,
    TAccessLifecycle,
    TAccessInput,
    TExecutionInput,
    TJournalInput,
    TDelegation,
    TLease,
    TInbound
  >,
): ProviderShareOwnerDomain<TActive, TGuests, TService, THandoverStep, TDelegation, TLease, TInbound> {
  let closed = false;
  let inFlightTransition = false;
  let retiringActive: TActive | null = null;
  let attachedRunHost: RemoteAgentHost | null = null;
  let service: TService | undefined;
  let closeServiceTask: Promise<void> | null = null;
  let inFlightClose: Promise<OwnerDomainCleanupResult> | null = null;
  let closeCleanupDone = false;

  type IdentityScope = { readonly ownerScope: string; readonly ownerDeviceId: string };
  type AccessCacheScope = IdentityScope & { readonly lifecycle: TAccessLifecycle };
  type ObservedScope = IdentityScope & {
    readonly active: TActive;
    readonly policyRevision: number;
    readonly runtimeKey: string | null;
  };
  const TRANSIENT_HOLD_DENIALS = new Set([
    'host-scope-stale',
    'host-not-running',
    'snapshot-not-loaded',
  ]);
  const DEFINITE_DELEGATION_DENIALS = new Set([
    'delegation-revoked',
    'delegation-expired',
    'delegation-blocked',
    'delegation-owner-revoked',
    'remote-control-off',
    'provider-not-remote',
  ]);
  const sameIdentityScope = (a: IdentityScope | undefined, b: IdentityScope | undefined) =>
    !!a && !!b && a.ownerScope === b.ownerScope && a.ownerDeviceId === b.ownerDeviceId;
  const sameAccessScope = (a: AccessCacheScope | undefined, b: AccessCacheScope | undefined) =>
    sameIdentityScope(a, b) && a?.lifecycle === b?.lifecycle;

  const accessCache = createActiveKeyedSourceCache<TActive, TAccessInput, AccessCacheScope>();
  const executionCache = createActiveKeyedSourceCache<TActive, TExecutionInput, IdentityScope>();
  const journalCache = createActiveKeyedSourceCache<TActive, TJournalInput, IdentityScope>();

  let lastCleanedScope: ObservedScope | null = null;
  let delegationEntry: {
    readonly active: TActive;
    readonly ownerScope: string;
    readonly ownerDeviceId: string;
    readonly controller: AbortController;
    readonly handle: OwnerDomainDelegationHandle<TDelegation, TLease>;
  } | null = null;

  function invalidateCaches(): void {
    accessCache.invalidate();
    executionCache.invalidate();
    journalCache.invalidate();
  }

  function abortDelegation(): void {
    if (!delegationEntry) return;
    const old = delegationEntry;
    delegationEntry = null;
    old.controller.abort();
  }

  function readIdentity(): IdentityScope | null {
    const ownerScope = deps.sources.ownerScope();
    const ownerDeviceId = deps.sources.ownerDeviceId();
    if (!ownerScope || !ownerDeviceId) return null;
    return { ownerScope, ownerDeviceId };
  }

  function currentLiveActive(): TActive | null {
    if (closed) {
      lastCleanedScope = null;
      return null;
    }
    const active = service?.current() ?? null;
    if (!active || active === retiringActive) {
      lastCleanedScope = null;
      return null;
    }
    return active;
  }

  function isActiveWritable(active: TActive | null): boolean {
    if (!active) return false;
    try {
      return active.writable() === true;
    } catch {
      return false;
    }
  }

  function snapshotWritableScope(active: TActive | null): ObservedScope | null {
    if (closed || !active || active === retiringActive || service?.isAttached?.() === false) {
      return null;
    }
    if (!isActiveWritable(active)) return null;
    let identity: IdentityScope | null;
    try {
      identity = readIdentity();
    } catch {
      return null;
    }
    if (!identity) return null;
    let policyRevision: number;
    try {
      policyRevision = deps.sources.policyRevision();
    } catch {
      return null;
    }
    if (!Number.isSafeInteger(policyRevision)) return null;
    let runtimeKey: string | null = null;
    try {
      runtimeKey = active.command.lifecycle.runtimeKey();
    } catch {
      return null;
    }
    if (!runtimeKey) return null;
    return {
      active,
      ownerScope: identity.ownerScope,
      ownerDeviceId: identity.ownerDeviceId,
      policyRevision,
      runtimeKey,
    };
  }

  function isTemporaryHold(active: TActive | null, needForce: boolean): boolean {
    if (closed || needForce || !active) return false;
    if (wiredService.isAttached?.() === false) return false;
    if (!lastCleanedScope || lastCleanedScope.runtimeKey === null) return false;
    if (isActiveWritable(active)) return false;
    const hasHeldSource = typeof deps.sources.isProfileHeld === 'function';
    const activeAliveFn = typeof (active as { alive?: unknown }).alive === 'function'
      ? (active as unknown as { alive(): boolean }).alive
      : null;
    if (!hasHeldSource && !activeAliveFn) return false;
    if (hasHeldSource) {
      try {
        if (deps.sources.isProfileHeld!() !== true) return false;
      } catch {
        return false;
      }
    }
    if (activeAliveFn) {
      try {
        if (activeAliveFn.call(active) !== true) return false;
      } catch {
        return false;
      }
    }
    let identity: IdentityScope | null;
    try {
      identity = readIdentity();
    } catch {
      return false;
    }
    if (
      !identity
      || lastCleanedScope.active !== active
      || lastCleanedScope.ownerScope !== identity.ownerScope
      || lastCleanedScope.ownerDeviceId !== identity.ownerDeviceId
    ) {
      return false;
    }
    let policyRevision: number;
    try {
      policyRevision = deps.sources.policyRevision();
    } catch {
      return false;
    }
    if (!Number.isSafeInteger(policyRevision) || policyRevision !== lastCleanedScope.policyRevision) {
      return false;
    }
    let liveRuntimeKey: string | null = null;
    try {
      liveRuntimeKey = active.command.lifecycle.runtimeKey();
    } catch {
      return false;
    }
    if (liveRuntimeKey !== null && liveRuntimeKey !== lastCleanedScope.runtimeKey) {
      return false;
    }
    return true;
  }

  function isDefinitelyRevokedDuringHold(
    controller: string,
    delegationPort: OwnerInboundJointDelegationPort | null,
  ): boolean {
    if (!isProviderSharePeer(controller)) return false;
    const liveDelegation = delegationPort && !delegationPort.signal.aborted ? delegationPort : null;
    if (liveDelegation) {
      try {
        if (liveDelegation.guestAccess(controller) !== null) return false;
      } catch {}
    }
    const access = wiredService.guests?.admission.access;
    if (access) {
      try {
        if (access.guestAccess(controller) !== null) return false;
      } catch {}
    }
    if (liveDelegation?.denial) {
      try {
        const denial = liveDelegation.denial(controller);
        if (denial !== null && DEFINITE_DELEGATION_DENIALS.has(denial)) return true;
      } catch {}
    }
    if (access?.denial) {
      try {
        const denial = access.denial(controller);
        if (denial !== null && !TRANSIENT_HOLD_DENIALS.has(denial)) return true;
      } catch {}
    }
    return false;
  }

  async function enforceHoldRevocations(
    host: RemoteAgentHost,
    delegationPort: OwnerInboundJointDelegationPort | null,
  ): Promise<void> {
    await host.abortControllers(controller => isDefinitelyRevokedDuringHold(controller, delegationPort));
  }

  function syncDelegation(active: TActive | null | undefined): OwnerDomainDelegationHandle<TDelegation, TLease> | null {
    if (closed || !active || active === retiringActive || !deps.factories.createDelegationSession) {
      abortDelegation();
      return null;
    }
    const identity = readIdentity();
    if (!identity) {
      abortDelegation();
      return null;
    }
    if (
      delegationEntry
      && delegationEntry.active === active
      && delegationEntry.ownerScope === identity.ownerScope
      && delegationEntry.ownerDeviceId === identity.ownerDeviceId
      && !delegationEntry.controller.signal.aborted
      && !delegationEntry.handle.signal.aborted
      && !delegationEntry.handle.port.signal.aborted
    ) {
      return delegationEntry.handle;
    }
    abortDelegation();
    const writable = isActiveWritable(active);
    if (!writable) {
      return null;
    }
    const controller = new AbortController();
    let handle: OwnerDomainDelegationHandle<TDelegation, TLease> | null = null;
    try {
      handle = deps.factories.createDelegationSession({
        active,
        signal: controller.signal,
        ownerScope: identity.ownerScope,
        ownerDeviceId: identity.ownerDeviceId,
        isCurrent: () =>
          !closed
          && !controller.signal.aborted
          && (!handle || (!handle.signal.aborted && !handle.port.signal.aborted))
          && currentLiveActive() === active
          && deps.sources.ownerScope() === identity.ownerScope
          && deps.sources.ownerDeviceId() === identity.ownerDeviceId,
      });
    } catch (error) {
      controller.abort();
      throw error;
    }
    if (!handle || handle.signal.aborted || handle.port.signal.aborted) {
      controller.abort();
      return null;
    }
    const onHandleAbort = () => {
      if (delegationEntry?.controller === controller) delegationEntry = null;
      controller.abort();
    };
    handle.signal.addEventListener('abort', onHandleAbort, { once: true, signal: controller.signal });
    if (handle.port.signal !== handle.signal) {
      handle.port.signal.addEventListener('abort', onHandleAbort, { once: true, signal: controller.signal });
    }
    delegationEntry = {
      active,
      ownerScope: identity.ownerScope,
      ownerDeviceId: identity.ownerDeviceId,
      controller,
      handle,
    };
    return handle;
  }

  service = deps.factories.wireShares((attribution, binding) =>
    deps.factories.createGuestRuntime({
      attribution,
      binding,
      runHost: () => attachedRunHost,
      access: lifecycle => deps.factories.createOwnerAccess(() => {
        const active = currentLiveActive();
        const identity = active ? readIdentity() : null;
        if (!active || !identity) {
          accessCache.invalidate();
          return null;
        }
        return accessCache.get(
          active,
          current => deps.sources.buildAccessInput({
            active: current,
            lifecycle,
            ownerScope: identity.ownerScope,
            ownerDeviceId: identity.ownerDeviceId,
          }),
          { ...identity, lifecycle },
          sameAccessScope,
        );
      }),
      execution: () => {
        const active = currentLiveActive();
        const identity = active ? readIdentity() : null;
        if (!active || !identity) {
          executionCache.invalidate();
          return null;
        }
        return executionCache.get(
          active,
          current => deps.sources.buildExecutionInput({
            active: current,
            attribution,
            binding,
            ownerScope: identity.ownerScope,
            ownerDeviceId: identity.ownerDeviceId,
          }),
          identity,
          sameIdentityScope,
        );
      },
      journal: () => {
        const active = currentLiveActive();
        const identity = active ? readIdentity() : null;
        if (!active || !identity) {
          journalCache.invalidate();
          return null;
        }
        return journalCache.get(
          active,
          current => deps.sources.buildJournalInput({
            active: current,
            attribution,
            binding,
            ownerScope: identity.ownerScope,
            ownerDeviceId: identity.ownerDeviceId,
          }),
          identity,
          sameIdentityScope,
        );
      },
      warn: deps.sources.warn,
    }));

  const wiredService = service;
  const liveJoint: OwnerInboundJointSource = {
    isAttached: () => !closed && (wiredService.isAttached?.() ?? true),
    current: () => currentLiveActive(),
    authority: wiredService.authority,
    usage: wiredService.usage,
    get guests() {
      return wiredService.guests;
    },
  };
  const session = createOwnerInboundJointSession({
    joint: liveJoint,
    ownerScope: deps.sources.ownerScope,
    ownerDeviceId: deps.sources.ownerDeviceId,
    models: deps.sources.models,
    policyRevision: deps.sources.policyRevision,
    modelAvailable: deps.sources.modelAvailable,
    delegation: () => {
      try {
        return syncDelegation(currentLiveActive())?.port ?? null;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        deps.sources.warn(`Provider share owner delegation sync failed (session): ${detail}`);
        return null;
      }
    },
  });
  const inbound = deps.factories.createInbound(session.live);

  const rawMaxRetries = deps.cleanup?.maxRetries ?? 3;
  const maxRetries = Number.isFinite(rawMaxRetries) ? Math.max(0, Math.floor(rawMaxRetries)) : 3;
  const computeRetryDelayMs = (attempt: number): number => {
    const configured = deps.cleanup?.retryDelayMs;
    const raw = typeof configured === 'function'
      ? configured(attempt)
      : typeof configured === 'number'
        ? configured
        : Math.min(100 * 2 ** Math.max(0, attempt - 1), 1_000);
    return Number.isFinite(raw) && raw >= 0 ? raw : Math.min(100 * 2 ** Math.max(0, attempt - 1), 1_000);
  };
  const scheduleRetryTimer = (fn: () => void, delayMs: number): ReturnType<typeof setTimeout> => {
    if (deps.cleanup?.scheduleTimer) return deps.cleanup.scheduleTimer(fn, delayMs);
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    return timer;
  };
  const clearRetryTimer = (handle: ReturnType<typeof setTimeout>): void => {
    if (deps.cleanup?.clearTimer) {
      deps.cleanup.clearTimer(handle);
      return;
    }
    clearTimeout(handle);
  };

  let requestedAccessVersion = 0;
  let completedAccessVersion = 0;
  let requestedGenerationVersion = 0;
  let completedGenerationVersion = 0;
  let requestedForceVersion = 0;
  let completedForceVersion = 0;
  let delegationSyncPending = false;
  let forceSwappedHost = false;
  let latestReason = 'access';
  let consecutiveFailures = 0;
  let totalFailures = 0;
  let totalAttempts = 0;
  let lastCleanupError: unknown = undefined;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCleanup: Promise<OwnerDomainCleanupResult> | null = null;

  function hasPendingAccess(): boolean {
    return requestedAccessVersion > completedAccessVersion;
  }

  function hasPendingGeneration(): boolean {
    return requestedGenerationVersion > completedGenerationVersion || requestedForceVersion > completedForceVersion;
  }

  function hasPendingCleanup(): boolean {
    return hasPendingAccess() || hasPendingGeneration() || delegationSyncPending;
  }

  function cancelRetry(): void {
    if (retryTimer === null) return;
    const handle = retryTimer;
    retryTimer = null;
    clearRetryTimer(handle);
  }

  function readCleanupState(): OwnerDomainCleanupState {
    const pendingAccessChange = hasPendingAccess();
    const pendingGenerationChange = hasPendingGeneration();
    return {
      pending: pendingAccessChange || pendingGenerationChange || delegationSyncPending,
      pendingAccessChange,
      pendingGenerationChange,
      retryScheduled: retryTimer !== null,
      attempts: totalAttempts,
      failures: totalFailures,
      lastError: lastCleanupError,
    };
  }

  function scheduleBoundedRetry(reason: string): void {
    if (!attachedRunHost || !hasPendingCleanup()) return;
    if (consecutiveFailures > maxRetries) return;
    cancelRetry();
    const retryReason = reason.startsWith('retry:') ? reason : `retry:${reason}`;
    const delayMs = computeRetryDelayMs(consecutiveFailures);
    retryTimer = scheduleRetryTimer(() => {
      retryTimer = null;
      void runCleanup(retryReason);
    }, delayMs);
  }

  function syncDelegationTracked(active: TActive | null): OwnerDomainDelegationHandle<TDelegation, TLease> | null {
    try {
      const handle = syncDelegation(active);
      if (handle !== null || closed || !active || !deps.factories.createDelegationSession || isActiveWritable(active)) {
        delegationSyncPending = false;
      }
      return handle;
    } catch (error) {
      delegationSyncPending = true;
      throw error;
    }
  }

  function runCleanup(reason: string): Promise<OwnerDomainCleanupResult> {
    if (inFlightCleanup) return inFlightCleanup;
    if (!hasPendingCleanup()) {
      cancelRetry();
      return Promise.resolve({ ok: true, rotated: false, pending: false, attempts: totalAttempts });
    }
    if (!attachedRunHost) {
      try {
        syncDelegationTracked(currentLiveActive());
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        deps.sources.warn(`Provider share owner delegation sync failed (${reason}): ${detail}`);
      }
      cancelRetry();
      return Promise.resolve({ ok: true, rotated: false, pending: hasPendingCleanup(), attempts: totalAttempts });
    }
    let activeReason = reason;
    let settled = false;
    let task!: Promise<OwnerDomainCleanupResult>;
    task = (async (): Promise<OwnerDomainCleanupResult> => {
      let rotatedAny = false;
      try {
        while (hasPendingCleanup()) {
          const host: RemoteAgentHost | null = attachedRunHost;
          if (!host) {
            try {
              syncDelegationTracked(currentLiveActive());
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              deps.sources.warn(`Provider share owner delegation sync failed (${activeReason}): ${detail}`);
            }
            cancelRetry();
            return { ok: true, rotated: rotatedAny, pending: hasPendingCleanup(), attempts: totalAttempts };
          }
          cancelRetry();
          const targetAccess = requestedAccessVersion;
          const targetGen = requestedGenerationVersion;
          const targetForce = requestedForceVersion;
          const needForce = targetForce > completedForceVersion || forceSwappedHost;
          const needAccess = targetAccess > completedAccessVersion;
          const needGeneration = targetGen > completedGenerationVersion || needForce;
          totalAttempts++;
          const active = currentLiveActive();
          let delegationError: unknown;
          let hasDelegationError = false;
          try {
            syncDelegationTracked(active);
          } catch (error) {
            delegationError = error;
            hasDelegationError = true;
          }
          try {
            if (isTemporaryHold(active, needForce)) {
              if (needAccess) {
                await enforceHoldRevocations(host, delegationEntry?.handle.port ?? null);
              }
              if (attachedRunHost !== host) {
                activeReason = latestReason;
                continue;
              }
              if (
                requestedAccessVersion > targetAccess
                || requestedGenerationVersion > targetGen
                || requestedForceVersion > targetForce
              ) {
                activeReason = latestReason;
                continue;
              }
              if (hasDelegationError) {
                throw delegationError;
              }
              consecutiveFailures = 0;
              lastCleanupError = undefined;
              cancelRetry();
              return { ok: true, rotated: rotatedAny, pending: hasPendingCleanup(), attempts: totalAttempts };
            }
            const cleanedCandidate = needGeneration ? snapshotWritableScope(active) : undefined;
            const forceGeneration = needForce || (active !== null && !isActiveWritable(active));
            let rotated = false;
            if (needGeneration) {
              rotated = await inbound.noteGenerationChange(host, forceGeneration ? true : undefined);
              if (rotated) rotatedAny = true;
            }
            if (!rotated && needAccess) {
              await inbound.enforceAccessChange(host);
            }
            if (attachedRunHost !== host) {
              if (rotated || forceGeneration) forceSwappedHost = true;
              activeReason = latestReason;
              continue;
            }
            if (needGeneration) {
              lastCleanedScope = cleanedCandidate ?? null;
            }
            if (targetAccess > completedAccessVersion) completedAccessVersion = targetAccess;
            if (targetGen > completedGenerationVersion) completedGenerationVersion = targetGen;
            if (targetForce > completedForceVersion) completedForceVersion = targetForce;
            forceSwappedHost = false;
            if (hasDelegationError) {
              throw delegationError;
            }
            consecutiveFailures = 0;
            lastCleanupError = undefined;
            activeReason = latestReason;
          } catch (error) {
            totalFailures++;
            consecutiveFailures++;
            lastCleanupError = error;
            if (hasDelegationError && error !== delegationError) {
              const delegDetail = delegationError instanceof Error ? delegationError.message : String(delegationError);
              deps.sources.warn(`Provider share owner delegation sync failed (${activeReason}): ${delegDetail}`);
            }
            const detail = error instanceof Error ? error.message : String(error);
            deps.sources.warn(`Provider share owner cleanup failed (${activeReason}, attempt=${consecutiveFailures}/${maxRetries + 1}): ${detail}`);
            const hostSwapped = attachedRunHost !== null && attachedRunHost !== host;
            const superseded = requestedAccessVersion > targetAccess
              || requestedGenerationVersion > targetGen
              || requestedForceVersion > targetForce;
            if ((hostSwapped || superseded) && attachedRunHost !== null) {
              consecutiveFailures = 0;
              activeReason = latestReason;
              continue;
            }
            scheduleBoundedRetry(latestReason);
            return {
              ok: false,
              rotated: rotatedAny,
              pending: hasPendingCleanup(),
              attempts: totalAttempts,
              error,
            };
          }
        }
        cancelRetry();
        return { ok: true, rotated: rotatedAny, pending: false, attempts: totalAttempts };
      } finally {
        settled = true;
        if (inFlightCleanup === task) inFlightCleanup = null;
      }
    })();
    if (!settled) {
      inFlightCleanup = task;
    }
    return task;
  }

  function requestCleanup(kind: 'access' | 'generation' | 'close', force = false): Promise<OwnerDomainCleanupResult> {
    if (kind === 'access') {
      requestedAccessVersion++;
      requestedGenerationVersion++;
    } else if (kind === 'generation') {
      requestedGenerationVersion++;
    } else {
      requestedGenerationVersion++;
      requestedForceVersion++;
    }
    if (force) requestedForceVersion++;
    latestReason = kind;
    consecutiveFailures = 0;
    cancelRetry();
    return runCleanup(kind);
  }

  async function finalizeTransition(): Promise<void> {
    await requestCleanup('generation', false);
  }

  async function syncGeneration(): Promise<boolean> {
    const result = await requestCleanup('generation', false);
    return result.rotated;
  }

  return {
    service: wiredService,
    session,
    inbound,
    attachRunHost(host) {
      attachedRunHost = host;
      if (!host) {
        cancelRetry();
        return;
      }
      if (hasPendingCleanup()) {
        consecutiveFailures = 0;
        void runCleanup('attach-run-host');
      }
    },
    currentDelegation() {
      const handle = syncDelegationTracked(currentLiveActive());
      if (!hasPendingCleanup()) {
        cancelRetry();
        consecutiveFailures = 0;
        lastCleanupError = undefined;
      }
      return handle;
    },
    syncAccess(options) {
      return requestCleanup('access', options?.force === true);
    },
    cleanupState: readCleanupState,
    syncGeneration,
    async start() {
      if (closed) return false;
      if (inFlightTransition) return wiredService.start();
      try {
        return await wiredService.start();
      } finally {
        if (!closed && !inFlightTransition) await finalizeTransition();
      }
    },
    async stop() {
      if (closed || inFlightTransition) return wiredService.stop();
      inFlightTransition = true;
      const previous = wiredService.current() ?? null;
      retiringActive = previous;
      let started = false;
      try {
        const promise = wiredService.stop();
        started = true;
        lastCleanedScope = null;
        abortDelegation();
        invalidateCaches();
        return await promise;
      } finally {
        if (retiringActive === previous) retiringActive = null;
        inFlightTransition = false;
        if (started && !closed) await finalizeTransition();
      }
    },
    async handover(step) {
      if (closed || inFlightTransition) return wiredService.handover(step);
      inFlightTransition = true;
      const previous = wiredService.current() ?? null;
      retiringActive = previous;
      let started = false;
      try {
        const promise = wiredService.handover(step);
        started = true;
        lastCleanedScope = null;
        abortDelegation();
        invalidateCaches();
        return await promise;
      } finally {
        if (retiringActive === previous) retiringActive = null;
        inFlightTransition = false;
        if (started && !closed) await finalizeTransition();
      }
    },
    close() {
      if (inFlightClose) return inFlightClose;
      if (closed && closeCleanupDone && !hasPendingCleanup()) {
        return Promise.resolve({ ok: true, rotated: false, pending: false, attempts: totalAttempts });
      }
      let settled = false;
      let task!: Promise<OwnerDomainCleanupResult>;
      task = (async (): Promise<OwnerDomainCleanupResult> => {
        try {
          closed = true;
          retiringActive = wiredService.current() ?? null;
          lastCleanedScope = null;
          abortDelegation();
          invalidateCaches();
          let serviceError: unknown;
          let hasServiceError = false;
          if (!closeServiceTask) {
            closeServiceTask = Promise.resolve().then(() => wiredService.close());
            try {
              await closeServiceTask;
            } catch (error) {
              serviceError = error;
              hasServiceError = true;
            } finally {
              retiringActive = null;
              abortDelegation();
              invalidateCaches();
            }
          } else {
            try {
              await closeServiceTask;
            } catch {
            } finally {
              retiringActive = null;
              abortDelegation();
              invalidateCaches();
            }
          }
          const cleanup = await requestCleanup('close', false);
          if (cleanup.ok && !cleanup.pending) {
            closeCleanupDone = true;
          }
          if (hasServiceError) throw serviceError;
          return cleanup;
        } finally {
          settled = true;
          if (inFlightClose === task) inFlightClose = null;
        }
      })();
      if (!settled) {
        inFlightClose = task;
      }
      return task;
    },
  };
}
