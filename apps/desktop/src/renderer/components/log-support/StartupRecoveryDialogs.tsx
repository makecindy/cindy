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
let notifiedServiceConnection = false;
const _notifiedStartupAutoResumeOwners = new Set<string | null>();

export const STARTUP_AUTO_RESUME_NOTICE_MS = 5_000;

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
    if (hidden || notifiedServiceConnection || !window.electronAPI.firstServiceConnection) return;
    notifiedServiceConnection = true;
    toast.info(t('profileHandover.SERVICE_HISTORY'), {
      title: t('profileHandover.SERVICE_CONNECTED'), duration: 12_000, pauseOnHover: true, placement: 'top-right',
    });
  }, [hidden, t]);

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

  const diagnosisCopy = (summary: CrashDiagnosisSummary | null) => {
    switch (summary?.cause) {
      case 'window-process-killed':
        return {
          title: t('crashDiagnosis.windowProcessKilled.title'),
          description: t('crashDiagnosis.windowProcessKilled.description'),
        };
      case 'renderer-crashed':
        return {
          title: t('crashDiagnosis.rendererCrashed.title'),
          description: t('crashDiagnosis.rendererCrashed.description'),
        };
      case 'renderer-oom':
        return {
          title: t('crashDiagnosis.rendererOom.title'),
          description: t('crashDiagnosis.rendererOom.description'),
        };
      default:
        return {
          title: t('crashDiagnosis.title'),
          description: window.electronAPI.platform === 'win32'
            ? `${t('crashDiagnosis.description')} ${t('crashDiagnosis.windowsHangHint')}`
            : t('crashDiagnosis.description'),
        };
    }
  };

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
      const state = prefillErrorDiagnosisDraft(buildErrorDiagnosisPrompt(t, null, {
        message: diagnosisCopy(pending).title,
        details: `${evidence.details}\n\n${t('crashDiagnosis.logExcerpt')}\n${evidence.logsUnavailable ? t('crashDiagnosis.logsUnavailable') : evidence.logs}`,
      }));
      dismiss();
      navigate('/cc-agent/new', { state });
    } catch {
      if (alive.current) toast.error(t('crashDiagnosis.failed'));
    } finally {
      busy.current = false;
      if (alive.current) setLoading(false);
    }
  };

  const copy = diagnosisCopy(pending);
  return <>
    <ConfirmDialog
      open={Boolean(pending) && !hidden && !resumePending}
      onOpenChange={(open) => { if (!open && !busy.current) dismiss(); }}
      title={copy.title}
      description={copy.description}
      confirmText={t('crashDiagnosis.diagnose')}
      cancelText={t('crashDiagnosis.later')}
      loading={loading}
      onConfirm={() => { void diagnose(); }}
    />
    {autoResumeDisabled ? (
      <InterruptedTasksResumeDialog suspended={hidden} autoContinue={autoContinueInterrupted} onPendingChange={setResumePending} />
    ) : autoResumeSettled && (
      <InterruptedTasksResumeDialog suspended={hidden} autoContinue={false} onPendingChange={setResumePending} />
    )}
  </>;
}
