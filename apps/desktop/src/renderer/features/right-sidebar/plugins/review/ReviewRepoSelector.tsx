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
import type {
  ReviewActiveAutoRepo,
  ReviewRepoEntry,
  ReviewReposResult,
} from '@/lib/gitReview.types';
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

export interface PreviousEffectiveReviewRepo {
  repoPath: string | null;
  isAutoRepo: boolean;
}

export function resolveEffectiveReviewRepoPath(
  reposResult: ReviewReposResult | null,
  rememberedRepoPath: string | null,
  previousEffective: PreviousEffectiveReviewRepo | null = null,
): string | null {
  if (reposResult === null) {
    return rememberedRepoPath ?? previousEffective?.repoPath ?? null;
  }
  if (!reposResult.eligible) return null;
  if (rememberedRepoPath) {
    if (reposResult.repos.some((repo) => repo.relativePath === rememberedRepoPath)) {
      return rememberedRepoPath;
    }
    if (reposResult.truncated) {
      return rememberedRepoPath;
    }
  }
  if (previousEffective) {
    if (previousEffective.repoPath !== null) {
      if (
        reposResult.truncated ||
        reposResult.repos.some((repo) => repo.relativePath === previousEffective.repoPath)
      ) {
        return previousEffective.repoPath;
      }
    } else if (previousEffective.isAutoRepo) {
      if (reposResult.truncated || reposResult.activeAutoRepo !== null) {
        return null;
      }
    }
  }
  if (reposResult.activeAutoRepo) return null;
  if (
    reposResult.defaultRepoPath &&
    reposResult.repos.some((repo) => repo.relativePath === reposResult.defaultRepoPath)
  ) {
    return reposResult.defaultRepoPath;
  }
  return reposResult.repos[0]?.relativePath ?? null;
}

type SelectorOption =
  | {
      kind: 'auto';
      key: string;
      value: null;
      displayName: string;
      branch: string | null;
      isDetached: boolean;
      changedFiles: number | null;
    }
  | {
      kind: 'repo';
      key: string;
      value: string;
      displayName: string;
      branch: string | null;
      isDetached: boolean;
      changedFiles: number | null;
    };

export interface ReviewRepoSelectorProps {
  repos: readonly ReviewRepoEntry[];
  activeAutoRepo?: ReviewActiveAutoRepo | null;
  selectedRepoPath: string | null;
  truncated?: boolean;
  compact?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onSelectRepo: (repoPath: string | null) => void;
}

