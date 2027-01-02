import { isDataOwnerPushStamp } from '../../../shared/dataOwnerPush';
import {
  GUEST_ADOPTION_DECISION_REQUIRED,
  GUEST_ADOPTION_FAILED,
  GUEST_ADOPTION_OBSERVE,
  type GuestAdoptionDecision,
} from '../../../shared/guestAdoption';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Outlet, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { LocalDbFatalScreen } from '@/components/error/LocalDbFatalScreen';
import { GuestAdoptionPrompt, type GuestAdoptionView } from '@/components/auth/GuestAdoptionPrompt';
import { BetaRecoveryStartup } from '@/components/beta-recovery/BetaRecoveryHistory';
import { useOptionalConfirmDialog, type ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { hasLocalRunningTask, promptRunningTaskInterruption, runAccountLeave } from '@/lib/accountLeaveNotice';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';

const log = createLogger('LocalDbGate');
const shownDbSlimmingResultIds = new Set<string>();

type GateDecision =
  | { phase: 'checking' }
  | { phase: 'ready' }
  | { phase: 'guest-adoption'; view: GuestAdoptionView }
  | { phase: 'fatal'; code?: string; message?: string; pendingRecovery?: boolean };

const MAX_DECISION_RETRIES = 2;
const DECISION_RETRY_DELAY_MS = 1_000;
const GUEST_ADOPTION_WAIT_MS = 1_500;
const ADOPTION_STARTED: Extract<GuestAdoptionView, { kind: 'adopting' }> = { kind: 'adopting', phase: null, fraction: 0, resumed: false };

function isDerivedWindow(): boolean {
  return isSecondaryWindow() || isSidebarWindow();
}

function acceptsAdoptionProgress(decision: GateDecision): boolean {
  return decision.phase === 'checking'
    || (decision.phase === 'guest-adoption' && decision.view.kind === 'adopting');
}
const CHECKING_DECISION: GateDecision = { phase: 'checking' };

export function LocalDbGate() {
  const { t } = useTranslation();
  const { dataOwnerId, dataOwnerGeneration, mode, logout, exitLocalMode, user } = useAuth();
  const { reportLocalDbGate } = useAppShellCover();
  const confirmDialog = useOptionalConfirmDialog();
  const navigate = useNavigate();
  const [result, setResult] = useState<{
    dataOwnerId: string | null; generation: number; decision: GateDecision;
  } | null>(null);
  const decision = result && result.dataOwnerId === dataOwnerId && result.generation === dataOwnerGeneration
    ? result.decision : CHECKING_DECISION;
  const setDecision = useCallback((next: GateDecision) => {
    setResult({ dataOwnerId, generation: dataOwnerGeneration, decision: next });
  }, [dataOwnerId, dataOwnerGeneration]);
  const [retryNonce, setRetryNonce] = useState(0);
  const retryCountRef = useRef(0);
  const recoveryRequestRef = useRef<import('../../../shared/dataOwnerPush').DataOwnerPushStamp | undefined>(undefined);
  const previousOwnerRef = useRef<{ id: string | null; generation: number } | null>(null);
  const guestAdoptionRequestRef = useRef<GuestAdoptionDecision | undefined>(undefined);
  const guestAdoptionRanRef = useRef(false);
  const leavingFatalRef = useRef(false);

  useEffect(() => {
    if (!dataOwnerId || isDerivedWindow()) return undefined;
    return window.electronAPI.localDb.onGuestAdoptionProgress?.((progress) => {
      if (progress.dataOwnerId !== dataOwnerId || progress.ownerGeneration !== dataOwnerGeneration) return;
      guestAdoptionRanRef.current = true;
      setResult((previous) => {
        const current = previous && previous.dataOwnerId === dataOwnerId && previous.generation === dataOwnerGeneration
          ? previous.decision : CHECKING_DECISION;
        if (!acceptsAdoptionProgress(current)) return previous;
        return {
          dataOwnerId,
          generation: dataOwnerGeneration,
          decision: {
            phase: 'guest-adoption',
            view: { kind: 'adopting', phase: progress.phase, fraction: progress.fraction, resumed: progress.resumed },
          },
        };
      });
    });
  }, [dataOwnerId, dataOwnerGeneration]);

  useEffect(() => {
    let cancelled = false;
    let runtimeCorrupted = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribeCorruption = window.electronAPI.localDb.onRuntimeCorruption?.((stamp) => {
      if (cancelled || !isDataOwnerPushStamp(stamp) || stamp.dataOwnerId !== dataOwnerId
        || stamp.ownerGeneration !== dataOwnerGeneration) return;
      runtimeCorrupted = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      setDecision({ phase: 'fatal', code: 'DB_RUNTIME_CORRUPT' });
    });
    const ownerId = dataOwnerId;
    const ownerChanged = previousOwnerRef.current?.id !== ownerId
      || previousOwnerRef.current?.generation !== dataOwnerGeneration;
    previousOwnerRef.current = { id: ownerId, generation: dataOwnerGeneration };
    if (ownerChanged) {
      recoveryRequestRef.current = undefined;
      guestAdoptionRequestRef.current = undefined;
      guestAdoptionRanRef.current = false;
      retryCountRef.current = 0;
      setDecision({ phase: 'checking' });
    }
    if (!ownerId) {
      return () => {
        cancelled = true;
        unsubscribeCorruption?.();
      };
    }

    (async () => {
     const attemptStartedAt = performance.now();
     const recovery = recoveryRequestRef.current;
     recoveryRequestRef.current = undefined;
     const submittedGuestAdoption = isDerivedWindow() ? undefined : guestAdoptionRequestRef.current;
     const guestAdoption = isDerivedWindow() ? GUEST_ADOPTION_OBSERVE : submittedGuestAdoption;
     guestAdoptionRequestRef.current = undefined;
     try {
      const ready = await (guestAdoption
        ? window.electronAPI.localDb.ensureReady(ownerId, recovery, guestAdoption)
        : recovery
          ? window.electronAPI.localDb.ensureReady(ownerId, recovery)
          : window.electronAPI.localDb.ensureReady(ownerId));
      if (cancelled || runtimeCorrupted) return;
      if (!ready.ready) {
        const waitingOnGuestAdoption = 'guestAdoption' in ready
          || ready.error.code === GUEST_ADOPTION_FAILED
          || ready.error.code === GUEST_ADOPTION_DECISION_REQUIRED;
        if (waitingOnGuestAdoption && isDerivedWindow()) {
          retryTimer = setTimeout(() => setRetryNonce((n) => n + 1), GUEST_ADOPTION_WAIT_MS);
          return;
        }
        if ('guestAdoption' in ready) {
          log.info('guest content adoption needs a decision', { event: 'renderer.local-db-gate.guest-adoption' });
          setDecision({ phase: 'guest-adoption', view: { kind: 'choose', offer: ready.guestAdoption } });
          return;
        }
        if (ready.error.code === GUEST_ADOPTION_FAILED) {
          setDecision({ phase: 'guest-adoption', view: { kind: 'failed' } });
          return;
        }
        const hasPendingRecovery =
          recovery !== undefined &&
          recovery.dataOwnerId === ownerId &&
          recovery.ownerGeneration === dataOwnerGeneration;
        if (hasPendingRecovery && recoveryRequestRef.current === undefined) {
          recoveryRequestRef.current = recovery;
        }
        if (submittedGuestAdoption !== undefined && guestAdoptionRequestRef.current === undefined) {
          guestAdoptionRequestRef.current = submittedGuestAdoption;
        }
        log.error('ensureReady failed', ready.error);
        setDecision({
          phase: 'fatal',
          code: ready.error.code,
          message: ready.error.message,
          ...(hasPendingRecovery ? { pendingRecovery: true } : {}),
        });
        return;
      }

      log.info('startup readiness reached', {
        event: 'renderer.local-db-gate.ready',
        elapsedMs: Math.round(performance.now() - attemptStartedAt),
        rendererUptimeMs: Math.round(performance.now()),
      });

      retryCountRef.current = 0;
      setDecision({ phase: 'ready' });
      if (guestAdoptionRanRef.current && !isDerivedWindow()) {
        guestAdoptionRanRef.current = false;
        toast.success(t('localDbGate.guestAdoption.done'));
      }

      if (!isDerivedWindow()) {
        void window.electronAPI.localDb.maintenance
          ?.getLastResult()
          .then((maintenanceResult) => {
            if (cancelled || runtimeCorrupted) return;
            if (
              maintenanceResult &&
              !shownDbSlimmingResultIds.has(maintenanceResult.id)
            ) {
              shownDbSlimmingResultIds.add(maintenanceResult.id);
              if (maintenanceResult.status === 'completed') {
                toast.success(
                  t('settings.about.storage.dbSlimmingToastCompleted', {
                    size: formatBytes(maintenanceResult.reclaimedBytes),
                  }),
                );
              } else {
                toast.error(
                  t(`settings.about.storage.dbSlimmingFailure.${maintenanceResult.reason}`, {
                    defaultValue: t('settings.about.storage.dbSlimmingFailure.unknown'),
                  }),
                );
              }
            }
          })
          .catch((error) => {
            log.warn('database slimming result read failed (non-fatal)', error);
          });

        void window.electronAPI.appReadyForBot().catch((err) => {
          log.warn('appReadyForBot signal failed (non-fatal)', err);
        });
      }
     } catch (err) {
       if (cancelled || runtimeCorrupted) return;
       if (submittedGuestAdoption !== undefined && guestAdoptionRequestRef.current === undefined) {
         guestAdoptionRequestRef.current = submittedGuestAdoption;
       }
       const hasPendingRecovery =
         recovery !== undefined &&
         recovery.dataOwnerId === ownerId &&
         recovery.ownerGeneration === dataOwnerGeneration;
       if (hasPendingRecovery && recoveryRequestRef.current === undefined) {
         recoveryRequestRef.current = recovery;
       }
       if (retryCountRef.current < MAX_DECISION_RETRIES) {
         retryCountRef.current += 1;
         log.warn(
           `local-db gate decision failed, retrying (${retryCountRef.current}/${MAX_DECISION_RETRIES})`,
           err,
         );
         retryTimer = setTimeout(() => setRetryNonce((n) => n + 1), DECISION_RETRY_DELAY_MS);
         return;
       }
       log.error('local-db gate decision failed after retries', err);
       setDecision({
         phase: 'fatal',
         message: err instanceof Error ? err.message : String(err),
         ...(hasPendingRecovery ? { pendingRecovery: true } : {}),
       });
     }
    })();

    return () => {
      cancelled = true;
      unsubscribeCorruption?.();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [dataOwnerId, dataOwnerGeneration, retryNonce, t, setDecision]);

  useEffect(() => {
    if (!dataOwnerId || decision.phase === 'checking') {
      reportLocalDbGate('pending');
    } else if (decision.phase === 'fatal') {
      reportLocalDbGate('fatal');
    } else if (decision.phase === 'guest-adoption') {
      reportLocalDbGate('decision');
    } else {
      reportLocalDbGate('ready');
    }
    return () => {
      reportLocalDbGate('pending');
    };
  }, [dataOwnerId, dataOwnerGeneration, decision, reportLocalDbGate]);

  if (!dataOwnerId || decision.phase === 'checking') {
    return null;
  }

  if (decision.phase === 'guest-adoption') {
    const resume = (request: GuestAdoptionDecision | undefined, view: GuestAdoptionView) => {
      guestAdoptionRequestRef.current = request;
      retryCountRef.current = 0;
      if (request?.accept !== false) guestAdoptionRanRef.current = true;
      setDecision({ phase: 'guest-adoption', view });
      setRetryNonce((n) => n + 1);
    };
    return (
      <GuestAdoptionPrompt
        user={user}
        view={decision.view}
        onDecide={(choice) => {
          if (choice.accept) {
            resume(choice, ADOPTION_STARTED);
          } else {
            guestAdoptionRanRef.current = false;
            guestAdoptionRequestRef.current = choice;
            retryCountRef.current = 0;
            setDecision({ phase: 'checking' });
            setRetryNonce((n) => n + 1);
          }
        }}
        onRetry={() => resume(undefined, { ...ADOPTION_STARTED, resumed: true })}
        onSkip={() => {
          guestAdoptionRanRef.current = false;
          guestAdoptionRequestRef.current = { accept: false };
          retryCountRef.current = 0;
          setDecision({ phase: 'checking' });
          setRetryNonce((n) => n + 1);
        }}
      />
    );
  }

  if (decision.phase === 'fatal') {
    return (
      <LocalDbFatalScreen
        code={decision.code}
        message={decision.message}
        retryInPlace={decision.pendingRecovery}
        onRetry={() => {
          if (decision.code === 'DB_RUNTIME_CORRUPT') {
            recoveryRequestRef.current = { dataOwnerId, ownerGeneration: dataOwnerGeneration };
          } else if (
            recoveryRequestRef.current &&
            (recoveryRequestRef.current.dataOwnerId !== dataOwnerId ||
              recoveryRequestRef.current.ownerGeneration !== dataOwnerGeneration)
          ) {
            recoveryRequestRef.current = undefined;
          }
          retryCountRef.current = 0;
          setDecision({ phase: 'checking' });
          setRetryNonce((n) => n + 1);
        }}
        onBackToLogin={() => {
          if (leavingFatalRef.current) return;
          leavingFatalRef.current = true;
          void (async () => {
            try {
              if (mode === 'local') {
                let cancelled = false;
                try {
                  if (await hasLocalRunningTask()) {
                    if (!confirmDialog) {
                      cancelled = true;
                    } else {
                      const confirmLeave = (options: ConfirmOptions) =>
                        confirmDialog.confirm({ ...options, blocking: true });
                      cancelled = !(await promptRunningTaskInterruption(confirmLeave, t));
                    }
                  }
                } catch (err) {
                  log.warn('failed to check running tasks from local-db fatal screen', err);
                }
                if (cancelled) return;
              }
              try {
                if (mode === 'local') await exitLocalMode();
                else if (!await runAccountLeave({
                  action: { leaveAction: 'logout' }, onlyIfShared: true, t, commit: logout,
                  confirm: confirmDialog ? options => confirmDialog.confirm({ ...options, blocking: true }) : undefined,
                })) return;
              } catch (err) {
                log.warn('failed to leave the current session from local-db fatal screen', err);
                if (mode !== 'local') return;
              }
              navigate('/login', { replace: true });
            } finally {
              leavingFatalRef.current = false;
            }
          })();
        }}
      />
    );
  }

  return (
    <>
      <Outlet />
      {!isDerivedWindow() && <BetaRecoveryStartup />}
    </>
  );
}
