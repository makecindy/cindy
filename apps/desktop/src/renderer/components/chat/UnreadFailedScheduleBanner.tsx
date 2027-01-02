import { useEffect, useState, type CSSProperties } from 'react';
import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { cn } from '@/lib/utils';
import {
  classifyScheduleFailureReason,
  isMissedOnceRunId,
  localizeScheduleSubscriptionError,
  scheduleFailureMessageKey,
  scheduleFailureMessageParams,
  precheckDescription,
  scheduleFailureDetails,
  type ScheduleMissingPlugin,
} from '@cindy/maker-shared/schedule-model';
import { installedGhostStoragePart, resolvePluginInstanceQuery } from '../../../shared/pluginIdentity';
import { usePluginInPlace } from '@/features/plugin/lib/pluginInPlace';
import { openAutomationAiResolve } from '@/features/scheduler/lib/automationAiResolve';
import { MissedOnceActions } from '@/features/scheduler/components/MissedOnceActions';
import {
  compareFailedScheduleRuns,
  dismissScheduleFailure,
  failedScheduleDismissalPrefix,
  readLatestDismissedScheduleFailure,
  type FailedScheduleRunSnapshot,
} from '@/features/scheduler/lib/failedScheduleDismissal';

interface BannerProps {
  dataOwnerId: string | null;
  sessionId: string;
  latestFailedRun: FailedScheduleRunSnapshot;
  remote?: boolean;
  deviceId?: string | null;
  allowAiResolve?: boolean;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  className?: string;
  style?: CSSProperties;
}

export function UnreadFailedScheduleBanner(props: BannerProps) {
  if (isMissedOnceRunId(props.latestFailedRun.runId)) return <MissedOnceNotice {...props} />;
  return (
    <FailedScheduleNotice
      key={JSON.stringify([props.dataOwnerId, props.sessionId, props.latestFailedRun])}
      {...props}
    />
  );
}

function MissedOnceNotice({ latestFailedRun: run, deviceId, className, style }: BannerProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  return (
    <ErrorNotice
      key={run.runId}
      className={cn('mx-auto', className)}
      style={style}
      tone="warning"
      data-testid="missed-once-schedule-banner"
      message={t('chat.unreadFailedScheduleBanner.missedOnce', scheduleFailureMessageParams(run, locale))}
      description={run.scheduleName ? t('scheduler.missedOnce.detail', { name: run.scheduleName }) : undefined}
      actions={run.scheduleId && (
        <MissedOnceActions scheduleId={run.scheduleId} runId={run.runId} plannedAt={run.firedAt} deviceId={deviceId} />
      )}
    />
  );
}

function FailedScheduleNotice({
  dataOwnerId,
  sessionId,
  latestFailedRun,
  remote,
  allowAiResolve,
  onDiagnose,
  className,
  style,
}: BannerProps) {
  const { t, i18n } = useTranslation();
  const inRouter = useInRouterContext();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const prefix = dataOwnerId ? failedScheduleDismissalPrefix(dataOwnerId, sessionId) : null;
  const [dismissedRun, setDismissedRun] = useState(() =>
    readLatestDismissedScheduleFailure(prefix),
  );

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (
        prefix &&
        (event.key?.startsWith(prefix) || event.key === null) &&
        event.storageArea === localStorage
      ) {
        const stored = readLatestDismissedScheduleFailure(prefix);
        setDismissedRun((previous) =>
          event.key !== null &&
          previous &&
          (!stored || compareFailedScheduleRuns(previous, stored) > 0)
            ? previous
            : stored,
        );
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [prefix]);

  if (dismissedRun && compareFailedScheduleRuns(dismissedRun, latestFailedRun) >= 0) return null;

  const dismiss = () => {
    setDismissedRun(latestFailedRun);
    try {
      if (prefix) dismissScheduleFailure(prefix, latestFailedRun);
    } catch {
      return;
    }
  };

  const missingPlugin = latestFailedRun.failureKind === 'precheck' ? latestFailedRun.missingPlugin : undefined;
  const key = scheduleFailureMessageKey(latestFailedRun);
  const messageKey = key === 'precheck' && latestFailedRun.preRunBlocked === true ? 'preRunBlocked' : key;
  const subscriptionMessage = localizeScheduleSubscriptionError(latestFailedRun, t, locale);
  const message = subscriptionMessage ?? (messageKey === 'modelAccessDenied'
    ? t('chat.errorBanner.modelAccessDenied')
    : t(`chat.unreadFailedScheduleBanner.${messageKey}`, scheduleFailureMessageParams(latestFailedRun, locale)));

  const description = precheckDescription(latestFailedRun, failures => t('chat.unreadFailedScheduleBanner.checkStreak', { failures }));
  const canResolveWithAi =
    allowAiResolve && inRouter && !remote && !missingPlugin && Boolean(latestFailedRun.errorMsg || latestFailedRun.scheduleId);

  return (
    <ErrorNotice
      className={cn('mx-auto', className)}
      style={style}
      data-testid="unread-failed-schedule-banner"
      data-banner-kind="unread-failed-schedule"
      message={message}
      description={description && <span className="whitespace-pre-line break-words">{description}</span>}
      actions={
        missingPlugin && !remote ? (
          <MissingPluginAction plugin={missingPlugin} onReady={dismiss} />
        ) : canResolveWithAi ? (
          <ResolveWithAiAction sessionId={sessionId} latestFailedRun={latestFailedRun} locale={locale} />
        ) : undefined
      }
      details={latestFailedRun.errorMsg}
      onDiagnose={onDiagnose && latestFailedRun.errorMsg ? () => onDiagnose({
        message,
        details: scheduleFailureDetails(latestFailedRun),
      }) : undefined}
      onDismiss={dismiss}
      dismissLabel={t('chat.unreadFailedScheduleBanner.dismissTitle')}
    />
  );
}

