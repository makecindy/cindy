import { useCallback, useEffect, useRef, useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { formatRelative } from '@/hooks/useRelativeTime';
import { sessionsStore } from '@/lib/sessionsStore';
import { toast } from '@/lib/toast';
import { SettingsCard } from '@/components/ui/settings-rows';
import type { PluginBackgroundTask } from '../../../shared/pluginTasks';
import { PluginLimitedList } from './PluginPermissionList';

const SECTION_CLASS = 'mt-10';
const HEADING_CLASS = 'text-18 font-medium leading-[1.444] text-[var(--text-primary)]';

export interface PluginBackgroundTasksSectionProps {
  ghostId: string;
  installed: boolean;
  hiddenTasksDeclared: boolean;
}

export function PluginBackgroundTasksSection(props: PluginBackgroundTasksSectionProps) {
  if (!props.installed) return null;
  return <PluginBackgroundTasksSectionInner key={props.ghostId} {...props} />;
}

function PluginBackgroundTasksSectionInner({ ghostId, hiddenTasksDeclared }: PluginBackgroundTasksSectionProps) {
  const { t } = useTranslation();
  const inRouter = useInRouterContext();
  const [items, setItems] = useState<PluginBackgroundTask[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [revealing, setRevealing] = useState<string | null>(null);

  const latestRefresh = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latestRefresh.current;
    try {
      const result = await window.electronAPI.ghosts.listBackgroundTasks(ghostId);
      if (request !== latestRefresh.current) return;
      setItems(Array.isArray(result?.items) ? result.items : []);
      setLoadFailed(false);
    } catch {
      if (request === latestRefresh.current) setLoadFailed(true);
    }
  }, [ghostId]);

  useEffect(() => {
    void refresh();
    const unsubscribe = sessionsStore.subscribePatches((_id, patch) => {
      if (Object.prototype.hasOwnProperty.call(patch, 'hiddenAt')) void refresh();
    });
    return () => {
      latestRefresh.current++;
      unsubscribe();
    };
  }, [refresh]);

  const reveal = async (task: PluginBackgroundTask) => {
    if (revealing) return;
    setRevealing(task.taskId);
    try {
      await window.electronAPI.ghosts.revealBackgroundTask(ghostId, task.taskId);
      toast.success(t('settings.ghosts.backgroundTasks.revealed'));
    } catch {
      toast.error(t('settings.ghosts.backgroundTasks.revealFailed'));
    } finally {
      setRevealing(null);
      void refresh();
    }
  };

  if (!hiddenTasksDeclared && (items === null || items.length === 0)) return null;

  return (
    <section className={SECTION_CLASS} aria-labelledby="ghost-background-tasks-title">
      <div className="flex min-h-[26px] items-center justify-between gap-4">
        <h2 id="ghost-background-tasks-title" className={HEADING_CLASS}>
          {t('settings.ghosts.backgroundTasks.title')}
        </h2>
        <Tip text={t('settings.ghosts.backgroundTasks.refresh')}>
          <Button
            type="button"
            variant="secondary"
            tone="quiet"
            size="sm"
            className="w-7 p-0"
            onClick={() => void refresh()}
            aria-label={t('settings.ghosts.backgroundTasks.refresh')}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </Button>
        </Tip>
      </div>
      <SettingsCard className="mt-4">
        <p className="plugin-wallpaper-note px-5 pt-4 text-13 leading-5 text-[var(--text-secondary)]">
          {t('settings.ghosts.backgroundTasks.description')}
        </p>
        {loadFailed ? (
          <p className="px-5 py-4 text-13 leading-5 text-[var(--warning-fg)]">
            {t('settings.ghosts.backgroundTasks.loadFailed')}
          </p>
        ) : items === null ? (
          <p className="px-5 py-4 text-13 leading-5 text-[var(--text-tertiary)]">
            {t('settings.ghosts.backgroundTasks.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="px-5 py-4 text-13 leading-5 text-[var(--text-tertiary)]">
            {t('settings.ghosts.backgroundTasks.empty')}
          </p>
        ) : (
          <PluginLimitedList items={items} choiceKey="backgroundTasks" buttonClassName="mx-5 mb-3"
            className="divide-y divide-[color-mix(in_srgb,var(--border-default)_72%,transparent)]" renderItem={task => (
              <li
                key={task.taskId}
                data-testid="plugin-background-task"
                className="flex min-h-14 items-center gap-3 px-5 py-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-14 font-medium leading-[1.571] text-[var(--text-primary)]">
                    {task.title}
                  </p>
                  <p className="mt-0.5 truncate text-12 leading-[1.5] text-[var(--text-tertiary)]">
                    {t(
                      task.running
                        ? 'settings.ghosts.backgroundTasks.statusRunning'
                        : task.status === 'archived'
                          ? 'settings.ghosts.backgroundTasks.statusArchived'
                          : 'settings.ghosts.backgroundTasks.statusIdle',
                    )}
                    {' · '}
                    {t('settings.ghosts.backgroundTasks.lastActive', {
                      time: formatRelative(task.updatedAt, Date.now(), t),
                    })}
                  </p>
                </div>
                {inRouter ? <OpenTaskButton taskId={task.taskId} /> : null}
                <Button
                  variant="secondary"
                  size="sm"
                  compact
                  type="button"
                  loading={revealing === task.taskId}
                  disabled={revealing !== null && revealing !== task.taskId}
                  onClick={() => void reveal(task)}
                >
                  {t('settings.ghosts.backgroundTasks.reveal')}
                </Button>
              </li>
            )} />
        )}
      </SettingsCard>
    </section>
  );
}

function OpenTaskButton({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <Button
      variant="secondary"
      size="sm"
      compact
      tone="quiet"
      type="button"
      onClick={() => navigate(`/cc-agent/${taskId}`)}
    >
      {t('settings.ghosts.backgroundTasks.open')}
    </Button>
  );
}
