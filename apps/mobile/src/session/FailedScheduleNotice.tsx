import { AgentErrorDetails } from './AgentErrorDetails';
import type { ErrorDiagnosisSource } from './errorDiagnosisPrompt';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  compareFailedScheduleRuns,
  localizeScheduleSubscriptionError,
  scheduleFailureMessageKey,
  scheduleFailureMessageParams,
  precheckDescription,
  scheduleFailureDetails,
  type FailedScheduleRunSnapshot,
} from '@cindy/maker-shared/schedule-model';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { spacing } from '@/theme/tokens';

export function FailedScheduleNotice({
  source,
  run,
  onDiagnose,
  onOpenAutomation,
}: {
  source: string;
  run: FailedScheduleRunSnapshot;
  onOpenAutomation?(scheduleId: string): void;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
}) {
  const key = `scheduleFailureDismissal:${source}`;
  const [loaded, setLoaded] = useState(false);
  const [dismissed, setDismissed] = useState<FailedScheduleRunSnapshot | null>(
    null,
  );
  const { t, i18n } = useTranslation();
  useEffect(() => {
    let active = true;
    setLoaded(false);
    setDismissed(null);
    void AsyncStorage.getItem(key)
      .then((raw) => {
        if (!active || !raw) return;
        try {
          const value = JSON.parse(raw);
          if (
            typeof value?.runId === 'string' &&
            typeof value.firedAt === 'number' &&
            Number.isFinite(value.firedAt)
          )
            setDismissed(value);
        } catch {
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [key]);
  if (!loaded || (dismissed && compareFailedScheduleRuns(dismissed, run) >= 0))
    return null;
  const dismiss = () => {
    setDismissed(run);
    void AsyncStorage.setItem(key, JSON.stringify({ runId: run.runId, firedAt: run.firedAt })).catch(() => undefined);
  };
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const subscriptionMessage = localizeScheduleSubscriptionError(run, t, locale);
  const messageKey = scheduleFailureMessageKey(run);
  const noticeKey = messageKey === 'precheck' && run.preRunBlocked ? 'preRunBlocked' : messageKey;
  const message = subscriptionMessage ?? (noticeKey === 'modelAccessDenied'
    ? t('session.tail.modelAccessDenied')
    : t(`session.failedScheduleNotice.${noticeKey}`, scheduleFailureMessageParams(run, locale)));
  const scheduleId = run.scheduleId;
  const openAction = onOpenAutomation && scheduleId ? (
    <ErrorNoticeAction primary label={t('session.recovery.reviewAutomation')}
      onPress={() => onOpenAutomation(scheduleId)} testID="session.failedScheduleNotice.open" />
  ) : undefined;
  const title = run.preRunBlocked ? undefined : run.scheduleName;
  return (
    <ErrorNotice
      style={{ marginTop: spacing.sm }}
      testID="session.failedScheduleNotice"
      message={title || message}
      description={title ? message : precheckDescription(run, failures => t('session.failedScheduleNotice.checkStreak', { failures }))}
      actions={run.errorMsg ? undefined : openAction}
      onDismiss={dismiss}
      dismissLabel={t('session.failedScheduleNotice.dismissTitle')}
    >
      {run.errorMsg ? <AgentErrorDetails message={run.errorMsg} actions={openAction}
        onDiagnose={onDiagnose ? () => onDiagnose({
          message,
          details: scheduleFailureDetails(run),
        }) : undefined} /> : null}
    </ErrorNotice>
  );
}