function ResolveWithAiAction({
  sessionId,
  latestFailedRun,
  locale,
}: {
  sessionId: string;
  latestFailedRun: FailedScheduleRunSnapshot;
  locale?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const handleResolveWithAi = () => {
    const reason = classifyScheduleFailureReason(latestFailedRun);
    openAutomationAiResolve({
      failures: [
        {
          deviceId: null,
          scheduleId: latestFailedRun.scheduleId,
          scheduleName: latestFailedRun.scheduleName,
          precheckContext: latestFailedRun.precheckContext,
          runId: latestFailedRun.runId,
          firedAt: latestFailedRun.firedAt,
          finishedAt: latestFailedRun.finishedAt,
          sessionId,
          failureKind: latestFailedRun.failureKind,
          preRunBlocked: latestFailedRun.preRunBlocked,
          errorMsg: latestFailedRun.errorMsg,
          missingPlugin: latestFailedRun.missingPlugin,
          prCheckDiagnosis: latestFailedRun.prCheckDiagnosis,
          reasonCategory: reason.category,
          ...(reason.resetAtMs !== undefined ? { resetAtMs: reason.resetAtMs } : {}),
        },
      ],
      t,
      locale,
      navigate,
    });
  };

  return (
    <Button
      size="sm"
      compact
      type="button"
      onClick={handleResolveWithAi}
    >
      <Sparkles size={12} aria-hidden />
      {t('ccAgent.sidebar.inbox.health.actions.resolveWithAi')}
    </Button>
  );
}

function MissingPluginAction({ plugin, onReady }: { plugin: ScheduleMissingPlugin; onReady: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { run, isBusy } = usePluginInPlace();
  const resolved = resolvePluginInstanceQuery(readInstalledGhostsSnapshot(), plugin.ghostId, plugin.namespace ?? null);
  const installed = resolved.status === 'unique' ? resolved.ghost : null;
  const target = {
    ghostId: plugin.ghostId,
    installSource: 'schedule_recovery_guide' as const,
    namespace: plugin.namespace ?? null,
    ...(plugin.pluginId ? { marketPluginId: plugin.pluginId } : {}),
  };
  if (installed?.enabled) {
    return (
      <Button size="sm" compact type="button"
        onClick={() => navigate(`/plugins?ghost=${encodeURIComponent(installedGhostStoragePart(installed))}`)}>
        {t('chat.unreadFailedScheduleBanner.openPlugin')}
      </Button>
    );
  }
  return (
    <Button size="sm" compact type="button" loading={isBusy(target)} onClick={() => void run(target, { onReady })}>
      {t(installed ? 'chat.unreadFailedScheduleBanner.enablePlugin' : 'chat.unreadFailedScheduleBanner.installPlugin')}
    </Button>
  );
}
