import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import type { ScheduleBinding } from '@/features/scheduler/lib/scheduleBindingIndex';

import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import {
  cronToConfig,
  DEFAULT_CONFIG,
  summarizeConfig,
} from '@/features/scheduler/lib/cronCodexPreset';
import { scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';
import { AutomationTimerIcon } from './AutomationTimerIcon';
import { openRemoteScheduleSettings } from './remoteScheduleNavigation';

export interface ScheduleBindingBadgeProps {
  schedules: readonly ScheduleBinding[];
  deviceLinkDeviceId?: string | null;
  size?: number;
  className?: string;
  activeForeground?: boolean;
}

function frequencyText(
  schedule: ScheduleBinding,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (schedule.manual) return t('scheduler.detail.manualTrigger');
  if (schedule.recurring === false) return t('scheduler.cell.subtitleOnce');
  if (schedule.intervalMs !== undefined) {
    return summarizeConfig(
      {
        ...DEFAULT_CONFIG,
        mode: schedule.intervalMs % 3_600_000 === 0 ? 'interval' : 'intervalMinutes',
        intervalHours: schedule.intervalMs / 3_600_000,
        intervalMinutes: schedule.intervalMs / 60_000,
      },
      t,
    );
  }
  return summarizeConfig(cronToConfig(schedule.cronExpr), t);
}

export function ScheduleBindingBadge({
  schedules,
  deviceLinkDeviceId,
  size = 10,
  className,
  activeForeground = false,
}: ScheduleBindingBadgeProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  if (schedules.length === 0) return null;

  const allPaused = schedules.every((s) => s.status === 'paused');
  const icon = (
    <AutomationTimerIcon size={size} paused={allPaused} activeForeground={activeForeground} />
  );

  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          aria-label={t('ccAgent.sidebar.scheduleBinding.viewTask')}
          onClick={(e) => {
            e.stopPropagation();
            if (deviceLinkDeviceId) {
              openRemoteScheduleSettings(navigate, deviceLinkDeviceId, schedules[0]?.id);
              return;
            }
            navigate(scheduleFocusPath(schedules[0].id));
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          className={cn(
            'inline-flex shrink-0 items-center justify-center',
            'cursor-pointer focus:outline-none',
            className,
          )}
        >
          {icon}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content side="top" variant="mono">
        <div className="flex flex-col gap-1">
          <span>{t('ccAgent.sidebar.scheduleBinding.label')}</span>
          {schedules.map((s) => (
            <div key={s.id} className="flex flex-col gap-0.5">
              <span>
                {t('ccAgent.sidebar.scheduleBinding.tooltipName', { name: s.name })}
                {s.status === 'paused'
                  ? ` ${t('ccAgent.sidebar.scheduleBinding.pausedSuffix')}`
                  : ''}
              </span>
              <span>
                {t('ccAgent.sidebar.scheduleBinding.tooltipFrequency', {
                  frequency: frequencyText(s, t),
                })}
              </span>
            </div>
          ))}
        </div>
      </Tooltip.Content>
    </Tooltip.Root>
  );
}
