import { schedulePrTriggers } from '@cindy/maker-scheduler/pr-trigger';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowUpToLine,
  Copy,
  FolderGit2,
  FolderMinus,
  Pause,
  Pencil,
  Play,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import type { Schedule } from '@cindy/maker-scheduler';
import type { ResidentExecutorState } from '@cindy/maker-shared/resident-executor';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { formatLastRun, formatNextRun } from '../lib/formatters';
import { deferralReasonKey } from '../lib/deferralReason';
import { Badge } from '@/components/ui/badge';

interface Props {
  schedule: Schedule;
  selected: boolean;
  unreadCount?: number;
  onSelect: (s: Schedule) => void;
  onTogglePause?: (s: Schedule) => void | Promise<void>;
  onDuplicate?: (s: Schedule) => void | Promise<void>;
  onDelete?: (s: Schedule) => void | Promise<void>;
  onRename?: (s: Schedule, newName: string) => void | Promise<void>;
  onPromoteToProject?: (s: Schedule) => void | Promise<void>;
  onEditProjectSchedule?: (s: Schedule) => void | Promise<void>;
  onCloneToUser?: (s: Schedule) => void | Promise<void>;
  onRemoveProjectSchedule?: (s: Schedule) => void | Promise<void>;
  onRunNow?: (s: Schedule) => void | Promise<void>;
  runBusy?: boolean;
  waitingForResources?: { inFlight: number; maxConcurrentRuns: number };
  queuedForSession?: boolean;
  deferredForSession?: { count: number; firstAt: number; lastReason?: string };
  /** 持续运行自动化的执行体状态（列表用状态点，读不到 unknown）。 */
  residentState?: ResidentExecutorState;
}

