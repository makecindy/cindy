import type { TFunction } from 'i18next';
import type { RemoteSessionListItem } from '@/session/sessionList';
import { resolveSingleRowStatus } from './sessionRightStatus';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function automationGroupPreview(
  item: RemoteSessionListItem,
  sessionCount: number,
  t: TFunction,
  now: number,
): string {
  const info = item.scheduleInfo;
  const unread = info?.unreadCount ?? 0;
  const waiting = item.pendingInteractionCount + (item.automationGroup?.items.filter(
    (run) => run.pendingInteractionCount === 0 && resolveSingleRowStatus(run, false) === 'awaiting',
  ).length ?? 0);
  if (unread > 0 || waiting > 0) {
    return [
      unread > 0 ? t('devices.list.preview.needAttention', { count: unread }) : null,
      waiting > 0 ? t('devices.list.preview.waiting', { count: waiting }) : null,
    ].filter(Boolean).join(' · ');
  }
  if (info?.running) return t('devices.list.preview.automationRunning');
  const runCount = t('devices.list.preview.runCount', { count: sessionCount });
  if (info?.allSchedulesStopped) return `${t('devices.list.preview.stopped')} · ${runCount}`;
  if (info?.scheduleStatus === 'active' && typeof info.nextFireAt === 'number') {
    return `${nextRunText(info.nextFireAt - now, t)} · ${runCount}`;
  }
  return t('devices.list.preview.totalRuns', { count: sessionCount });
}

function nextRunText(diffMs: number, t: TFunction): string {
  if (diffMs < MINUTE_MS) return t('devices.list.preview.imminent');
  if (diffMs < HOUR_MS) {
    return t('devices.list.preview.nextRunMinutes', { count: Math.floor(diffMs / MINUTE_MS) });
  }
  if (diffMs < DAY_MS) {
    return t('devices.list.preview.nextRunHours', { count: Math.floor(diffMs / HOUR_MS) });
  }
  return t('devices.list.preview.nextRunDays', { count: Math.floor(diffMs / DAY_MS) });
}
