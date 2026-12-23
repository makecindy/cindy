import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { VendorIcon, engineIconKindOf } from '@/components/sidebar/VendorIcon';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { SESSION_READ_BATCH_LIMIT } from '../../../shared/sessionRead';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../shared/interruptedTurn';
import { formatSidebarTime } from './lib/formatSidebarTime';
import { getSessionDisplayTitle } from './lib/sessionDisplayTitle';
import { buildSessionSourceLabelMap } from './lib/sessionSourceLabel';
import { Checkbox } from '@/components/ui/checkbox';

const log = createLogger('interrupted-tasks-resume');

const MAX_LOAD_ATTEMPTS = 5;

let _load: { ownerId: string | null; promise: Promise<InterruptedTask[]> } | null = null;
const _handledOwnerIds = new Set<string | null>();
const _autoResumingOwnerIds = new Set<string | null>();

interface InterruptedTask {
  session: Session;
  interruptedAt: number;
  activity: string | null;
  botName: string | null;
}

async function loadBotNamesBySessionId(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const bots: unknown = await window.electronAPI.localDb.bots.list().catch(() => []);
  if (!Array.isArray(bots)) return names;
  for (const bot of bots as { name?: unknown; sessions?: unknown }[]) {
    if (typeof bot?.name !== 'string' || !Array.isArray(bot.sessions)) continue;
    for (const row of bot.sessions as { id?: unknown }[]) {
      if (typeof row?.id === 'string') names.set(row.id, bot.name);
    }
  }
  return names;
}

async function listStillInterruptedIds(): Promise<Set<string>> {
  const candidates = await window.electronAPI.localDb.sessions.interruptedResumeCandidates();
  return new Set(candidates.map((c) => c.sessionId));
}

async function loadInterruptedTasks(): Promise<InterruptedTask[]> {
  const sessionsApi = window.electronAPI.localDb.sessions;
  const candidates = await sessionsApi.interruptedResumeCandidates();
  if (candidates.length === 0) return [];
  const ids = candidates.map((c) => c.sessionId);
  const batches: Promise<Session[]>[] = [];
  for (let i = 0; i < ids.length; i += SESSION_READ_BATCH_LIMIT) {
    batches.push(sessionsApi.getMany(ids.slice(i, i + SESSION_READ_BATCH_LIMIT)));
  }
  const byId = new Map((await Promise.all(batches)).flat().map((s) => [s.id, s]));
  const botNames = [...byId.values()].some((s) => s.source === 'bot')
    ? await loadBotNamesBySessionId()
    : new Map<string, string>();
  return candidates
    .flatMap((c) => {
      const session = byId.get(c.sessionId);
      return session
        ? [
            {
              session,
              interruptedAt: c.interruptedAt,
              activity: c.activity,
              botName: botNames.get(session.id) ?? null,
            },
          ]
        : [];
    })
    .sort((a, b) => b.interruptedAt - a.interruptedAt);
}

