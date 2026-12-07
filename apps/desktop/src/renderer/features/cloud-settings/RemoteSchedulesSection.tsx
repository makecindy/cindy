/**
 * RemoteSchedulesSection —— 在本机直接查看、启停和触发另一台设备上的定时任务。
 * ---------------------------------------------------------------------------
 * 走 Device Link 既有的 `maker:schedule:list` / `pause` / `resume` / `run-now`
 * 白名单通道，对 Mac / Windows / Linux 桌面、自建 Host 与云主机全设备通用。
 * 仅在页签激活且目标在线时读取一次，无后台轮询；操作完成后原地回读确认。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { ExternalLink, Play, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { scheduleDevicePath } from '@/features/scheduler/lib/scheduleSessionBinding';
import { toast } from '@/lib/toast';

function OpenInAutomationsButton({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      compact
      onClick={() => navigate(scheduleDevicePath(deviceId))}
    >
      <ExternalLink size={12} aria-hidden />
      {t('remoteDevice.schedules.manageInAutomations')}
    </Button>
  );
}

interface RemoteScheduleItem {
  id: string;
  name: string;
  status: 'active' | 'paused' | 'expired';
  cronExpr?: string;
  timezone?: string;
  manual?: boolean;
  intervalMs?: number;
  nextFireAt?: number | null;
  lastFiredAt?: number | null;
  lastFinishedAt?: number | null;
}

function parseScheduleList(raw: unknown): RemoteScheduleItem[] {
  if (!Array.isArray(raw)) return [];
  const items: RemoteScheduleItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id) continue;
    const status = r.status === 'active' || r.status === 'paused' || r.status === 'expired'
      ? r.status
      : 'paused';
    items.push({
      id: r.id,
      name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : r.id,
      status,
      cronExpr: typeof r.cronExpr === 'string' ? r.cronExpr : undefined,
      timezone: typeof r.timezone === 'string' ? r.timezone : undefined,
      manual: r.manual === true,
      intervalMs: typeof r.intervalMs === 'number' && Number.isFinite(r.intervalMs) ? r.intervalMs : undefined,
      nextFireAt: typeof r.nextFireAt === 'number' ? r.nextFireAt : null,
      lastFiredAt: typeof r.lastFiredAt === 'number' ? r.lastFiredAt : null,
      lastFinishedAt: typeof r.lastFinishedAt === 'number' ? r.lastFinishedAt : null,
    });
  }
  return items;
}

function formatScheduleHint(
  item: RemoteScheduleItem,
  t: (key: string, opts?: Record<string, unknown>) => string,
  locale: string,
): string {
  const parts: string[] = [];
  if (item.manual) {
    parts.push(t('remoteDevice.schedules.manualOnly'));
  } else if (item.intervalMs && item.intervalMs > 0) {
    const mins = Math.max(1, Math.round(item.intervalMs / 60_000));
    parts.push(t('remoteDevice.schedules.everyMinutes', { minutes: mins }));
  } else if (item.cronExpr) {
    parts.push(item.timezone ? `${item.cronExpr} (${item.timezone})` : item.cronExpr);
  }
  if (item.status === 'active' && item.nextFireAt) {
    const formatted = new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(item.nextFireAt));
    parts.push(t('remoteDevice.schedules.nextRun', { time: formatted }));
  } else if (item.lastFiredAt) {
    const formatted = new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(item.lastFiredAt));
    parts.push(t('remoteDevice.schedules.lastRun', { time: formatted }));
  }
  return parts.join(' · ');
}

export function RemoteSchedulesSection({
  deviceId,
  name,
  online,
  active,
}: {
  deviceId: string;
  name: string;
  online: boolean;
  active: boolean;
}) {
  const { t, i18n } = useTranslation();
  const inRouter = useInRouterContext();
  const [schedules, setSchedules] = useState<RemoteScheduleItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pauseConfirm, setPauseConfirm] = useState<{ item: RemoteScheduleItem; inflight: number } | null>(null);
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    if (!deviceId || !online) return;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const raw = await invoke(deviceId, 'maker:schedule:list', [undefined, { summaryOnly: true }]);
      if (requestSeq.current !== seq) return;
      setSchedules(parseScheduleList(raw));
    } catch {
      if (requestSeq.current !== seq) return;
      setError(t('remoteDevice.schedules.loadFailed'));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, [deviceId, online, t]);

  useEffect(() => {
    if (!active || !online || !deviceId) return;
    void load();
    return () => {
      requestSeq.current += 1;
    };
  }, [active, online, deviceId, load]);

  const setItemBusy = (id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const commitToggleSchedule = async (item: RemoteScheduleItem, enabled: boolean) => {
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke || !online) return;
    setItemBusy(item.id, true);
    try {
      await invoke(deviceId, enabled ? 'maker:schedule:resume' : 'maker:schedule:pause', [item.id]);
      setSchedules((prev) =>
        prev?.map((entry) =>
          entry.id === item.id ? { ...entry, status: enabled ? 'active' : 'paused' } : entry,
        ) ?? null,
      );
      toast.success(
        t(enabled ? 'remoteDevice.schedules.resumed' : 'remoteDevice.schedules.paused', {
          name: item.name,
        }),
      );
      void load();
    } catch {
      toast.error(t('remoteDevice.schedules.actionFailed'));
    } finally {
      setItemBusy(item.id, false);
    }
  };

  const toggleSchedule = async (item: RemoteScheduleItem, enabled: boolean) => {
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke || !online) return;
    if (!enabled) {
      setItemBusy(item.id, true);
      let inflight = 0;
      try {
        const raw = await invoke(deviceId, 'maker:schedule:get-inflight-count', [item.id]);
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) inflight = raw;
      } catch {
        inflight = 0;
      } finally {
        setItemBusy(item.id, false);
      }
      if (inflight > 0) {
        setPauseConfirm({ item, inflight });
        return;
      }
    }
    await commitToggleSchedule(item, enabled);
  };

  const runNow = async (item: RemoteScheduleItem) => {
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke || !online) return;
    setItemBusy(item.id, true);
    try {
      await invoke(deviceId, 'maker:schedule:run-now', [item.id]);
      toast.success(t('remoteDevice.schedules.triggered', { name: item.name }));
    } catch {
      toast.error(t('remoteDevice.schedules.actionFailed'));
    } finally {
      setItemBusy(item.id, false);
    }
  };

  return (
    <SettingsSection
      variant="page"
      title={t('remoteDevice.schedules.title')}
      description={t('remoteDevice.schedules.description', { device: name })}
      action={
        <div className="flex items-center gap-2">
          {inRouter && <OpenInAutomationsButton deviceId={deviceId} />}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            compact
            loading={loading}
            disabled={!online || loading}
            onClick={() => void load()}
          >
            <RefreshCw size={12} />
            {t('settings.devices.refresh')}
          </Button>
        </div>
      }
    >
      {error ? (
        <ErrorNotice
          message={t('remoteDevice.schedules.loadFailedTitle')}
          description={error}
          actions={
            <Button type="button" variant="secondary" size="sm" onClick={() => void load()}>
              {t('settings.ghosts.remote.retry')}
            </Button>
          }
        />
      ) : loading && schedules === null ? (
        <SettingsCard>
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-13 text-[var(--text-secondary)]">
            <Spinner size={14} />
            <span>{t('settings.ghosts.remote.configurationLoading')}</span>
          </div>
        </SettingsCard>
      ) : schedules && schedules.length === 0 ? (
        <SettingsCard>
          <div className="px-4 py-8 text-center text-13 text-[var(--text-tertiary)]">
            {t('remoteDevice.schedules.empty', { device: name })}
          </div>
        </SettingsCard>
      ) : schedules ? (
        <SettingsCard>
          {schedules.map((item) => {
            const busy = busyIds.has(item.id);
            const isExpired = item.status === 'expired';
            return (
              <SettingsRow
                key={item.id}
                title={
                  <span className="inline-flex items-center gap-2">
                    <span className="truncate">{item.name}</span>
                    {isExpired ? (
                      <Badge size="xs" tone="neutral">
                        {t('remoteDevice.schedules.expired')}
                      </Badge>
                    ) : null}
                  </span>
                }
                hint={formatScheduleHint(item, t, i18n.language)}
                trailing={
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      compact
                      disabled={!online || busy}
                      onClick={() => void runNow(item)}
                      aria-label={t('remoteDevice.schedules.runNowAria', { name: item.name })}
                    >
                      <Play size={12} />
                      {t('remoteDevice.schedules.runNow')}
                    </Button>
                    {!isExpired && (
                      <Switch
                        checked={item.status === 'active'}
                        disabled={!online || busy}
                        onCheckedChange={(checked) => void toggleSchedule(item, checked)}
                        aria-label={t('remoteDevice.schedules.toggleAria', { name: item.name })}
                      />
                    )}
                  </div>
                }
              />
            );
          })}
        </SettingsCard>
      ) : null}

      <ConfirmDialog
        open={pauseConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setPauseConfirm(null);
        }}
        title={pauseConfirm ? t('scheduler.confirm.pause.title', { name: pauseConfirm.item.name }) : ''}
        description={
          pauseConfirm
            ? t('scheduler.confirm.pause.withInflight', { count: pauseConfirm.inflight })
            : undefined
        }
        confirmText={t('scheduler.confirm.pause.confirm')}
        cancelText={t('scheduler.confirm.pause.cancel')}
        loading={pauseConfirm !== null && busyIds.has(pauseConfirm.item.id)}
        onConfirm={() => {
          const target = pauseConfirm?.item;
          setPauseConfirm(null);
          if (target) void commitToggleSchedule(target, false);
        }}
      />
    </SettingsSection>
  );
}
