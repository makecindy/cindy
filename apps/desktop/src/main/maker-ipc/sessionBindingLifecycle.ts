import type { Session, SessionStatus } from '@cindy/maker-core';

export function persistedLocalAcpSessionId(
  session: Pick<Session, 'id' | 'agentKind' | 'agentDeviceId' | 'remoteHostId' | 'sdkSessionId'>,
) {
  if (session.agentKind !== 'acp' || session.agentDeviceId || session.remoteHostId) return null;
  const id = session.sdkSessionId;
  if (!id || id === '<pending>' || id === '<failed>' || id.length > 4096 || /[\r\n\0]/.test(id)) return null;
  return {
    sessionId: session.id,
    event: { type: 'session_id', data: id },
    sdkSessionIdPersisted: true,
  };
}

type BindingSession = Pick<Session, 'id' | 'onStatusChange' | 'setInteractionListener'>;

export interface SessionBindingRegistration<S extends BindingSession> {
  readonly session: S;
  readonly disposers: Array<() => void>;
}

export interface SessionBindingLifecycleDeps<S extends BindingSession, CloseContext> {
  log: { warn(message: string, context: Record<string, unknown>): void };
  restoreInteractionListener(session: S): void;
  beforeReplace(session: S): void;
  onBind(session: S): void;
  broadcastStatus(session: S, status: SessionStatus): void;
  captureCloseContext(session: S): CloseContext;
  cleanupClosedSession(session: S, context: CloseContext): void;
  beforeCloseTeardown(session: S, context: CloseContext): void;
  finalizeClosedSession(session: S, context: CloseContext): void;
}

export function createSessionBindingLifecycle<S extends BindingSession, CloseContext>(
  deps: SessionBindingLifecycleDeps<S, CloseContext>,
) {
  const bindings = new Map<string, SessionBindingRegistration<S>>();

  function beginBinding(session: S): SessionBindingRegistration<S> | null {
    const existing = bindings.get(session.id);
    if (existing?.session === session) {
      deps.restoreInteractionListener(session);
      return null;
    }
    if (existing) {
      deps.beforeReplace(existing.session);
      for (const dispose of existing.disposers) dispose();
      existing.session.setInteractionListener(null);
    }
    deps.onBind(session);
    const registration: SessionBindingRegistration<S> = { session, disposers: [] };
    bindings.set(session.id, registration);
    return registration;
  }

  function releaseRegistration(registration: SessionBindingRegistration<S>): void {
    const { session } = registration;
    if (bindings.get(session.id) !== registration) return;
    const context = deps.captureCloseContext(session);
    try {
      deps.cleanupClosedSession(session, context);
    } catch (err) {
      deps.log.warn('session close cleanup failed; forcing idle reconciliation', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      deps.beforeCloseTeardown(session, context);
      bindings.delete(session.id);
      for (const dispose of registration.disposers) {
        try {
          dispose();
        } catch (err) {
          deps.log.warn('session disposer failed during close teardown', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      try {
        session.setInteractionListener(null);
      } catch (err) {
        deps.log.warn('session interaction listener teardown failed', {
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      deps.finalizeClosedSession(session, context);
    }
  }

  function attachStatusListener(registration: SessionBindingRegistration<S>): void {
    const { session } = registration;
    registration.disposers.push(
      session.onStatusChange((status) => {
        if (bindings.get(session.id)?.session !== session) return;
        try {
          deps.broadcastStatus(session, status);
        } catch (err) {
          deps.log.warn('session status broadcast failed', {
            sessionId: session.id,
            status,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (status !== 'closed') return;

        releaseRegistration(registration);
      }),
    );
  }

  return {
    beginBinding,
    attachStatusListener,
    releaseForOwnerBoundary(): void {
      for (const registration of [...bindings.values()]) releaseRegistration(registration);
    },
    getSession: (sessionId: string): S | undefined => bindings.get(sessionId)?.session,
  };
}

export interface SessionCloseCleanupActions {
  cleanupInteractions(): void;
  preserveAutoResume(): void;
  resetAutoResume(): void;
  shouldPreserveInputBoundary(): boolean;
  closeInputCoordinator(options: {
    preserveInputBoundary: boolean;
    preserveAutoResumeIntent: boolean;
  }): void;
  cleanupRuntimeState(): void;
}

export function createSessionCloseTeardown<S extends Pick<Session, 'id'>>(deps: {
  clearCompactRuntimeRefresh(session: S): void;
  cancelDirectAbortReconciliation(sessionId: string): void;
  clearPendingFailedTurnPersist(sessionId: string): void;
  isRehydrateCloseSuppressed(sessionId: string): boolean;
  getProviderGroupSwitchHoldId(sessionId: string): number | null | undefined;
  hasPendingProviderGroupContinuation(sessionId: string): boolean;
  clearDeferredProductTurnFailure(
    sessionId: string,
    session: S,
    options: { preserveRecovery: boolean },
  ): void;
}): (session: S, context?: { preserveAutoResumeIntent: boolean } | null) => void {
  return (session, context) => {
    deps.clearCompactRuntimeRefresh(session);
    deps.cancelDirectAbortReconciliation(session.id);
    deps.clearPendingFailedTurnPersist(session.id);
    deps.clearDeferredProductTurnFailure(session.id, session, {
      preserveRecovery: context?.preserveAutoResumeIntent === true ||
        (deps.isRehydrateCloseSuppressed(session.id) &&
        deps.getProviderGroupSwitchHoldId(session.id) != null) ||
        deps.hasPendingProviderGroupContinuation(session.id),
    });
  };
}

export function runSessionCloseCleanup(
  preserveAutoResumeIntent: boolean,
  actions: SessionCloseCleanupActions,
): void {
  actions.cleanupInteractions();
  if (preserveAutoResumeIntent) actions.preserveAutoResume();
  else actions.resetAutoResume();
  actions.closeInputCoordinator({
    preserveInputBoundary: actions.shouldPreserveInputBoundary(),
    preserveAutoResumeIntent,
  });
  actions.cleanupRuntimeState();
}

export function finalizeSessionClose(
  settlesDirectAbort: boolean,
  actions: {
    clearTurnState(): void;
    notifyGoalIdle(): void;
    cancelGoalResume(): void;
  },
): void {
  actions.clearTurnState();
  if (settlesDirectAbort) actions.notifyGoalIdle();
  else actions.cancelGoalResume();
}