async function loadInterruptedTasksWithRetry(): Promise<InterruptedTask[]> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await loadInterruptedTasks();
    } catch (err) {
      if (attempt >= MAX_LOAD_ATTEMPTS) {
        log.warn('interrupted tasks load gave up:', err);
        return [];
      }
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

function TaskCheckbox({
  checked,
  indeterminate = false,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel?: string;
}) {
  return (
    <Checkbox
      checked={checked}
      indeterminate={indeterminate}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

export function InterruptedTasksResumeDialog({ suspended = false, autoContinue = false, onPendingChange }: {
  suspended?: boolean;
  autoContinue?: boolean | null;
  onPendingChange?: (pending: boolean) => void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { dataOwnerId } = useAuth();
  const [tasks, setTasks] = useState<InterruptedTask[]>([]);
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(() => new Set());
  const [open, setOpen] = useState(false);
  const [refreshOnReveal, setRefreshOnReveal] = useState(suspended);

  useEffect(() => {
    let active = true;
    onPendingChange?.(true);
    setOpen(false);
    if (_load?.ownerId !== dataOwnerId) {
      _load = { ownerId: dataOwnerId, promise: loadInterruptedTasksWithRetry() };
    }
    if (autoContinue === null) {
      return () => {
        active = false;
      };
    }
    void _load.promise.then(async (loaded) => {
      if (!active) return;
      if (_handledOwnerIds.has(dataOwnerId) || loaded.length === 0) {
        onPendingChange?.(false);
        return;
      }
      log.info(`found ${loaded.length} interrupted task(s) to offer for resume`);
      if (!autoContinue) {
        setTasks(loaded);
        setDeselected(new Set());
        setOpen(true);
        return;
      }
      if (_autoResumingOwnerIds.has(dataOwnerId)) return;
      _autoResumingOwnerIds.add(dataOwnerId);
      try {
        const stillInterrupted = await listStillInterruptedIds().catch(() => null);
        if (!stillInterrupted) {
          log.warn(`failed to verify ${loaded.length} interrupted task(s) for automatic resume`);
          toast.error(tRef.current('chat.interruptedResumeDialog.continueFailed', { count: loaded.length }));
          if (active) {
            setTasks(loaded);
            setDeselected(new Set());
            setOpen(true);
          }
          return;
        }
        const ids = loaded
          .map((task) => task.session.id)
          .filter((id) => stillInterrupted.has(id));
        const results = await Promise.allSettled(
          ids.map((id) => makerChatStore.sendUiTrigger(id, CONTINUE_AFTER_APP_EXIT_PROMPT)),
        );
        const failedIds = new Set<string>();
        results.forEach((result, index) => {
          if (result.status === 'rejected') failedIds.add(ids[index]);
        });
        if (failedIds.size > 0) {
          log.warn(`failed to automatically continue ${failedIds.size}/${ids.length} interrupted task(s)`);
          toast.error(tRef.current('chat.interruptedResumeDialog.continueFailed', { count: failedIds.size }));
          if (active) {
            setTasks(loaded.filter((task) => failedIds.has(task.session.id)));
            setDeselected(new Set());
            setOpen(true);
          }
          return;
        }
        _handledOwnerIds.add(dataOwnerId);
        if (active) onPendingChange?.(false);
      } finally {
        _autoResumingOwnerIds.delete(dataOwnerId);
      }
    });
    return () => {
      active = false;
    };
  }, [autoContinue, dataOwnerId, onPendingChange]);

  useEffect(() => {
    if (suspended) {
      setRefreshOnReveal(true);
      return;
    }
    if (!refreshOnReveal || !open || autoContinue === null || _handledOwnerIds.has(dataOwnerId)) return;

    let active = true;
    void listStillInterruptedIds().catch(() => null).then((fresh) => {
      if (!active) return;
      if (fresh !== null && !_handledOwnerIds.has(dataOwnerId)) {
        const remaining = tasks.filter((task) => fresh.has(task.session.id));
        if (_load?.ownerId === dataOwnerId) _load = { ownerId: dataOwnerId, promise: Promise.resolve(remaining) };
        setTasks(remaining);
        setOpen(remaining.length > 0);
        onPendingChange?.(remaining.length > 0);
      }
      setRefreshOnReveal(false);
    });
    return () => { active = false; };
  }, [suspended, refreshOnReveal, open, autoContinue, tasks, dataOwnerId, onPendingChange]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      _handledOwnerIds.add(dataOwnerId);
      onPendingChange?.(false);
    }
    setOpen(next);
  };

  const sourceLabels = useMemo(
    () =>
      buildSessionSourceLabelMap(
        tasks.map((task) => task.session),
        [],
        t('ccAgent.sidebar.dialogues'),
        t('settings.cindyMake.title'),
      ),
    [tasks, t],
  );

  const total = tasks.length;
  const selectedIds = tasks.map((task) => task.session.id).filter((id) => !deselected.has(id));
  const selectedCount = selectedIds.length;

  const toggle = (id: string, checked: boolean) => {
    setDeselected((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = (checked: boolean) => {
    setDeselected(checked ? new Set() : new Set(tasks.map((task) => task.session.id)));
  };

  const handleContinue = () => {
    const picked = selectedIds;
    void (async () => {
      const stillInterrupted = await listStillInterruptedIds().catch(() => null);
      if (!stillInterrupted) {
        toast.error(t('chat.interruptedResumeDialog.continueFailed', { count: picked.length }));
        return;
      }
      const ids = picked.filter((id) => stillInterrupted.has(id));
      const results = await Promise.allSettled(
        ids.map((id) => makerChatStore.sendUiTrigger(id, CONTINUE_AFTER_APP_EXIT_PROMPT)),
      );
      const failed = results.filter((r) => r.status === 'rejected');
      if (failed.length === 0) return;
      log.warn(`failed to continue ${failed.length}/${ids.length} interrupted task(s)`);
      toast.error(t('chat.interruptedResumeDialog.continueFailed', { count: failed.length }));
    })();
  };

  if (total === 0) return null;

  const content = (
    <div>
      <div className="flex items-center justify-between px-2 pb-2 text-13">
        <label className="flex cursor-pointer items-center gap-2.5 font-medium text-[var(--confirm-title)]">
          <TaskCheckbox
            checked={selectedCount === total}
            indeterminate={selectedCount > 0 && selectedCount < total}
            onChange={toggleAll}
          />
          {t('chat.interruptedResumeDialog.selectAll')}
        </label>
        <span className="text-12 text-[var(--confirm-desc)]">
          {t('chat.interruptedResumeDialog.selectedCount', { selected: selectedCount, total })}
        </span>
      </div>
      <ul className="border-y border-[var(--border-default)] py-1">
        {tasks.map(({ session, interruptedAt, activity, botName }) => {
          const checked = !deselected.has(session.id);
          const title = getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t);
          const relative = formatSidebarTime(new Date(interruptedAt).toISOString(), t);
          const meta = [
            botName ?? sourceLabels.get(session.id),
            activity,
            Date.now() - interruptedAt < 60_000
              ? t('chat.interruptedResumeDialog.interruptedJustNow')
              : t('chat.interruptedResumeDialog.interruptedAgo', { time: relative }),
          ].filter(Boolean);
          return (
            <li key={session.id}>
              <label
                className={cn(
                  'flex cursor-pointer items-center gap-2.5 rounded-lg p-2',
                  'hover:bg-[var(--surface-hover)]',
                )}
              >
                <TaskCheckbox
                  checked={checked}
                  ariaLabel={title}
                  onChange={(next) => toggle(session.id, next)}
                />
                <VendorIcon
                  vendor={engineIconKindOf(session.agentKind)}
                  size={14}
                  colorClassName="text-[var(--confirm-desc)]"
                />
                <span className={cn('min-w-0 flex-1', !checked && 'opacity-50')}>
                  <span className="block truncate text-13 text-[var(--confirm-title)]">
                    {title}
                  </span>
                  <span className="mt-0.5 block truncate text-12 text-[var(--confirm-desc)]">
                    {meta.join(' · ')}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );

  return (
    <ConfirmDialog
      autoFocusConfirm
      open={open && !suspended && !refreshOnReveal}
      onOpenChange={handleOpenChange}
      maxWidth={460}
      title={t('chat.interruptedResumeDialog.title')}
      description={t('chat.interruptedResumeDialog.description', { count: total })}
      content={content}
      confirmText={
        selectedCount > 0
          ? t('chat.interruptedResumeDialog.continueSelected', { count: selectedCount })
          : t('chat.interruptedResumeDialog.continueNone')
      }
      cancelText={t('chat.interruptedResumeDialog.later')}
      confirmDisabled={selectedCount === 0}
      onConfirm={handleContinue}
    />
  );
}
