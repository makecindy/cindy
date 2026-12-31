import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, FolderGit2, GitBranch } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
} from '@/components/ui/menu-row';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { Tip } from '@/components/ui/tooltip';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ReviewRepoEntry, ReviewReposResult } from '@/lib/gitReview.types';
import { cn } from '@/lib/utils';

const MAX_RETAINED_REPO_SELECTIONS = 64;
const SEARCH_THRESHOLD = 6;
const selectedRepoByTask = new Map<string, string>();

subscribeDataOwnerGeneration(() => {
  selectedRepoByTask.clear();
});

function selectionKey(sessionId: string, workdir: string | null | undefined): string {
  return `${sessionId}\0${workdir ?? ''}`;
}

export function isValidReviewRepoRelativePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 1024 ||
    value.includes('\0') ||
    value.startsWith('/') ||
    value.includes('\\') ||
    /^[a-zA-Z]:/.test(value)
  ) {
    return false;
  }
  const segments = value.split('/');
  if (segments.length === 0 || segments.length > 2) return false;
  return segments.every((segment) => Boolean(segment) && segment !== '.' && segment !== '..' && !segment.startsWith('.'));
}

export function getSelectedReviewRepo(
  sessionId: string | null,
  workdir: string | null | undefined,
): string | null {
  if (!sessionId) return null;
  return selectedRepoByTask.get(selectionKey(sessionId, workdir)) ?? null;
}

export function setSelectedReviewRepo(
  sessionId: string | null,
  workdir: string | null | undefined,
  repoPath: string,
): void {
  if (!sessionId || !isValidReviewRepoRelativePath(repoPath)) return;
  const key = selectionKey(sessionId, workdir);
  selectedRepoByTask.delete(key);
  selectedRepoByTask.set(key, repoPath);
  while (selectedRepoByTask.size > MAX_RETAINED_REPO_SELECTIONS) {
    const oldest = selectedRepoByTask.keys().next().value;
    if (oldest === undefined) break;
    selectedRepoByTask.delete(oldest);
  }
}

export function clearSelectedReviewRepo(
  sessionId: string | null,
  workdir: string | null | undefined,
): void {
  if (!sessionId) return;
  selectedRepoByTask.delete(selectionKey(sessionId, workdir));
}

export function resetSelectedReviewReposForTests(): void {
  selectedRepoByTask.clear();
}

export function resolveEffectiveReviewRepoPath(
  reposResult: ReviewReposResult | null,
  rememberedRepoPath: string | null,
): string | null {
  if (!reposResult?.eligible || reposResult.repos.length === 0) return null;
  if (
    rememberedRepoPath &&
    reposResult.repos.some((repo) => repo.relativePath === rememberedRepoPath)
  ) {
    return rememberedRepoPath;
  }
  if (
    reposResult.defaultRepoPath &&
    reposResult.repos.some((repo) => repo.relativePath === reposResult.defaultRepoPath)
  ) {
    return reposResult.defaultRepoPath;
  }
  return reposResult.repos[0]?.relativePath ?? null;
}

export interface ReviewRepoSelectorProps {
  repos: readonly ReviewRepoEntry[];
  selectedRepoPath: string | null;
  truncated?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onSelectRepo: (repoPath: string) => void;
}