export function TaskListCell({
  schedule: s,
  selected,
  unreadCount = 0,
  onSelect,
  onTogglePause,
  onDuplicate,
  onDelete,
  onRename,
  onPromoteToProject,
  onEditProjectSchedule,
  onCloneToUser,
  onRemoveProjectSchedule,
  onRunNow,
  runBusy = false,
  waitingForResources,
  queuedForSession = false,
  deferredForSession,
  residentState,
}: Props) {
  const { t } = useTranslation();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const isPausedSch = s.status === 'paused';
  const isExpiredSch = s.status === 'expired';
  const isProjectSchedule = s.source === 'project';
  const canRename = !!onRename && !isProjectSchedule;
  const canDelete = !!onDelete && !isProjectSchedule;
  const canPromote = !!onPromoteToProject && !isProjectSchedule;
  const canEditProject = !!onEditProjectSchedule && isProjectSchedule;
  const canCloneToUser = !!onCloneToUser && isProjectSchedule;
  const canRemoveProject = !!onRemoveProjectSchedule && isProjectSchedule;
  const canDuplicate = !!onDuplicate;
  const hasUnreadRuns = unreadCount > 0;
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if (
        !onTogglePause &&
        !canDuplicate &&
        !canDelete &&
        !canRename &&
        !canPromote &&
        !canEditProject &&
        !canCloneToUser &&
        !canRemoveProject
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      setMenuPos({ x: e.clientX, y: e.clientY });
    },
    [
      onTogglePause,
      canDuplicate,
      canDelete,
      canRename,
      canPromote,
      canEditProject,
      canCloneToUser,
      canRemoveProject,
    ],
  );
  const isPaused = s.status === 'paused';
  const lastText = formatLastRun(s.lastFiredAt, Date.now(), t);
  const nextText = s.status === 'active' ? formatNextRun(s.nextFireAt, Date.now(), t) : null;
  const isResident = s.lifecycle === 'resident';
  const prRule = schedulePrTriggers(s)[0];
  let subtitle: string | null;
  if (queuedForSession) {
    subtitle = t('scheduler.cell.subtitleQueuedForSession');
  } else if (waitingForResources) {
    subtitle = t('scheduler.cell.subtitleWaitingForResources', {
      inFlight: waitingForResources.inFlight,
      max: waitingForResources.maxConcurrentRuns,
    });
  } else if (s.status === 'active' && deferredForSession && deferredForSession.count > 0) {
    subtitle = t('scheduler.cell.subtitleDeferredForSession', {
      count: deferredForSession.count,
      reason: t(`scheduler.deferral.${deferralReasonKey(deferredForSession.lastReason)}`),
    });
  } else if (s.status === 'paused') {
    subtitle = t('scheduler.cell.subtitlePaused');
  } else if (isResident) {
    // 持续运行：上次运行时间被状态点取代；下一次何时触发仍有意义。
    subtitle = nextText;
  } else if (s.manual) {
    subtitle = lastText ?? (prRule ? t(`scheduler.prTrigger.${prRule.change}`) : s.webhookTrigger
      ? t(s.webhookTrigger.source?.preset === 'plugin' ? 'scheduler.webhook.pluginTitle' : 'scheduler.webhook.title') : t('scheduler.cell.subtitleManual'));
  } else if (!s.recurring) {
    subtitle = lastText ?? t('scheduler.cell.subtitleOnce');
  } else if (lastText && nextText) {
    subtitle = `${lastText} · ${nextText}`;
  } else {
    subtitle = lastText ?? nextText;
  }
  const hasMetaRow = Boolean(subtitle);

  const renameEnabled = canRename;
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(s.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  const enterEdit = useCallback(() => {
    setEditValue(s.name);
    committedRef.current = false;
    setIsEditing(true);
  }, [s.name]);

  const commitRename = useCallback(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = editValue.trim();
    setIsEditing(false);
    if (onRename && trimmed && trimmed !== s.name) {
      void onRename(s, trimmed);
    }
  }, [editValue, onRename, s]);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      if (isEditing) return;
      if (e.detail > 1) return;
      onSelect(s);
    },
    [isEditing, s, onSelect],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (!renameEnabled) return;
      e.stopPropagation();
      e.preventDefault();
      enterEdit();
    },
    [renameEnabled, enterEdit],
  );

  const handleKeyDown = useCallback(
    (ev: KeyboardEvent) => {
      if (isEditing) return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        onSelect(s);
      }
    },
    [isEditing, s, onSelect],
  );

  const handleRunNowClick = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      if (!onRunNow || runBusy) return;
      onSelect(s);
      await onRunNow(s);
    },
    [onSelect, onRunNow, runBusy, s],
  );

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      onContextMenu={handleContextMenu}
      className={cn(
        'group relative flex cursor-pointer flex-col gap-0.5 rounded-lg px-3 py-2',
        'outline-none transition-colors',
        'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        isPaused && !selected && 'opacity-70',
        selected
          ? 'bg-[var(--chat-input-chip-bg)]'
          : 'hover:bg-[var(--surface-hover)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)]',
      )}
    >
      {onRunNow && !isEditing && (
        <button
          type="button"
          onClick={(e) => void handleRunNowClick(e)}
          onKeyDown={(e) => e.stopPropagation()}
          disabled={runBusy}
          title={t('scheduler.button.runNow')}
          aria-label={t('scheduler.button.runNow')}
          className={cn(
            'absolute right-2 bottom-2.5 z-[1]',
            'flex size-5 items-center justify-center rounded-lg',
            'text-sidebar-action-icon',
            'opacity-0 transition-[opacity,background-color,color] duration-150',
            'group-hover:opacity-100 focus-visible:opacity-100',
            'hover:bg-sidebar-item-hover hover:text-foreground',
            'disabled:cursor-not-allowed',
            'disabled:group-hover:opacity-50 disabled:focus-visible:opacity-50',
          )}
        >
          <Play size={14} strokeWidth={2} />
        </button>
      )}
      <div
        className={cn(
          'flex min-w-0 items-center gap-2',
          onRunNow && !hasMetaRow && 'pr-5',
        )}
      >
        {isEditing ? (
          <input
            ref={inputRef}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                commitRename();
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                committedRef.current = true;
                setIsEditing(false);
              }
            }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            className={cn(
              'min-w-0 flex-1 h-5 px-1 -mx-1 py-0 rounded-full',
              'text-sm font-medium text-[var(--msg-assistant-text)]',
              'bg-transparent outline-none',
              'border-[1.5px] border-[var(--focus-ring)]',
            )}
          />
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            {isResident && <ResidentListDot state={residentState ?? 'unknown'} />}
            {hasUnreadRuns && <AttentionDot size={6} className="shrink-0" />}
            <span className="min-w-0 truncate text-sm font-medium text-[var(--msg-assistant-text)]">
              {s.name}
            </span>
          </span>
        )}
        {!isEditing && isProjectSchedule && (
          <Badge
            tone="outline"
            icon={<FolderGit2 size={10} strokeWidth={1.8} />}
            title={t('scheduler.projectAutomation.cell.tooltip')}
          >
            {t('scheduler.projectAutomation.cell.tag')}
          </Badge>
        )}
        {!isEditing && (prRule || s.webhookTrigger || s.manual || !s.recurring) && (
          <Badge tone="outline" className="translate-x-[2px]">
            {prRule ? (prRule.url.includes('/-/merge_requests/') ? 'MR' : 'PR') : s.webhookTrigger ? t(s.webhookTrigger.source?.preset === 'plugin' ? 'scheduler.cell.tagPluginEvent' : 'scheduler.cell.tagWebhook') : s.manual ? t('scheduler.cell.tagManual') : t('scheduler.cell.tagOnce')}
          </Badge>
        )}
      </div>
      {hasMetaRow && (
        <div className={cn('flex min-w-0 items-center gap-2', onRunNow && 'pr-5')}>
          {subtitle && (
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-11',
                isPaused
                  ? 'text-[var(--settings-section-desc)] dark:text-[var(--cmd-palette-item-meta)]'
                  : selected
                    ? 'text-[var(--settings-section-desc)]'
                    : 'text-[var(--cmd-palette-item-meta)]',
              )}
            >
              {subtitle}
            </span>
          )}
        </div>
      )}
      <DropdownMenu
        open={menuPos !== null}
        onOpenChange={(open) => {
          if (!open) setMenuPos(null);
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: menuPos?.x ?? 0,
              top: menuPos?.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          className="min-w-[180px]"
        >
          {canRename && (
            <DropdownMenuItem
              onSelect={enterEdit}
            >
              <Pencil size={13} strokeWidth={2} className="mr-2" />
              {t('scheduler.cell.menu.rename')}
            </DropdownMenuItem>
          )}
          {onTogglePause && (
            <DropdownMenuItem
              onSelect={() => void onTogglePause(s)}
              disabled={isExpiredSch}
            >
              {isPausedSch ? (
                <Play size={13} strokeWidth={2} className="mr-2" />
              ) : (
                <Pause size={13} strokeWidth={2} className="mr-2" />
              )}
              {isPausedSch ? t('scheduler.cell.menu.resume') : t('scheduler.cell.menu.pause')}
            </DropdownMenuItem>
          )}
          {canDuplicate && (
            <DropdownMenuItem onSelect={() => void onDuplicate(s)}>
              <Copy size={13} strokeWidth={2} className="mr-2" />
              {t('scheduler.cell.menu.duplicate')}
            </DropdownMenuItem>
          )}
          {canPromote && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => void onPromoteToProject(s)}
              >
                <ArrowUpToLine size={13} strokeWidth={2} className="mr-2" />
                {t('scheduler.list.promote.menu')}
              </DropdownMenuItem>
            </>
          )}
          {canEditProject && (
            <DropdownMenuItem
              onSelect={() => void onEditProjectSchedule(s)}
            >
              <Pencil size={13} strokeWidth={2} className="mr-2" />
              {t('scheduler.list.editProject.menu')}
            </DropdownMenuItem>
          )}
          {canCloneToUser && (
            <DropdownMenuItem
              onSelect={() => void onCloneToUser(s)}
            >
              <Copy size={13} strokeWidth={2} className="mr-2" />
              {t('scheduler.list.cloneToUser.menu')}
            </DropdownMenuItem>
          )}
          {canRemoveProject && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => void onRemoveProjectSchedule(s)}
              >
                <FolderMinus size={13} strokeWidth={2} className="mr-2" />
                {t('scheduler.list.removeProject.menu')}
              </DropdownMenuItem>
            </>
          )}
          {canDelete && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="danger" onSelect={() => void onDelete(s)}>
                <Trash2 size={13} strokeWidth={2} className="mr-2" />
                {t('scheduler.cell.menu.deleteAutomation')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** 列表状态点：运行中为呼吸点，熔断/无响应为红点，其余灰点；颜色语义沿用统一状态点规范。 */
function ResidentListDot({ state }: { state: ResidentExecutorState }) {
  const { t } = useTranslation();
  const label = t(`scheduler.resident.state.${state}`);
  if (state === 'stopped') return null;
  const tone = state === 'circuit_open' || state === 'unresponsive'
    ? 'bg-[var(--card-status-error)]'
    : state === 'running' || state === 'starting' || state === 'restarting'
      ? 'bg-[var(--msg-assistant-text)] animate-pulse'
      : 'bg-[var(--settings-section-desc)]';
  return (
    <span
      role="img"
      aria-label={t('scheduler.resident.stateAria', { status: label })}
      title={label}
      className={cn('h-1.5 w-1.5 shrink-0 rounded-full', tone)}
    />
  );
}
