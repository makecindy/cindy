import { useState } from 'react';
import { ChevronDown, ChevronRight, EyeOff, Folder, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { SectionCollapse } from '../SectionCollapse';
import { projectDisplayLabelWithMachine } from '../../lib/remoteProjectIdentity';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';

export interface HiddenProjectsSectionProps {
  projects: readonly ProjectNodeData[];
  restoringProjectKey: string | null;
  onRestore: (project: ProjectNodeData) => void;
}

export function HiddenProjectsSection({
  projects,
  restoringProjectKey,
  onRestore,
}: HiddenProjectsSectionProps) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(true);
  if (projects.length === 0) return null;
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <div
      className="mt-1 flex w-full select-none flex-col gap-1 pl-3"
      data-no-drag
      data-hidden-projects-section="true"
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-label={t('ccAgent.sidebar.hiddenProjects.title')}
        onClick={() => setCollapsed((prev) => !prev)}
        className={cn(
          'group flex h-8 w-full items-center gap-2.5 rounded-full pl-3 pr-2',
          'text-sm font-normal text-[var(--sidebar-list-muted)]',
          'transition-colors hover:bg-sidebar-item-hover',
          'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
        )}
      >
        <span className="inline-flex shrink-0 text-[var(--sidebar-list-muted)]">
          <EyeOff size={15} strokeWidth={1.8} aria-hidden />
        </span>
        <span className="min-w-0 shrink truncate">
          {t('ccAgent.sidebar.hiddenProjects.title')}
        </span>
        <span className="shrink-0 text-11 tabular-nums text-[var(--cmd-palette-item-meta)]">
          {projects.length}
        </span>
        <Chevron
          size={13}
          strokeWidth={2}
          aria-hidden
          className="ml-auto shrink-0 text-[var(--cmd-palette-item-meta)]"
        />
      </button>
      <SectionCollapse collapsed={collapsed}>
        <ul className="flex flex-col gap-0.5 pt-0.5">
          {projects.map((project) => {
            const pending = restoringProjectKey === project.projectKey;
            return (
              <li
                key={project.projectKey}
                className={cn(
                  'group flex h-8 w-full items-center gap-2.5 rounded-full pl-3 pr-2',
                  'text-sm font-normal text-[var(--sidebar-list-muted)]',
                  'transition-colors hover:bg-sidebar-item-hover',
                )}
              >
                <span className="inline-flex shrink-0 text-[var(--sidebar-list-muted)]">
                  <Folder size={15} strokeWidth={1.8} aria-hidden />
                </span>
                <span
                  title={project.workingDir}
                  className="min-w-0 flex-1 truncate"
                >
                  {projectDisplayLabelWithMachine(project)}
                </span>
                <button
                  type="button"
                  disabled={pending}
                  aria-busy={pending || undefined}
                  aria-label={t('ccAgent.sidebar.hiddenProjects.restoreLabel', {
                    name: project.displayName,
                  })}
                  onClick={() => onRestore(project)}
                  className={cn(
                    'flex h-6 shrink-0 items-center gap-1 rounded-full px-2',
                    'text-xs font-normal text-[var(--cmd-palette-item-meta)]',
                    'transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
                    'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                  )}
                >
                  <RotateCcw size={12} strokeWidth={1.9} aria-hidden />
                  {t('ccAgent.sidebar.hiddenProjects.restore')}
                </button>
              </li>
            );
          })}
        </ul>
      </SectionCollapse>
    </div>
  );
}