export function ReviewRepoSelector({
  repos,
  selectedRepoPath,
  truncated = false,
  disabled = false,
  disabledReason,
  onSelectRepo,
}: ReviewRepoSelectorProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLDivElement | null)[]>([]);
  const showSearch = repos.length >= SEARCH_THRESHOLD;
  const panelRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: {
      current: (rows) => rows.find((row) => row.hasAttribute('data-menu-current')),
      currentAttributes: ['data-menu-current'],
      keyboardSource: () => (showSearch ? inputRef.current : listboxRef.current),
    },
  });

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  if (repos.length < 2) return null;

  const selected =
    repos.find((repo) => repo.relativePath === selectedRepoPath) ?? repos[0];
  const normalizedQuery = query.trim().toLowerCase();
  const visibleRepos = normalizedQuery
    ? repos.filter(
        (repo) =>
          repo.relativePath.toLowerCase().includes(normalizedQuery) ||
          (repo.branch?.toLowerCase().includes(normalizedQuery) ?? false),
      )
    : repos;
  const currentIndex =
    visibleRepos.length > 0 ? Math.max(0, Math.min(activeIndex, visibleRepos.length - 1)) : -1;

  const branchDisplay = (repo: ReviewRepoEntry) =>
    repo.branch ?? (repo.isDetached ? t('rightSidebar.review.repoSelector.detached') : null);

  const selectedBranch = branchDisplay(selected);
  const triggerTooltip = disabled && disabledReason
    ? disabledReason
    : selectedBranch
      ? t('rightSidebar.review.repoSelector.tooltipWithBranch', {
          path: selected.relativePath,
          branch: selectedBranch,
        })
      : t('rightSidebar.review.repoSelector.tooltip', { path: selected.relativePath });

  const pickRepo = (repoPath: string) => {
    if (disabled) return;
    setOpen(false);
    if (repoPath !== selected.relativePath) {
      onSelectRepo(repoPath);
    }
  };

  const handleNavigationKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleRepos.length > 0) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((currentIndex + step + visibleRepos.length) % visibleRepos.length);
      }
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (visibleRepos.length > 0) setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      if (visibleRepos.length > 0) setActiveIndex(visibleRepos.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = visibleRepos[currentIndex];
      if (chosen) pickRepo(chosen.relativePath);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className="mb-1.5 flex min-w-0 items-center gap-1.5">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          if (disabled && nextOpen) return;
          setOpen(nextOpen);
          if (nextOpen) {
            setQuery('');
            setActiveIndex(
              Math.max(
                0,
                repos.findIndex((repo) => repo.relativePath === selected.relativePath),
              ),
            );
          }
        }}
      >
        <PopoverTrigger asChild>
          <Tip text={triggerTooltip}>
            <button
              type="button"
              disabled={disabled}
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-label={t('rightSidebar.review.repoSelector.ariaLabel', {
                path: selected.relativePath,
              })}
              title={selected.relativePath}
              className="flex h-7 min-w-0 max-w-full flex-1 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-left text-12 text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <FolderGit2 size={13} className="shrink-0 text-[var(--text-tertiary)]" />
              <span className="min-w-0 flex-1 truncate font-mono text-12">
                {selected.relativePath}
              </span>
              {selectedBranch && (
                <span className="hidden max-w-[38%] shrink-0 items-center gap-1 text-11 text-[var(--text-secondary)] @[260px]:inline-flex sm:inline-flex">
                  <GitBranch size={11} className="shrink-0 text-[var(--text-tertiary)]" />
                  <span className="truncate font-mono">{selectedBranch}</span>
                </span>
              )}
              {selected.changedFiles !== null && selected.changedFiles > 0 && (
                <span
                  className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 leading-none tabular-nums text-[var(--text-secondary)]"
                  aria-label={t('rightSidebar.review.repoSelector.changedCount', {
                    count: selected.changedFiles,
                  })}
                >
                  {selected.changedFiles}
                </span>
              )}
              <ChevronDown size={13} className="shrink-0 text-[var(--text-tertiary)]" />
            </button>
          </Tip>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={4}
          aria-label={t('rightSidebar.review.repoSelector.listAria')}
          className="flex max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[22rem] max-w-[calc(100vw-1rem)] flex-col gap-1 p-1"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (showSearch) inputRef.current?.focus();
            else listboxRef.current?.focus();
          }}
        >
          {showSearch && (
            <SearchInput
              surface="panel"
              inputRef={inputRef}
              className="m-1 shrink-0"
              role="combobox"
              aria-expanded={open}
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={
                currentIndex >= 0 ? `${listboxId}-${currentIndex}` : undefined
              }
              aria-label={t('rightSidebar.review.repoSelector.searchPlaceholder')}
              placeholder={t('rightSidebar.review.repoSelector.searchPlaceholder')}
              value={query}
              onChange={(value) => {
                setQuery(value);
                setActiveIndex(0);
              }}
              onKeyDown={handleNavigationKeyDown}
            />
          )}
          <div
            ref={(node) => {
              listboxRef.current = node;
              if (typeof panelRef === 'function') panelRef(node);
              else if (panelRef && 'current' in panelRef) {
                (panelRef as { current: HTMLDivElement | null }).current = node;
              }
            }}
            {...menuPanelAttrs}
            role="listbox"
            id={listboxId}
            tabIndex={showSearch ? -1 : 0}
            aria-label={t('rightSidebar.review.repoSelector.listAria')}
            aria-activedescendant={
              currentIndex >= 0 ? `${listboxId}-${currentIndex}` : undefined
            }
            onKeyDown={showSearch ? undefined : handleNavigationKeyDown}
            className="relative min-h-0 overflow-y-auto focus:outline-none"
          >
            <MenuHighlightLayer />
            {visibleRepos.map((repo, index) => {
              const isSelected = repo.relativePath === selected.relativePath;
              const repoBranch = branchDisplay(repo);
              return (
                <div
                  key={repo.relativePath}
                  ref={(element) => {
                    optionRefs.current[index] = element;
                  }}
                  id={`${listboxId}-${index}`}
                  role="option"
                  aria-selected={isSelected}
                  title={repo.relativePath}
                  {...menuRowAttrs({
                    checked: isSelected,
                    current: index === currentIndex,
                  })}
                  onMouseMove={() => setActiveIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pickRepo(repo.relativePath)}
                  className={cn(
                    COMPOSER_MENU_ROW,
                    'flex cursor-pointer items-center gap-2 px-2 py-1.5',
                  )}
                >
                  <Check
                    size={13}
                    className={cn(
                      'shrink-0 text-[var(--text-primary)]',
                      isSelected ? 'opacity-100' : 'opacity-0',
                    )}
                  />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-mono text-12 text-[var(--text-primary)]">
                      {repo.relativePath}
                    </span>
                    {repoBranch && (
                      <span className="flex min-w-0 items-center gap-1 text-11 text-[var(--text-secondary)]">
                        <GitBranch size={10} className="shrink-0 text-[var(--text-tertiary)]" />
                        <span className="truncate font-mono">{repoBranch}</span>
                      </span>
                    )}
                  </div>
                  {repo.changedFiles !== null && repo.changedFiles > 0 && (
                    <span
                      className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 leading-none tabular-nums text-[var(--text-secondary)]"
                      aria-label={t('rightSidebar.review.repoSelector.changedCount', {
                        count: repo.changedFiles,
                      })}
                    >
                      {repo.changedFiles}
                    </span>
                  )}
                </div>
              );
            })}
            {visibleRepos.length === 0 && (
              <div className="px-2 py-3 text-center text-12 text-[var(--text-secondary)]">
                {t('rightSidebar.review.repoSelector.emptySearch')}
              </div>
            )}
          </div>
          {truncated && (
            <div
              role="status"
              className="border-t border-[var(--border-default)] px-2 py-1.5 text-11 text-[var(--text-secondary)]"
            >
              {t('rightSidebar.review.repoSelector.truncatedNotice', { count: repos.length })}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
