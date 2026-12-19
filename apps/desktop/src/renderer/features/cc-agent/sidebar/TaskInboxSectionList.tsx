import { Fragment, useCallback, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { INDEFINITE_SNOOZE_UNTIL, taskSnoozeUntil, type TaskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { useOfflineInboxIntent } from '@/features/device-link/offlineInboxIntentsStore';
import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import { SectionCollapse } from './SectionCollapse';

export const taskInboxSectionsClassName = 'flex flex-col gap-1.5';
export const TASK_INBOX_SECTIONS = ['inbox', 'working', 'snoozed', 'archived'] as const;

export function TaskInboxRowDetails({ session, section }: { session: Session; section: TaskInboxSection }) {
  const { t, i18n } = useTranslation();
  const intent = useOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
  if (section === 'snoozed') {
    return (
      <div className="px-3 pb-1 text-11 text-[var(--sidebar-list-muted)]">
        {session.snoozedUntil === INDEFINITE_SNOOZE_UNTIL
          ? t('ccAgent.sidebar.inbox.indefinite')
          : new Date(taskSnoozeUntil(session)).toLocaleString(i18n.language)}
        {intent?.kind === 'snooze' && <span>{` · ${t('ccAgent.sidebar.inbox.pendingSync')}`}</span>}
      </div>
    );
  }
  return section === 'archived' && intent?.kind === 'complete' ? (
    <div className="px-3 pb-1 text-11 text-[var(--sidebar-list-muted)]">
      {t('ccAgent.sidebar.inbox.pendingArchiveSync')}
    </div>
  ) : null;
}

export function useTaskInboxSectionExpansion() {
  const [expandedSections, setExpandedSections] = useState<ReadonlySet<string>>(() => new Set());
  const setExpanded = useCallback((id: string, expanded: boolean) => {
    setExpandedSections(previous => {
      const next = new Set(previous);
      if (expanded) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  return { expandedSections, setExpanded };
}

export interface TaskInboxSectionPreview {
  expansion: ReturnType<typeof useTaskInboxSectionExpansion>;
  previewLimit?: number;
  moreLabel?: (remaining: number) => string;
  lessLabel?: string;
}

export interface TaskInboxSectionListProps<T> extends TaskInboxSectionPreview {
  id: string;
  label: string;
  items: readonly T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  count?: number | null;
  testId?: string;
  headerAction?: ReactNode;
  collapsedByDefault?: boolean;
  collapse?: { collapsed: boolean; setCollapsed: (collapsed: boolean) => void };
  sessionVariant?: 'text' | 'list';
  strongerHierarchy?: boolean;
  empty?: ReactNode;
}

export function TaskInboxSectionList<T>({
  id, label, items, itemKey, renderItem, expansion, count = items.length, testId, headerAction,
  collapsedByDefault = false, collapse, sessionVariant, strongerHierarchy = false, previewLimit = 20, moreLabel, lessLabel, empty,
}: TaskInboxSectionListProps<T>) {
  const { t } = useTranslation();
  const [localCollapsed, setLocalCollapsed] = useState(collapsedByDefault);
  const collapsed = collapse?.collapsed ?? localCollapsed;
  const setCollapsed = collapse?.setCollapsed ?? setLocalCollapsed;
  const expanded = expansion.expandedSections.has(id);
  const visible = expanded ? items : items.slice(0, previewLimit);
  const hasOverflow = items.length > previewLimit;
  const header = (
    <button
      type="button"
      data-sidebar-group-header="true"
      aria-expanded={!collapsed}
      className={cn(
        'flex w-full min-w-0 items-center rounded-full text-11 font-medium tracking-[0.01em] text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
        strongerHierarchy ? 'h-8 gap-1.5 pl-2' : 'h-6 gap-1 pl-3',
        sessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
      )}
      onClick={() => setCollapsed(!collapsed)}
    >
      {strongerHierarchy && (
        collapsed ? (
          <ChevronRight
            size={12}
            strokeWidth={2}
            data-sidebar-tree-chevron="true"
            className="shrink-0 text-[var(--text-secondary-mid)]"
            aria-hidden
          />
        ) : (
          <ChevronDown
            size={12}
            strokeWidth={2}
            data-sidebar-tree-chevron="true"
            className="shrink-0 text-[var(--text-secondary-mid)]"
            aria-hidden
          />
        )
      )}
      <span data-sidebar-project-title className="truncate">{label}</span>
      {!strongerHierarchy && (
        collapsed ? (
          <ChevronRight size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
        ) : (
          <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
        )
      )}
      {count !== null && <span className="ml-auto font-medium tabular-nums">{count}</span>}
    </button>
  );
  return (
    <section data-task-inbox-section={id} data-testid={testId}>
      {headerAction ? <div className="flex items-center gap-1">{header}{headerAction}</div> : header}
      <SectionCollapse collapsed={collapsed}>
        {items.length === 0 ? empty : (
          <div data-sidebar-project-children className="flex flex-col gap-0.5 pt-0.5">
            {visible.map(item => <Fragment key={itemKey(item)}>{renderItem(item)}</Fragment>)}
            {hasOverflow && (!expanded || lessLabel) && (
              <button
                type="button"
                aria-expanded={expanded}
                className="h-7 w-full rounded-full text-xs text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover"
                onClick={() => expansion.setExpanded(id, !expanded)}
              >
                {expanded ? lessLabel : moreLabel?.(items.length - previewLimit)
                  ?? t('ccAgent.sidebar.showAllSessions', { count: items.length })}
              </button>
            )}
          </div>
        )}
      </SectionCollapse>
    </section>
  );
}