export function ReviewRepoSelector({
  repos,
  activeAutoRepo = null,
  selectedRepoPath,
  truncated = false,
  compact = false,
  disabled = false,
  disabledReason,
  onSelectRepo,
}: ReviewRepoSelectorProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [listboxEl, setListboxEl] = useState<HTMLDivElement | null>(null);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLDivElement | null)[]>([]);
  const pendingScrollRef = useRef<'none' | 'open' | 'navigate'>('none');

  const allOptions: SelectorOption[] = [
    ...(activeAutoRepo
      ? [
          {
            kind: 'auto' as const,
            key: '\0auto',
            value: null,
            displayName: activeAutoRepo.name,
            branch: activeAutoRepo.branch,
            isDetached: activeAutoRepo.isDetached,
            changedFiles: activeAutoRepo.changedFiles,
          },
        ]
      : []),
    ...repos.map((repo) => ({
      kind: 'repo' as const,
      key: repo.relativePath,
      value: repo.relativePath,
      displayName: repo.relativePath,
      branch: repo.branch,
      isDetached: repo.isDetached,
      changedFiles: repo.changedFiles,
    })),
  ];

  const showSearch = allOptions.length >= SEARCH_THRESHOLD;
  const panelRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: {
      current: (rows) => rows.find((row) => row.hasAttribute('data-menu-current')),
      currentAttributes: ['data-menu-current'],
      keyboardSource: () => (showSearch ? inputRef.current : listboxRef.current),
    },
  });

  const currentTaskRepoLabel = t('rightSidebar.review.repoSelector.currentTaskRepo');
  const normalizedQuery = query.trim().toLowerCase();
  const visibleOptions = normalizedQuery
    ? allOptions.filter(
        (option) =>
          option.displayName.toLowerCase().includes(normalizedQuery) ||
          (option.branch?.toLowerCase().includes(normalizedQuery) ?? false) ||
          (option.kind === 'auto' && currentTaskRepoLabel.toLowerCase().includes(normalizedQuery)),
      )
    : allOptions;
  const currentIndex =
    visibleOptions.length > 0 ? Math.max(0, Math.min(activeIndex, visibleOptions.length - 1)) : -1;

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useEffect(() => {
    if (!open || !listboxEl || currentIndex < 0) return;
    const mode = pendingScrollRef.current;
    if (mode === 'none') return;
    const scrollTarget = () => {
      optionRefs.current[currentIndex]?.scrollIntoView?.({ block: 'nearest' });
    };
    scrollTarget();
    if (mode === 'navigate') {
      pendingScrollRef.current = 'none';
      return;
    }
    const hasAvailableHeight = () =>
      typeof getComputedStyle === 'function' &&
      getComputedStyle(listboxEl)
        .getPropertyValue('--radix-popover-content-available-height')
        .trim().length > 0;
    if (hasAvailableHeight() || typeof ResizeObserver === 'undefined') {
      pendingScrollRef.current = 'none';
      return;
    }
    const observer = new ResizeObserver(() => {
      if (pendingScrollRef.current !== 'open') {
        observer.disconnect();
        return;
      }
      scrollTarget();
      if (hasAvailableHeight()) {
        pendingScrollRef.current = 'none';
        observer.disconnect();
      }
    });
    observer.observe(listboxEl);
    return () => observer.disconnect();
  }, [open, listboxEl, currentIndex, query]);

  if (allOptions.length === 0) return null;
  if (allOptions.length < 2 && !(truncated && selectedRepoPath !== null)) return null;

  const selected =
    selectedRepoPath === null
      ? (allOptions.find((option) => option.kind === 'auto') ?? allOptions[0])
      : (allOptions.find((option) => option.value === selectedRepoPath) ?? allOptions[0]);

  const branchDisplay = (option: SelectorOption) =>
    option.branch ?? (option.isDetached ? t('rightSidebar.review.repoSelector.detached') : null);

  const selectedBranch = branchDisplay(selected);
  const triggerAriaLabel =
    selected.kind === 'auto'
      ? t('rightSidebar.review.repoSelector.currentTaskAriaLabel', { name: selected.displayName })
      : t('rightSidebar.review.repoSelector.ariaLabel', { path: selected.displayName });
  const triggerTooltip =
    disabled && disabledReason
      ? disabledReason
      : selected.kind === 'auto'
        ? selectedBranch
          ? t('rightSidebar.review.repoSelector.currentTaskTooltipWithBranch', {
              name: selected.displayName,
              branch: selectedBranch,
            })
          : t('rightSidebar.review.repoSelector.currentTaskTooltip', {
              name: selected.displayName,
            })
        : selectedBranch
          ? t('rightSidebar.review.repoSelector.tooltipWithBranch', {
              path: selected.displayName,
              branch: selectedBranch,
            })
          : t('rightSidebar.review.repoSelector.tooltip', { path: selected.displayName });

  const pickOption = (option: SelectorOption) => {
    if (disabled) return;
    setOpen(false);
    if (option.value !== selected.value) {
      onSelectRepo(option.value);
    }
  };

  const handleNavigationKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleOptions.length > 0) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        pendingScrollRef.current = 'navigate';
        setActiveIndex((currentIndex + step + visibleOptions.length) % visibleOptions.length);
      }
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (visibleOptions.length > 0) {
        pendingScrollRef.current = 'navigate';
        setActiveIndex(0);
      }
    } else if (event.key === 'End') {
      event.preventDefault();
      if (visibleOptions.length > 0) {
        pendingScrollRef.current = 'navigate';
        setActiveIndex(visibleOptions.length - 1);
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = visibleOptions[currentIndex];
      if (chosen) pickOption(chosen);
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
            pendingScrollRef.current = 'open';
            setQuery('');
            setActiveIndex(
              Math.max(
                0,
                allOptions.findIndex((option) => option.key === selected.key),
              ),
            );
          } else {
            pendingScrollRef.current = 'none';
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
              aria-label={triggerAriaLabel}
              className="flex h-7 min-w-0 max-w-full flex-1 items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 text-left text-12 text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <FolderGit2 size={13} className="shrink-0 text-[var(--text-tertiary)]" />
              {selected.kind === 'auto' && (
                <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 leading-none text-[var(--text-secondary)]">
                  {t('rightSidebar.review.repoSelector.currentTaskBadge')}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate font-mono text-12">
                {selected.displayName}
              </span>
              {!compact && selectedBranch && (
                <span className="inline-flex max-w-[38%] shrink-0 items-center gap-1 text-11 text-[var(--text-secondary)]">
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
          className="flex max-h-[min(24rem,var(--radix-popover-content-available-height,24rem))] w-[22rem] max-w-[calc(100vw-1rem)] flex-col gap-1 p-1"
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
                pendingScrollRef.current = 'navigate';
                setQuery(value);
                setActiveIndex(0);
              }}
              onKeyDown={handleNavigationKeyDown}
            />
          )}
          <div
            ref={(node) => {
              listboxRef.current = node;
              setListboxEl(node);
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
            onWheel={() => {
              if (pendingScrollRef.current === 'open') pendingScrollRef.current = 'none';
            }}
            onPointerDown={() => {
              if (pendingScrollRef.current === 'open') pendingScrollRef.current = 'none';
            }}
            className="relative min-h-0 overflow-y-auto focus:outline-none"
          >
            <MenuHighlightLayer />
            {visibleOptions.map((option, index) => {
              const isSelected = option.key === selected.key;
              const optionBranch = branchDisplay(option);
              return (
                <div
                  key={option.key}
                  ref={(element) => {
                    optionRefs.current[index] = element;
                  }}
                  id={`${listboxId}-${index}`}
                  role="option"
                  aria-selected={isSelected}
                  title={option.displayName}
                  {...menuRowAttrs({
                    checked: isSelected,
                    current: index === currentIndex,
                  })}
                  onMouseMove={() => {
                    if (pendingScrollRef.current === 'open') pendingScrollRef.current = 'none';
                    setActiveIndex(index);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pickOption(option)}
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
                    {option.kind === 'auto' ? (
                      <>
                        <span className="truncate text-12 font-medium text-[var(--text-primary)]">
                          {currentTaskRepoLabel}
                        </span>
                        <span className="truncate font-mono text-11 text-[var(--text-secondary)]">
                          {option.displayName}
                        </span>
                      </>
                    ) : (
                      <span className="truncate font-mono text-12 text-[var(--text-primary)]">
                        {option.displayName}
                      </span>
                    )}
                    {optionBranch && (
                      <span className="flex min-w-0 items-center gap-1 text-11 text-[var(--text-secondary)]">
                        <GitBranch size={10} className="shrink-0 text-[var(--text-tertiary)]" />
                        <span className="truncate font-mono">{optionBranch}</span>
                      </span>
                    )}
                  </div>
                  {option.changedFiles !== null && option.changedFiles > 0 && (
                    <span
                      className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 leading-none tabular-nums text-[var(--text-secondary)]"
                      aria-label={t('rightSidebar.review.repoSelector.changedCount', {
                        count: option.changedFiles,
                      })}
                    >
                      {option.changedFiles}
                    </span>
                  )}
                </div>
              );
            })}
            {visibleOptions.length === 0 && (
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
