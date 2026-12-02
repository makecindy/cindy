import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  effectiveScheduleCindyNotifyMode,
  isScheduleCindyNotifyOverridden,
  type Schedule,
  type SchedulerEvent,
} from '@cindy/maker-scheduler';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { useAutomationNotificationSettings } from '@/hooks/useAutomationNotificationSettings';
import { useNotificationSettings } from '@/hooks/useNotificationSettings';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { notificationSettings } from './NotificationSection.settings-search';

/**
 * NotificationSection — Settings 页"通知"区块。
 *
 * 1. 系统通知 — CC Agent session 完成 / 待回复时弹系统 toast（默认开）。
 * 2. 自动化完成提醒 — 定时自动化成功完成时是否在 Cindy 内提醒（默认开，main 持久化）。
 *    当存在单独覆盖了 Cindy 提醒的自动化任务时，底部提供默认折叠的汇总列表，
 *    支持一键跳转编辑或恢复跟随全局。
 * 飞书通知与企业微信群通知已迁移至「IM 机器人」页各自对应的渠道卡片内。
 */
export function NotificationSection() {
  const { enabled, setEnabled } = useNotificationSettings();
  const {
    enabled: automationCompletionEnabled,
    setEnabled: setAutomationCompletionEnabled,
  } = useAutomationNotificationSettings();
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [overridesExpanded, setOverridesExpanded] = useState(false);
  const [resettingIds, setResettingIds] = useState<ReadonlySet<string>>(() => new Set());
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  // Desktop hosts treat legacy schedules with omitted notify.cindy + desktop=false as opted out;
  // Headless Host defaults notify.desktop to false and inherits the global setting instead.
  const legacyDesktopFalseAsOff = window.electronAPI?.hostConnection?.client !== 'browser';

  const refreshSchedules = useCallback(async () => {
    const listSchedules = window.electronAPI?.maker?.schedule?.list;
    if (!listSchedules) return;
    const seq = ++refreshSeqRef.current;
    try {
      const items = await listSchedules();
      if (!mountedRef.current || refreshSeqRef.current !== seq) return;
      setSchedules(Array.isArray(items) ? (items as Schedule[]) : []);
    } catch {
      // Non-fatal: settings remain usable if scheduler is still starting up.
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshSchedules();
    const off = window.electronAPI?.maker?.schedule?.onEvent?.((raw, ownerStamp) => {
      if (ownerStamp && !isDataOwnerPushCurrent(ownerStamp)) return;
      const event = raw as SchedulerEvent;
      if (event.type === 'changed') {
        void refreshSchedules();
      }
    });
    return () => {
      mountedRef.current = false;
      off?.();
    };
  }, [refreshSchedules]);

  const overriddenSchedules = useMemo(
    () =>
      schedules
        .filter(
          (s) =>
            s.source !== 'bot' &&
            isScheduleCindyNotifyOverridden(s.notify, { legacyDesktopFalseAsOff }),
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    [legacyDesktopFalseAsOff, schedules],
  );

  const handleEditSchedule = useCallback(
    (scheduleId: string) => {
      navigate(
        `/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}&edit=${Date.now()}`,
      );
    },
    [navigate],
  );

  const handleResetToGlobal = useCallback(
    async (schedule: Schedule) => {
      const updateSchedule = window.electronAPI?.maker?.schedule?.update;
      if (!updateSchedule) return;
      setResettingIds((prev) => {
        const next = new Set(prev);
        next.add(schedule.id);
        return next;
      });
      try {
        await updateSchedule(schedule.id, {
          notify: {
            ...schedule.notify,
            cindy: 'inherit',
          },
        });
        await refreshSchedules();
      } catch (err) {
        if (mountedRef.current) {
          toast.error(err instanceof Error ? err.message : t('settings.defaults.restoreFailed'));
        }
        await refreshSchedules();
      } finally {
        if (mountedRef.current) {
          setResettingIds((prev) => {
            const next = new Set(prev);
            next.delete(schedule.id);
            return next;
          });
        }
      }
    },
    [refreshSchedules, t],
  );

  return (
    <SettingsSection title={t('settings.notifications.title')}>
      <SettingsCard>
        <SettingsRow
          title={
            <span id={notificationSettings.notificationsSessionDoneLabel.targetId}>
              {t(notificationSettings.notificationsSessionDoneLabel.titleKey)}
            </span>
          }
          hint={t(notificationSettings.notificationsSessionDoneLabel.descriptionKey)}
          trailing={
            <Switch
              data-setting-id={notificationSettings.notificationsSessionDoneLabel.id}
              checked={enabled}
              onCheckedChange={setEnabled}
              aria-label={t('settings.notifications.sessionDoneAria')}
            />
          }
        />
        <SettingsRow
          title={
            <span id={notificationSettings.notificationsAutomationCompletionLabel.targetId}>
              {t(notificationSettings.notificationsAutomationCompletionLabel.titleKey)}
            </span>
          }
          hint={t(notificationSettings.notificationsAutomationCompletionLabel.descriptionKey)}
          trailing={
            <Switch
              data-setting-id={notificationSettings.notificationsAutomationCompletionLabel.id}
              checked={automationCompletionEnabled}
              onCheckedChange={setAutomationCompletionEnabled}
              aria-label={t('settings.notifications.automationCompletionAria')}
            />
          }
        />
        {overriddenSchedules.length > 0 && (
          <div className="border-t border-[var(--border-default)]">
            <button
              type="button"
              data-settings-search-action="Expand or collapse the list of automations overriding Cindy completion alerts"
              aria-expanded={overridesExpanded}
              onClick={() => setOverridesExpanded((prev) => !prev)}
              className={cn(
                'flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left',
                'text-12 font-medium text-[var(--text-secondary)]',
                'transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
              )}
            >
              <span>
                {t('settings.notifications.automationOverridesSummary', {
                  count: overriddenSchedules.length,
                })}
              </span>
              <ChevronRight
                size={14}
                strokeWidth={2}
                className={cn(
                  'shrink-0 text-[var(--text-tertiary)] transition-transform duration-150',
                  overridesExpanded && 'rotate-90',
                )}
              />
            </button>
            <Collapse open={overridesExpanded}>
              <div className="border-t border-[var(--border-default)] divide-y divide-[var(--border-default)]">
                {overriddenSchedules.map((schedule) => {
                  const mode = effectiveScheduleCindyNotifyMode(schedule.notify, {
                    legacyDesktopFalseAsOff,
                  });
                  const isResetting = resettingIds.has(schedule.id);
                  return (
                    <div
                      key={schedule.id}
                      className="flex items-center justify-between gap-3 px-4 py-2.5"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="truncate text-13 text-[var(--text-primary)]">
                          {schedule.name}
                        </span>
                        <Badge
                          tone={mode === 'on' ? 'neutral' : 'outline'}
                          size="xs"
                        >
                          {mode === 'on'
                            ? t('settings.notifications.automationOverrideOn')
                            : t('settings.notifications.automationOverrideOff')}
                        </Badge>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          data-settings-search-action="Open the selected automation in the scheduler editor"
                          variant="secondary"
                          tone="quiet"
                          size="xs"
                          compact
                          onClick={() => handleEditSchedule(schedule.id)}
                        >
                          {t('settings.notifications.automationOverrideEdit')}
                        </Button>
                        {schedule.source !== 'project' && (
                          <Button
                            type="button"
                            data-settings-search-action="Reset the selected automation to follow the global completion alert setting"
                            variant="secondary"
                            tone="quiet"
                            size="xs"
                            compact
                            disabled={isResetting}
                            onClick={() => void handleResetToGlobal(schedule)}
                          >
                            {t('settings.notifications.automationOverrideReset')}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Collapse>
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
