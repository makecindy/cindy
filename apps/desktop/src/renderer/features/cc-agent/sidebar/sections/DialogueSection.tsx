import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, SlidersHorizontal, SquarePen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { useSidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { sessionActivityMs } from '../../lib/dateSessionGrouping';
import { sessionRecencyMs, type MainListPriorityContext } from '../../lib/mainListModel';
import { SectionCollapse } from '../SectionCollapse';
import { getDialogueCollapseLimit } from '../../lib/sidebarCollapseConfig';
import { SessionEntryList } from '../SessionEntryList';
import type { SessionClickHandler } from '../SessionItem';
import type {
  AutomationScheduleAction,
  AutomationScheduleSessionInfo,
  AutomationSessionGroup,
} from '../../lib/automationSidebarGrouping';
import type { Session } from '@/lib/ccAgent.types';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { SessionMoveTarget } from '../sessionMoveTarget';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from '../menuStyles';

export type DialogueSortBy = 'recency' | 'time' | 'title';

const DIALOGUE_SORT_OPTIONS: ReadonlyArray<{
  value: DialogueSortBy;
  labelKey: string;
}> = [
  { value: 'recency', labelKey: 'ccAgent.sidebar.dialogueSort.recency' },
  { value: 'time', labelKey: 'ccAgent.sidebar.dialogueSort.time' },
  { value: 'title', labelKey: 'ccAgent.sidebar.dialogueSort.title' },
];

const HEADER_HOVER_ACTION_CLASS = cn(
  'pointer-events-none opacity-0 transition-opacity duration-150',
  'group-hover/sidebar-header:pointer-events-auto group-hover/sidebar-header:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100',
);

const HEADER_ACTIONS_CLASS = cn('flex items-center gap-0.5 -mt-px', HEADER_HOVER_ACTION_CLASS);

export interface DialogueSectionProps {
  sessions: Session[];
  isLoading: boolean;
  activeSessionId?: string;
  runningSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick: SessionClickHandler;
  onAction: (id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive') => void;
  onRename: (id: string, title: string) => void;
  onTogglePin: (id: string, currentlyPinned: boolean) => void;
  onMoveSession?: (id: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
  onScheduleAction: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  onCreateDialogue: () => void;
  createDisabled?: boolean;
  sortBy: DialogueSortBy;
  onSortByChange: (value: DialogueSortBy) => void;
}

function statusRank(session: Session): number {
  if (session.status === 'active') return 0;
  if (session.status === 'archived') return 1;
  return 2;
}

export function compareDialogueSessions(
  a: Session,
  b: Session,
  sortBy: DialogueSortBy,
  priorityContext?: MainListPriorityContext,
): number {
  const status = statusRank(a) - statusRank(b);
  if (status !== 0) return status;
  if (sortBy === 'time') return sessionActivityMs(a) - sessionActivityMs(b);
  if (sortBy === 'title') {
    const title = a.title.localeCompare(b.title, undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (title !== 0) return title;
  } else {
    const recency = sessionRecencyMs(b, priorityContext) - sessionRecencyMs(a, priorityContext);
    if (recency !== 0) return recency;
  }
  return a.id.localeCompare(b.id);
}

export function DialogueSection({
  sessions,
  isLoading,
  activeSessionId,
  runningSessionIds,
  attachedSessionIds,
  notifications,
  scheduleSessionIndex,
  selectedSessionIds,
  onSessionClick,
  onAction,
  onRename,
  onTogglePin,
  onMoveSession,
  projectOptions,
  onScheduleAction,
  onCreateDialogue,
  createDisabled = false,
  sortBy,
  onSortByChange,
}: DialogueSectionProps) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const { mode: mainViewMode } = useSidebarMainViewMode();
  const sortedSessions = useMemo(
    () => sessions.slice().sort((a, b) => compareDialogueSessions(a, b, sortBy)),
    [sessions, sortBy],
  );
  const sortByLabel = t(
    DIALOGUE_SORT_OPTIONS.find((option) => option.value === sortBy)?.labelKey ??
      'ccAgent.sidebar.dialogueSort.recency',
  );
  const ToggleIcon = collapsed ? ChevronRight : ChevronDown;
  const toggleLabel = collapsed
    ? t('ccAgent.sidebar.dialoguesToggleExpand')
    : t('ccAgent.sidebar.dialoguesToggleCollapse');

  return (
    <div className="flex flex-col gap-0.5 w-full">
      <div data-scroll-key="s:dialogues" className="group/sidebar-header flex h-6 items-center justify-between pr-0 pl-6">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setCollapsed((value) => !value)}
            aria-expanded={!collapsed}
            className="text-sm font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]"
          >
            {t('ccAgent.sidebar.dialogues')}
          </button>
          <div className={HEADER_HOVER_ACTION_CLASS}>
            <Tip text={toggleLabel} side="bottom">
              <button
                type="button"
                onClick={() => setCollapsed((value) => !value)}
                aria-label={toggleLabel}
                aria-expanded={!collapsed}
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg',
                  'text-[var(--sidebar-list-muted)]',
                  'transition-colors hover:text-[var(--sidebar-nav-text)]',
                )}
              >
                <ToggleIcon size={13} strokeWidth={2} />
              </button>
            </Tip>
          </div>
        </div>
        <div className={HEADER_ACTIONS_CLASS}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Tip text={t('ccAgent.sidebar.dialogueSettings')} side="bottom">
                <button
                  type="button"
                  aria-label={t('ccAgent.sidebar.dialogueSettingsAria', { sortBy: sortByLabel })}
                  className={cn(
                    'flex h-7 w-7 items-center justify-center rounded-lg',
                    'text-[var(--sidebar-list-muted)]',
                    'transition-colors hover:text-[var(--sidebar-nav-text)]',
                  )}
                >
                  <SlidersHorizontal size={14} strokeWidth={2} />
                </button>
              </Tip>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="start" sideOffset={8} className="w-[196px]">
              <div className="px-2 py-1.5 text-xs font-medium text-[var(--cmd-palette-item-meta)]">
                {t('ccAgent.sidebar.dialogueSettings')}
              </div>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
                  <span className="truncate">{t('ccAgent.sidebar.dialogueSortHeading')}</span>
                  <span className="ml-auto max-w-[80px] truncate text-right text-[var(--cmd-palette-item-meta)]">
                    {sortByLabel}
                  </span>
                  <ChevronRight
                    size={14}
                    className="shrink-0 text-[var(--cmd-palette-item-meta)]"
                  />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent sideOffset={8} className="w-[180px]">
                  {DIALOGUE_SORT_OPTIONS.map((option) => (
                    <DropdownMenuItem
                      key={option.value}
                      onSelect={() => onSortByChange(option.value)}
                      className={MENU_ITEM_CLASS}
                    >
                      <span className="truncate">{t(option.labelKey)}</span>
                      {sortBy === option.value && (
                        <Check
                          size={15}
                          className="ml-auto shrink-0 text-[var(--msg-assistant-text)]"
                        />
                      )}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tip text={t('ccAgent.sidebar.newDialogue')} side="bottom">
            <button
              type="button"
              onClick={onCreateDialogue}
              disabled={createDisabled}
              aria-label={t('ccAgent.sidebar.newDialogue')}
              className={cn(
                'flex h-7 w-7 items-center justify-center rounded-lg',
                'text-[var(--text-tertiary)]',
                'transition-colors hover:text-[var(--text-secondary)]',
              )}
            >
              <SquarePen size={14} strokeWidth={2} />
            </button>
          </Tip>
        </div>
      </div>
      <SectionCollapse collapsed={collapsed}>
        <div className="flex flex-col gap-0.5 pt-1 pr-0 pl-3">
          <SessionEntryList
            sessions={sortedSessions}
            activeSessionId={activeSessionId}
            runningSessionIds={runningSessionIds}
            attachedSessionIds={attachedSessionIds}
            notifications={notifications}
            scheduleSessionIndex={scheduleSessionIndex}
            selectedSessionIds={selectedSessionIds}
            onSessionClick={onSessionClick}
            onAction={onAction}
            onRename={onRename}
            onTogglePin={onTogglePin}
            onMoveSession={onMoveSession}
            projectOptions={projectOptions}
            onScheduleAction={onScheduleAction}
            collapsible
            collapseLimit={getDialogueCollapseLimit()}
            sectionCollapsed={collapsed}
            sessionVariant={mainViewMode === 'list' ? 'list' : 'text'}
          />
          {sortedSessions.length === 0 && (
            <div className="flex h-7 items-center rounded-full px-3 text-xs text-sidebar-muted">
              {t(isLoading ? 'ccAgent.sidebar.loadingDialogues' : 'ccAgent.sidebar.noDialogues')}
            </div>
          )}
        </div>
      </SectionCollapse>
    </div>
  );
}
