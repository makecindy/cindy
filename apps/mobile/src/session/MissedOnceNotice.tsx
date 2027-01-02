import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import {
  ONCE_SCHEDULE_MAX_AHEAD_MS,
  buildOnceScheduleTiming,
  suggestOnceRescheduleTime,
} from '@cindy/maker-shared/schedule-form';
import { scheduleFailureMessageParams, type FailedScheduleRunSnapshot } from '@cindy/maker-shared/schedule-model';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native';
import { Text } from '@/components/AppText';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { MountOnFirstOpen } from '@/session/MountOnFirstOpen';
import { TaskSnoozeSheet } from '@/session/TaskSnoozeSheet';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, spacing, typeScale } from '@/theme/tokens';

type Answer = 'run' | 'reschedule' | 'drop';

export function MissedOnceNotice({
  run,
  schedule,
  onAnswered,
}: {
  run: FailedScheduleRunSnapshot;
  schedule?: Pick<MobileMakerTransport['schedule'], 'runNow' | 'update' | 'deleteRun'>;
  onAnswered(runId: string): void;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [pending, setPending] = useState<Answer | null>(null);
  const [picking, setPicking] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { scheduleId, runId, firedAt } = run;
  const reschedule = useMemo(() => ({
    title: t('session.failedScheduleNotice.missedOnceReschedule'),
    initial: () => suggestOnceRescheduleTime(firedAt, Date.now()),
    maxAheadMs: ONCE_SCHEDULE_MAX_AHEAD_MS,
  }), [firedAt, t]);

  const answer = async (kind: Answer, send: () => Promise<string | void>) => {
    if (pending) return;
    setPending(kind);
    setFeedback(null);
    let message: string | null = null;
    try {
      message = (await send()) ?? null;
      if (!message) onAnswered(runId);
    } catch (error) {
      message = isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)
        ? t('session.recovery.runUnconfirmed')
        : humanizeRemoteError(error);
    }
    if (!mounted.current) return;
    setPending(null);
    setFeedback(message);
  };

  const actions = schedule && scheduleId ? (
    <>
      <ErrorNoticeAction primary label={t('session.failedScheduleNotice.missedOnceRun')}
        busy={pending === 'run'} disabled={pending !== null} testID="session.missedOnce.run"
        onPress={() => void answer('run', async () => {
          const result = await schedule.runNow(scheduleId);
          return result?.deferred ? t('session.failedScheduleNotice.missedOnceBusy') : undefined;
        })} />
      <ErrorNoticeAction label={t('session.failedScheduleNotice.missedOnceReschedule')}
        busy={pending === 'reschedule'} disabled={pending !== null} testID="session.missedOnce.reschedule"
        onPress={() => setPicking(true)} />
      <ErrorNoticeAction label={t('session.failedScheduleNotice.missedOnceDrop')}
        busy={pending === 'drop'} disabled={pending !== null} testID="session.missedOnce.drop"
        onPress={() => void answer('drop', () => schedule.deleteRun(runId))} />
    </>
  ) : undefined;

  return (
    <>
      <ErrorNotice
        style={{ marginTop: spacing.sm }}
        testID="session.missedOnceNotice"
        tone="warning"
        message={t('session.failedScheduleNotice.missedOnce',
          scheduleFailureMessageParams(run, i18n?.resolvedLanguage ?? i18n?.language))}
        description={run.scheduleName
          ? t('session.failedScheduleNotice.missedOnceDetail', { name: run.scheduleName })
          : undefined}
        actions={actions}
      >
        {feedback ? <Text accessibilityRole="alert" style={styles.feedback}>{feedback}</Text> : null}
      </ErrorNotice>
      {schedule && scheduleId ? (
        <MountOnFirstOpen open={picking}>{() => (
          <TaskSnoozeSheet visible={picking} reschedule={reschedule}
            onClose={() => setPicking(false)} onClosed={() => undefined}
            onConfirm={(at) => {
              setPicking(false);
              void answer('reschedule', async () => {
                const saved = await schedule.update(scheduleId, buildOnceScheduleTiming(new Date(at)));
                return saved.status === 'active' ? undefined : t('devices.list.menu.inbox.invalidTime');
              });
            }} />
        )}</MountOnFirstOpen>
      ) : null}
    </>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  feedback: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
});
