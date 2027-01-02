import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import type { ImExistingTask, ImProjectUse } from '../../../shared/imExistingTasks';
import { useSettingsTarget } from './settingsTarget';

function existingTasksApi() {
  const maker = (window as { electronAPI?: Partial<Window['electronAPI']> }).electronAPI?.maker;
  return typeof maker?.imExistingTasksList === 'function' && typeof maker.imExistingTasksFollowDefault === 'function'
    ? maker
    : null;
}

export function imExistingTasksSupported(): boolean {
  return existingTasksApi() !== null;
}

export interface ImExistingTasksState {
  tasks: readonly ImExistingTask[];
  projectUses: readonly ImProjectUse[];
  pending: boolean;
  reload: () => void;
  follow: (sessionIds: string[]) => Promise<void>;
}

export function useImExistingTasks(): ImExistingTasksState {
  const { t } = useTranslation();
  const { deviceId } = useSettingsTarget();
  const [tasks, setTasks] = useState<readonly ImExistingTask[]>([]);
  const [projectUses, setProjectUses] = useState<readonly ImProjectUse[]>([]);
  const [pending, setPending] = useState(false);
  const revision = useRef(0);

  const reload = useCallback(() => {
    const current = ++revision.current;
    const api = deviceId ? null : existingTasksApi();
    if (!api) {
      setTasks([]);
      setProjectUses([]);
      return;
    }
    void api.imExistingTasksList()
      .then((view) => {
        if (current !== revision.current) return;
        setTasks(view.tasks);
        setProjectUses(view.projectUses ?? []);
      })
      .catch(() => {});
  }, [deviceId]);

  useEffect(() => {
    reload();
    window.addEventListener('focus', reload);
    return () => {
      revision.current += 1;
      window.removeEventListener('focus', reload);
    };
  }, [reload]);

  const follow = useCallback(async (sessionIds: string[]) => {
    const api = existingTasksApi();
    if (!api || sessionIds.length === 0) return;
    const current = ++revision.current;
    setPending(true);
    try {
      const result = await api.imExistingTasksFollowDefault(sessionIds);
      if (current === revision.current) setTasks(result.tasks);
      toast.success(t('settings.imBot.existing.followed', { count: result.changed }));
    } catch {
      toast.error(t('settings.imBot.existing.followFailed'));
    } finally {
      setPending(false);
    }
  }, [t]);

  return { tasks, projectUses, pending, reload, follow };
}

export function ImExistingTasksNote({ state, covers, className }: {
  state: ImExistingTasksState;
  covers: (task: ImExistingTask) => boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const apart = state.tasks.filter((task) => !task.followsDefault && covers(task));
  if (apart.length === 0) return null;
  return (
    <span data-im-existing-tasks="" className={className}>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span title={apart.map((task) => task.title).join('\n')}>
          {t('settings.imBot.existing.notFollowing', { count: apart.length })}
        </span>
        <Button
          data-settings-search-action="Switch these existing tasks to the model chosen here"
          variant="secondary"
          size="xs"
          compact
          type="button"
          disabled={state.pending}
          onClick={() => void state.follow(apart.map((task) => task.sessionId))}
        >
          {t('settings.imBot.existing.follow')}
        </Button>
      </span>
    </span>
  );
}
