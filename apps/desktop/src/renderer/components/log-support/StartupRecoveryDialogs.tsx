import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { InterruptedTasksResumeDialog } from '@/features/cc-agent/InterruptedTasksResumeDialog';
import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import type { CrashDiagnosisSummary } from '../../../shared/crashDiagnosis';

const log = createLogger('crash-diagnosis');
const _notifiedStartupAutoResumeOwners = new Set<string | null>();

/**
 * The startup notice only explains why tasks start by themselves; each task's own sidebar row shows
 * "waiting to continue" → running. Long enough to read, unlike the 1.2s info default.
 */
export const STARTUP_AUTO_RESUME_NOTICE_MS = 5_000;

/**
 * Startup notices: unattended interrupted tasks auto-resume with a lightweight toast; the batch
 * resume dialog still offers every interrupted task auto-resume does not continue (remote Leads,
 * Orca Workers it cannot continue, skipped or failed ones — main filters the candidates), or all
 * of them when auto-resume is disabled. Crash diagnosis comes last.
 */
export function StartupRecoveryDialogs({ suspended = false }: { suspended?: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  const { coverHeld, localDbGateStatus } = useAppShellCover();
  const { brandStageMounted } = useLoginHandoff();
  const [pending, setPending] = useState<CrashDiagnosisSummary | null>(null);
  const [resumePending, setResumePending] = useState(true);
  const [autoContinueInterrupted, setAutoContinueInterrupted] = useState<boolean | null>(() => (
    typeof window.electronAPI.consumeStartupResumeInterruptedTasks === 'function' ? null : false
  ));
  const [autoResumeDisabled, setAutoResumeDisabled] = useState(false);
  /** Main's startup auto-resume pass has answered; the dialog then offers what it left behind. */
  const [autoResumeSettled, setAutoResumeSettled] = useState(false);
  const [pendingAutoResumeToast, setPendingAutoResumeToast] = useState<{
    mode: 'resumed' | 'waiting-network';
    count: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const alive = useRef(true);
  const hidden = suspended || coverHeld || brandStageMounted || localDbGateStatus !== 'ready';

  useEffect(() => {
    alive.current = true;
    let active = true;
    void window.electronAPI.getCrashDiagnosis().then((summary) => {
      if (active) setPending(summary);
    }).catch(() => {
      log.warn('Could not check previous exit');
    });
    return () => { active = false; alive.current = false; };
  }, []);

  useEffect(() => {
    const consume = window.electronAPI.consumeStartupResumeInterruptedTasks;
    if (typeof consume !== 'function') {
      setAutoContinueInterrupted(false);
      return;
    }
    let active = true;
    void consume()
      .then((value) => { if (active) setAutoContinueInterrupted(Boolean(value)); })
      .catch(() => { if (active) setAutoContinueInterrupted(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (localDbGateStatus !== 'ready') return;
    let active = true;
    const reader = window.electronAPI.localDb?.sessions?.startupAutoResumeSummary;
    if (!reader) {
      // Legacy/test preload without main startup auto-resume falls back to the manual dialog.
      setAutoResumeDisabled(true);
      setPendingAutoResumeToast(null);
      return;
    }
    setAutoResumeDisabled(false);
    setAutoResumeSettled(false);
    setPendingAutoResumeToast(null);
    setResumePending(true);
    void reader()
      .then((summary) => {
        if (!active) return;
        if (summary.mode === 'disabled') {
          setAutoResumeDisabled(true);
          return;
        }
        setAutoResumeDisabled(false);
        // The leftover dialog now owns resumePending and releases it once settled.
        setAutoResumeSettled(true);
        if (
          summary.count > 0 &&
          (summary.mode === 'resumed' || summary.mode === 'waiting-network') &&
          !_notifiedStartupAutoResumeOwners.has(dataOwnerId)
        ) {
          setPendingAutoResumeToast({ mode: summary.mode, count: summary.count });
        }
      })
      .catch(() => {
        if (!active) return;
        setAutoResumeDisabled(false);
        setAutoResumeSettled(true);
      });
    return () => {
      active = false;
    };
  }, [dataOwnerId, localDbGateStatus]);

  useEffect(() => {
    if (hidden || !pendingAutoResumeToast || _notifiedStartupAutoResumeOwners.has(dataOwnerId)) {
      return;
    }
    _notifiedStartupAutoResumeOwners.add(dataOwnerId);
    const msg =
      pendingAutoResumeToast.mode === 'waiting-network'
        ? t('chat.interruptedAutoResume.waitingNetworkToast', {
            count: pendingAutoResumeToast.count,
          })
        : t('chat.interruptedAutoResume.resumedToast', {
            count: pendingAutoResumeToast.count,
          });
    toast.info(msg, { duration: STARTUP_AUTO_RESUME_NOTICE_MS });
    setPendingAutoResumeToast(null);
  }, [dataOwnerId, hidden, pendingAutoResumeToast, t]);

  const dismiss = () => {
    setPending(null);
    void window.electronAPI.dismissCrashDiagnosis().catch(() => {
      log.warn('Could not dismiss previous exit notice');
    });
  };
  const diagnose = async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const evidence = await window.electronAPI.prepareCrashDiagnosis();
      if (!alive.current) return;
      if (!evidence) { dismiss(); return; }
      prefillErrorDiagnosisDraft(buildErrorDiagnosisPrompt(t, null, {
        message: t('crashDiagnosis.title'),
        details: `${evidence.details}\n\n${t('crashDiagnosis.logExcerpt')}\n${evidence.logsUnavailable ? t('crashDiagnosis.logsUnavailable') : evidence.logs}`,
      }));
      dismiss();
      navigate('/cc-agent/new');
    } catch {
      if (alive.current) toast.error(t('crashDiagnosis.failed'));
    } finally {
      busy.current = false;
      if (alive.current) setLoading(false);
    }
  };

  return <>
    <ConfirmDialog
      open={Boolean(pending) && !hidden && !resumePending}
      onOpenChange={(open) => { if (!open && !busy.current) dismiss(); }}
      title={t('crashDiagnosis.title')}
      description={t('crashDiagnosis.description')}
      confirmText={t('crashDiagnosis.diagnose')}
      cancelText={t('crashDiagnosis.later')}
      loading={loading}
      onConfirm={() => { void diagnose(); }}
    />
    {autoResumeDisabled ? (
      <InterruptedTasksResumeDialog suspended={hidden} autoContinue={autoContinueInterrupted} onPendingChange={setResumePending} />
    ) : autoResumeSettled && (
      // Leftovers include Orca Workers, which must never be continued without a person choosing.
      <InterruptedTasksResumeDialog suspended={hidden} autoContinue={false} onPendingChange={setResumePending} />
    )}
  </>;
}
