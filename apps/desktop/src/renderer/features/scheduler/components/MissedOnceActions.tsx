import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ONCE_SCHEDULE_MAX_AHEAD_MS,
  buildOnceScheduleTiming,
  suggestOnceRescheduleTime,
} from '@cindy/maker-shared/schedule-form';
import { parseTaskSnoozeTime, toLocalDateTimeValue } from '@cindy/maker-shared/task-snooze-options';
import type { UpdateScheduleInput } from '@cindy/maker-scheduler';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { isUnknownRunNowOutcome } from '../lib/runNowOutcome';
import {
  deleteScheduleRunOnDevice,
  runNowScheduleOnDevice,
  updateScheduleOnDevice,
} from '../lib/schedulerTransport';

export interface MissedOnceActionsProps {
  scheduleId: string;
  runId: string;
  plannedAt: number;
  deviceId?: string | null;
}

export function MissedOnceActions({ scheduleId, runId, plannedAt, deviceId = null }: MissedOnceActionsProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<'run' | 'reschedule' | 'drop' | null>(null);
  const [picking, setPicking] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const answer = async (kind: 'run' | 'reschedule' | 'drop', send: () => Promise<void>) => {
    if (pending) return;
    setPending(kind);
    try {
      await send();
    } catch (error) {
      if (kind === 'run' && isUnknownRunNowOutcome(error)) {
        toast.info(t('scheduler.toast.runOutcomeUnknown'));
      } else {
        toast.error(t(kind === 'run' ? 'scheduler.toast.runFailed' : 'scheduler.toast.actionFailed', {
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    } finally {
      if (mounted.current) setPending(null);
    }
  };

  const runNow = () => answer('run', async () => {
    const result = await runNowScheduleOnDevice(deviceId, scheduleId);
    if ((result as { deferred?: boolean } | undefined)?.deferred) toast.info(t('scheduler.missedOnce.busy'));
  });
  const reschedule = (at: Date) => answer('reschedule', async () => {
    const saved = await updateScheduleOnDevice(
      deviceId,
      scheduleId,
      buildOnceScheduleTiming(at) as unknown as UpdateScheduleInput,
    );
    if (saved.status !== 'active') throw new Error(t('ccAgent.sidebar.inbox.invalidTime'));
  });
  const drop = () => answer('drop', () => deleteScheduleRunOnDevice(deviceId, runId));

  return (
    <>
      <Button size="sm" compact loading={pending === 'run'} disabled={pending !== null} onClick={() => void runNow()}>
        {t('scheduler.missedOnce.runNow')}
      </Button>
      <Button
        size="sm"
        compact
        variant="secondary"
        loading={pending === 'reschedule'}
        disabled={pending !== null}
        onClick={() => setPicking(true)}
      >
        {t('scheduler.missedOnce.reschedule')}
      </Button>
      <Button
        size="sm"
        compact
        variant="secondary"
        tone="quiet"
        loading={pending === 'drop'}
        disabled={pending !== null}
        onClick={() => void drop()}
      >
        {t('scheduler.missedOnce.drop')}
      </Button>
      {picking && (
        <RescheduleDialog
          plannedAt={plannedAt}
          onDismiss={() => setPicking(false)}
          onConfirm={(at) => void reschedule(at)}
        />
      )}
    </>
  );
}

function RescheduleDialog({
  plannedAt,
  onConfirm,
  onDismiss,
}: {
  plannedAt: number;
  onConfirm: (at: Date) => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(() => toLocalDateTimeValue(suggestOnceRescheduleTime(plannedAt, Date.now())));
  const now = Date.now();
  const latest = now + ONCE_SCHEDULE_MAX_AHEAD_MS;
  const parsed = parseTaskSnoozeTime(value, now);
  const at = parsed && parsed.getTime() <= latest ? parsed : null;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      title={t('scheduler.missedOnce.reschedule')}
      confirmText={t('scheduler.missedOnce.save')}
      confirmDisabled={!at}
      onConfirm={() => {
        const current = Date.now();
        const fresh = parseTaskSnoozeTime(value, current);
        if (fresh && fresh.getTime() <= current + ONCE_SCHEDULE_MAX_AHEAD_MS) onConfirm(fresh);
        else toast.error(t('ccAgent.sidebar.inbox.invalidTime'));
      }}
      content={
        <FormField
          label={t('scheduler.missedOnce.newTime')}
          hint={t('ccAgent.sidebar.inbox.timeZone', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}
          error={at ? undefined : t('ccAgent.sidebar.inbox.invalidTime')}
        >
          {(control) => (
            <Input
              {...control}
              type="datetime-local"
              value={value}
              min={toLocalDateTimeValue(new Date(now + 60_000))}
              max={toLocalDateTimeValue(new Date(latest))}
              onChange={setValue}
            />
          )}
        </FormField>
      }
    />
  );
}
