import { pickFileIcon } from '@/components/ui/file-type-icon';
import { SearchInput } from '@/components/ui/search-input';
import { Button } from '@/components/ui/button';
import { MENU_CURRENT_ROW_ATTR, MENU_ROW_ATTR, currentMarkedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bot,
  Check,
  ClipboardList,
  Folder as FolderIcon,
  FolderPlus,
  Globe2,
  History,
  Monitor,
  Paperclip,
  Plug,
  RotateCw,
  Sparkles,
  Scissors,
  Target,
  UsersRound,
  X,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { MORPH_CONTENT_RESIZE_EVENT } from '@/components/ui/morph-popover';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import type { AtResourceItem } from '@/lib/atResourceService';
import {
  composerSuggestionEntryKey,
  isComposerDirectoryAction,
  isComposerSuggestionEntryDisabled,
  nextEnabledSuggestionIndex,
  type ComposerSuggestionAction,
  type ComposerSuggestionEntry,
} from '@/lib/composerSuggestion';
import { extraDirBasename, extraDirDisplayLabel, isLibraryExtraDirSlot } from './extraDirsActions';

const TOOLTIP_FALLBACK_H = 120;
const VIEWPORT_PAD = 8;
const SUGGESTION_ROW_LAYOUT = 'flex h-[36px] w-full shrink-0 items-center gap-2 px-2.5 text-left';
const SUGGESTION_ICON_SLOT = 'flex size-5 shrink-0 items-center justify-center';

type TooltipMeasure = {
  key: string | null;
  height: number;
};

function isPluginItem(item: AtResourceItem): boolean {
  return item.type === 'plugin-command' || item.type === 'plugin-resource';
}

function isPluginEntry(entry: ComposerSuggestionEntry): boolean {
  return entry.kind === 'resource' && isPluginItem(entry.item);
}

function isDirectoryActionEntry(entry: ComposerSuggestionEntry): boolean {
  return entry.kind === 'action' && isComposerDirectoryAction(entry.action.id);
}

export type AtPanelState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; items: AtResourceItem[]; truncated: boolean; warning?: string; searching?: boolean };

interface ReferenceDirsSection {
  dirs: string[];
  onRemove: (path: string) => void;
}

interface AtMentionPanelProps {
  query: string;
  state: AtPanelState;
  entries: ComposerSuggestionEntry[];
  focusedIndex: number;
  onFocusedIndexChange: (i: number) => void;
  onSelect: (entry: ComposerSuggestionEntry) => void;
  onClose: () => void;
  onRetry: () => void;
  referenceDirs?: ReferenceDirsSection | null;
  writableDirs?: ReferenceDirsSection | null;
  embedded?: boolean;
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  maxHeight?: number;
}

const ACTION_ICONS: Partial<Record<ComposerSuggestionAction['id'], typeof Paperclip>> = {
  'retry-plugins': RotateCw,
  'attach-files': Paperclip,
  'capture-screenshot': Scissors,
  'new-goal': Target,
  'plan-mode': ClipboardList,
  collaboration: UsersRound,
  'add-extra-dir': FolderPlus,
  'project-settings': FolderPlus,
};

export function AtMentionPanel({
  query,
  state,
  entries,
  focusedIndex,
  onFocusedIndexChange,
  onSelect,
  onClose,
  onRetry,
  referenceDirs = null,
  writableDirs = null,
  embedded = false,
  searchValue = '',
  onSearchChange,
  maxHeight = 400,
}: AtMentionPanelProps) {
  const { t } = useTranslation();
  const libraryReadOnlyLabel = t('extraDirs.libraryReadOnlyLabel');
  const hint = t('newChat.atMention.typeToSearchFiles');
  const hasSearchBox = Boolean(onSearchChange);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const highlightPanelRef = useMenuPanel(panelRef, {
    lockWidth: false,
    options: {
      current: currentMarkedRow,
      currentAttributes: [MENU_CURRENT_ROW_ATTR],
      keyboardSource: document,
    },
  });
  const tooltipRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!onSearchChange) return;
    const morphPanel = rootRef.current?.closest('[data-morph-side]');
    if (morphPanel?.getAttribute('data-state') === 'closed') return;
    searchRef.current?.focus({ preventScroll: true });
  }, [onSearchChange]);
  const referencedDirCount = (referenceDirs?.dirs.length ?? 0) + (writableDirs?.dirs.length ?? 0);
  useLayoutEffect(() => {
    if (!embedded) return;
    rootRef.current?.dispatchEvent(new CustomEvent(MORPH_CONTENT_RESIZE_EVENT, { bubbles: true }));
  }, [embedded, searchValue, entries.length, referencedDirCount, state.kind]);
  const [panelScroll, setPanelScroll] = useState(0);
  const [tooltipMeasure, setTooltipMeasure] = useState<TooltipMeasure>({
    key: null,
    height: TOOLTIP_FALLBACK_H,
  });
  const [tooltipPos, setTooltipPos] = useState<{ top: number; maxHeight: number } | null>(null);

  const isEmptyRootQuery = !query.trim();
  const indexed = entries.map((entry, index) => ({ entry, index }));
  const addEntries = isEmptyRootQuery
    ? indexed.filter(({ entry }) => !isPluginEntry(entry) && !isDirectoryActionEntry(entry))
    : [];
  const pluginEntries = isEmptyRootQuery ? indexed.filter(({ entry }) => isPluginEntry(entry)) : [];
  const directoryActions = isEmptyRootQuery ? indexed.filter(({ entry }) => isDirectoryActionEntry(entry)) : [];
  const directoryRows = [referenceDirs, writableDirs].flatMap((section) =>
    section ? section.dirs.map((path) => ({ path, onRemove: section.onRemove })) : [],
  );
  const addSectionVisible = isEmptyRootQuery && addEntries.length > 0;
  const pluginSectionVisible = isEmptyRootQuery && pluginEntries.length > 0;
  const directoriesVisible = isEmptyRootQuery && (directoryRows.length > 0 || directoryActions.length > 0);

  useEffect(() => {
    if (entries.length === 0) return;
    if (focusedIndex < 0 || focusedIndex >= entries.length) {
      onFocusedIndexChange(0);
    }
  }, [entries.length, focusedIndex, onFocusedIndexChange]);

  useEffect(() => {
    focusedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focusedIndex]);

  useEffect(() => {
    if (embedded) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (!rootRef.current) return;
      const target = e.target as Node;
      if (rootRef.current.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[data-composer-suggestion-trigger]')
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [embedded, onClose]);

  const focusedEntry = entries[focusedIndex];
  const focusedItem = focusedEntry?.kind === 'resource' ? focusedEntry.item : undefined;
  const showTooltip = !embedded && !!focusedItem?.description;
  const tooltipKey = showTooltip && focusedItem
    ? `${focusedItem.type}:${focusedItem.relPath}:${focusedItem.name}:${focusedItem.description ?? ''}`
    : null;
  const tooltipHeight = tooltipMeasure.key === tooltipKey
    ? tooltipMeasure.height
    : TOOLTIP_FALLBACK_H;

  useLayoutEffect(() => {
    if (!showTooltip) {
      setTooltipPos(null);
      return;
    }
    const panel = panelRef.current;
    const root = rootRef.current;
    const focusedEl = focusedRef.current;
    if (!panel || !root || !focusedEl) return;
    const panelRect = panel.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    const bottomBoundary = Math.min(panelRect.bottom, window.innerHeight - VIEWPORT_PAD);
    const maxTooltipHeight = Math.max(1, Math.min(maxHeight, bottomBoundary - VIEWPORT_PAD));
    const measuredHeight = Math.min(tooltipHeight, maxTooltipHeight);
    const rawTop = focusedEl.getBoundingClientRect().top - rootRect.top;
    const minTop = VIEWPORT_PAD - rootRect.top;
    const bottomBoundaryInRoot = bottomBoundary - rootRect.top;
    const top = Math.max(minTop, Math.min(rawTop, bottomBoundaryInRoot - measuredHeight));
    setTooltipPos({
      top: Math.round(top),
      maxHeight: Math.round(maxTooltipHeight),
    });
  }, [showTooltip, focusedIndex, focusedItem, panelScroll, maxHeight, tooltipHeight]);

  const tooltipVisible = showTooltip && !!tooltipPos;
  useLayoutEffect(() => {
    if (!tooltipVisible || !tooltipKey) return;
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const update = () => {
      const next = Math.max(1, Math.round(tooltip.getBoundingClientRect().height));
      setTooltipMeasure((prev) => (
        prev.key === tooltipKey && prev.height === next
          ? prev
          : { key: tooltipKey, height: next }
      ));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [tooltipVisible, tooltipKey]);

  const renderSectionHeader = (label: string) => (
    <div
      className={cn(
        'flex h-[24px] shrink-0 items-center px-2.5',
        'text-12 font-medium text-[var(--cmd-palette-item-meta)]',
      )}
    >
      {label}
    </div>
  );

  const renderActionRow = (action: ComposerSuggestionAction, idx: number) => {
    const focused = idx === focusedIndex;
    const Icon = ACTION_ICONS[action.id] ?? Plug;
    const isCheckbox = action.checked !== undefined;
    const emphasized = action.id === 'collaboration' && action.checked === true;
    const row = (
      <button
        key={`action:${action.id}`}
        ref={focused ? focusedRef : undefined}
        type="button"
        role={isCheckbox ? 'menuitemcheckbox' : undefined}
        aria-checked={isCheckbox ? action.checked : undefined}
        aria-disabled={action.disabled ? true : undefined}
        disabled={action.disabled}
        aria-label={
          action.disabledReason ? `${action.label}: ${action.disabledReason}` : undefined
        }
        onMouseDown={(e) => {
          e.preventDefault();
        }}
        onClick={() => {
          if (action.disabled) return;
          onSelect({ kind: 'action', action });
        }}
        onMouseEnter={() => {
          if (!action.disabled) onFocusedIndexChange(idx);
        }}
        {...menuRowAttrs({ checked: action.checked === true, current: focused, disabled: action.disabled })}
        className={cn(
          COMPOSER_MENU_ROW,
          SUGGESTION_ROW_LAYOUT,
          emphasized && 'text-[var(--warning-accent)]',
          action.disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        <span className={SUGGESTION_ICON_SLOT}>
          <Icon size={16} />
        </span>
        {withMenuLabels(
          <>
            <span className="min-w-0 flex-1 truncate">{action.label}</span>
            {isCheckbox && action.checked && (
              <Check size={13} className="ml-auto shrink-0 text-[var(--model-item-check)]" />
            )}
          </>,
        )}
      </button>
    );
    if (action.disabled && action.disabledReason) {
      return (
        <Tip key={`action:${action.id}`} text={action.disabledReason} side="right">
          <span className="block">{row}</span>
        </Tip>
      );
    }
    return row;
  };

  const renderResourceRow = (
    entry: Extract<ComposerSuggestionEntry, { kind: 'resource' }>,
    idx: number,
  ) => {
    const item = entry.item;
    const focused = idx === focusedIndex;
    const disabled = entry.disabled === true;
    let meta: string;
    if (item.type === 'file-picker') {
      meta = '';
    } else if (item.type === 'agent') {
      meta = 'Agent';
    } else if (item.type === 'browser-tab') {
      meta = t('newChat.atMention.browserTab');
    } else if (item.type === 'desktop-window') {
      meta = item.description || t('newChat.atMention.desktopWindow');
    } else if (item.type === 'session') {
      meta = t('newChat.atMention.task');
    } else if (item.type === 'bot') {
      meta = t('newChat.atMention.bot');
    } else if (item.type === 'plugin-command') {
      meta = '';
    } else if (item.type === 'plugin-resource') {
      meta = item.sourceLabel || t('newChat.atMention.pluginResource');
    } else {
      const lastSlash = item.relPath.lastIndexOf('/');
      meta = lastSlash >= 0 ? item.relPath.slice(0, lastSlash) : '';
    }
    const displayName = item.type === 'file-picker'
      ? t('newChat.atMention.filesAndFolders')
      : item.type === 'dir'
        ? `${item.name}/`
        : item.name;
    const Icon = item.type === 'file-picker'
      ? Paperclip
      : item.type === 'agent'
      ? Sparkles
      : item.type === 'dir'
        ? FolderIcon
        : item.type === 'browser-tab'
          ? Globe2
          : item.type === 'desktop-window'
            ? Monitor
            : item.type === 'session'
              ? History
              : item.type === 'bot'
                ? Bot
              : item.type === 'plugin-command' || item.type === 'plugin-resource'
                ? Plug
              : pickFileIcon(item.name);

    return (
      <button
        key={composerSuggestionEntryKey(entry)}
        ref={focused ? focusedRef : undefined}
        type="button"
        disabled={disabled}
        aria-disabled={disabled ? true : undefined}
        onMouseDown={(e) => {
          e.preventDefault();
        }}
        onClick={() => {
          if (disabled) return;
          onSelect(entry);
        }}
        onMouseEnter={() => {
          if (!disabled) onFocusedIndexChange(idx);
        }}
        {...menuRowAttrs({ current: focused, disabled })}
        className={cn(
          COMPOSER_MENU_ROW,
          SUGGESTION_ROW_LAYOUT,
          disabled && 'cursor-not-allowed opacity-45',
        )}
      >
        {isPluginItem(item) ? (
          <GhostPluginIcon
            iconDataUrl={item.iconDataUrl}
            iconId={item.pluginId ?? item.relPath}
            iconName={item.type === 'plugin-resource' ? (item.sourceLabel ?? item.name) : item.name}
            size="menu"
          />
        ) : (
          <span className={SUGGESTION_ICON_SLOT}>
            <Icon size={16} className="text-[var(--cmd-palette-item-icon)]" />
          </span>
        )}
        {withMenuLabels(<span className="min-w-0 truncate">{displayName}</span>)}
        {disabled && entry.disabledReason ? (
          <span
            className={cn(
              'shrink-0 text-12 font-normal truncate max-w-[240px]',
              'text-[var(--cmd-palette-item-meta)]',
              'ml-auto',
            )}
          >
            {entry.disabledReason}
          </span>
        ) : meta ? (
          <Tip text={meta} mono>
            <span
              className={cn(
                'shrink-0 text-12 font-normal truncate max-w-[240px]',
                'text-[var(--cmd-palette-item-meta)]',
                'ml-auto',
              )}
            >
              {meta}
            </span>
          </Tip>
        ) : null}
      </button>
    );
  };

  const renderEntryRow = ({ entry, index }: { entry: ComposerSuggestionEntry; index: number }) =>
    entry.kind === 'action'
      ? renderActionRow(entry.action, index)
      : renderResourceRow(entry, index);

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      onFocusedIndexChange(
        nextEnabledSuggestionIndex(entries, focusedIndex, event.key === 'ArrowDown' ? 1 : -1),
      );
      return;
    }
    if (event.key === 'Enter') {
      const entry = entries[focusedIndex];
      if (!entry || isComposerSuggestionEntryDisabled(entry)) return;
      event.preventDefault();
      onSelect(entry);
      return;
    }
    if (event.key === 'Backspace' && !searchValue) {
      event.preventDefault();
      onClose();
    }
  };

  const hasDirectoryRows = isEmptyRootQuery && directoryRows.length > 0;
  const showLoadingSkeleton = state.kind === 'loading' && entries.length === 0 && !hasDirectoryRows;
  const showErrorState = state.kind === 'error' && entries.length === 0 && !hasDirectoryRows;
  const warning = state.kind === 'ready' ? state.warning : state.kind === 'error' && !showErrorState ? state.message : undefined;
  const showEmptyState = !showLoadingSkeleton && !showErrorState && entries.length === 0 && !hasDirectoryRows;

  return (
    <div
      ref={rootRef}
      data-composer-suggestion-panel=""
      onMouseDown={(event) => {
        const target = event.target as Element | null;
        if (target?.closest(`input, textarea, [${MENU_ROW_ATTR}]`)) return;
        event.preventDefault();
      }}
      {...(embedded ? { 'data-morph-scroll': 'inner' } : {})}
      className={cn(
        'pointer-events-auto',
        embedded ? 'relative flex min-h-0 max-h-full flex-1 flex-col' : 'absolute left-0 bottom-full mb-2 z-float',
      )}
    >
      <div
        ref={highlightPanelRef}
        onScroll={(e) => setPanelScroll(e.currentTarget.scrollTop)}
        {...menuPanelAttrs}
        className={cn(
          'relative',
          embedded ? 'flex min-h-0 w-full min-w-0 flex-1 flex-col' : 'w-[480px]',
          'overflow-x-hidden overflow-y-auto',
          'p-1.5',
          !embedded && [
            'rounded-xl border',
            'bg-[var(--cmd-palette-bg)]',
            'border-[var(--cmd-palette-border)]',
          ],
        )}
        style={{ boxShadow: embedded ? undefined : 'var(--shadow-menu)', maxHeight: embedded ? undefined : maxHeight }}
      >
        <MenuHighlightLayer />
        {hasSearchBox ? (
          <div className="px-1 pb-1.5">
            <SearchInput
              surface="panel"
              inputRef={searchRef}
              data-composer-suggestion-search=""
              value={searchValue}
              onChange={(value) => onSearchChange?.(value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={hint}
              aria-label={hint}
            />
          </div>
        ) : null}
        {warning && (
          <div role="status" className="px-2.5 py-2 text-12 text-[var(--cmd-palette-item-meta)]">{warning}</div>
        )}
        {showLoadingSkeleton && (
          <div className="space-y-1 p-1">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="h-[36px] rounded-lg bg-[var(--cmd-palette-item-hover)] opacity-40 animate-pulse"
              />
            ))}
          </div>
        )}
        {showErrorState && (
          <div className="flex flex-col items-center justify-center py-4 gap-2.5">
            <div className="text-13 text-[var(--error-fg)]">
              {t('newChat.atMention.scanFailed')}
            </div>
            <div className="text-12 text-[var(--cmd-palette-item-meta)] px-3 text-center">
              {state.kind === 'error' ? state.message : ''}
            </div>
            <Button
              variant="secondary"
              size="sm"
              compact
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={() => {
                onRetry();
              }}
            >
              {t('newChat.atMention.retry')}
            </Button>
          </div>
        )}
        {showEmptyState && (!hasSearchBox || !isEmptyRootQuery) && (
          <div
            className={cn(
              'flex items-center justify-center',
              'select-none h-[40px] text-13',
              'text-[var(--cmd-palette-empty)]',
            )}
          >
            {state.kind === 'ready' && state.searching
              ? t('newChat.atMention.searching')
              : isEmptyRootQuery
                ? t('newChat.atMention.typeToSearchFiles')
                : t('newChat.atMention.noMatch')}
          </div>
        )}
        {(entries.length > 0 || hasDirectoryRows) && (
          <>
            {isEmptyRootQuery ? (
              <>
                {addSectionVisible && renderSectionHeader(t('newChat.atMention.add'))}
                {addEntries.map(renderEntryRow)}
                {pluginSectionVisible && addSectionVisible && (
                  <div role="separator" className="my-1.5 shrink-0 border-t border-[var(--cmd-palette-border)]" />
                )}
                {pluginSectionVisible && renderSectionHeader(t('extraDirs.pluginsTitle'))}
                {pluginEntries.map(renderEntryRow)}
                {directoriesVisible && (addSectionVisible || pluginSectionVisible) && (
                  <div role="separator" className="my-1.5 shrink-0 border-t border-[var(--cmd-palette-border)]" />
                )}
                {directoriesVisible && (
                  <>
                    {directoryRows.length > 0 && renderSectionHeader(t('extraDirs.sectionTitle'))}
                    {directoryRows.length > 0 && (
                      <div role="list" aria-label={t('extraDirs.sectionTitle')}>
                        {directoryRows.map(({ path: p, onRemove }) => (
                          <div
                            key={p}
                            {...menuRowAttrs()}
                            className={cn(COMPOSER_MENU_ROW, 'group', SUGGESTION_ROW_LAYOUT)}
                          >
                            <span className={SUGGESTION_ICON_SLOT}>
                              <FolderPlus
                                size={16}
                                className="text-[var(--text-tertiary)]"
                              />
                            </span>
                            <Tip
                              text={isLibraryExtraDirSlot(p) ? extraDirDisplayLabel(p, libraryReadOnlyLabel) : p}
                              mono={!isLibraryExtraDirSlot(p)}
                              side="top"
                            >
                              <span className="min-w-0 flex-1 truncate text-left">
                                {extraDirDisplayLabel(p, libraryReadOnlyLabel)}
                              </span>
                            </Tip>
                            {isLibraryExtraDirSlot(p) ? null : (
                              <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => onRemove(p)}
                                className={cn(
                                  'rounded-full p-1 opacity-0 transition-opacity',
                                  'hover:bg-[var(--cmd-palette-item-hover)]',
                                  'group-hover:opacity-70 hover:!opacity-100',
                                  'focus-visible:opacity-100 focus-visible:outline-none',
                                  'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                                )}
                                aria-label={t('extraDirs.remove', { name: extraDirBasename(p) })}
                              >
                                <X size={12} className="text-[var(--cmd-palette-item-text)]" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    {directoryActions.map(renderEntryRow)}
                  </>
                )}
              </>
            ) : (
              indexed.map(renderEntryRow)
            )}
            {isEmptyRootQuery && !hasSearchBox && (
              <div
                className={cn(
                  'mt-2 border-t border-[var(--cmd-palette-border)] select-none px-2.5 py-2 text-12',
                  'text-[var(--cmd-palette-item-meta)]',
                )}
              >
                {t('newChat.atMention.typeToSearchFiles')}
              </div>
            )}
            {!isEmptyRootQuery && !hasSearchBox && state.kind === 'ready' && state.truncated && (
              <div
                className={cn(
                  'select-none px-2.5 py-2 text-12',
                  'text-[var(--cmd-palette-item-meta)]',
                )}
              >
                {t('newChat.atMention.keepTyping')}
              </div>
            )}
            {state.kind === 'error' && (
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                }}
                onClick={() => {
                  onRetry();
                }}
                {...menuRowAttrs()}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'flex w-full items-center gap-2 px-2.5 py-2 text-left',
                  'text-12 text-[var(--error-fg)]',
                )}
              >
                {t('newChat.atMention.scanFailed')} · {t('newChat.atMention.retry')}
              </button>
            )}
          </>
        )}
      </div>

      {showTooltip && tooltipPos && focusedItem && (
        <div
          ref={tooltipRef}
          className={cn(
            'w-[280px] overflow-y-auto rounded-xl border p-3.5',
            'bg-[var(--cmd-palette-bg)]',
            'border-[var(--cmd-palette-border)]',
            'absolute left-[488px]',
          )}
          style={{
            boxShadow: 'var(--cmd-palette-shadow)',
            top: tooltipPos.top,
            maxHeight: tooltipPos.maxHeight,
          }}
        >
          <div className="text-14 font-medium text-[var(--cmd-palette-item-text)]">
            {focusedItem.name}
          </div>
          <div className="mt-2 text-13 leading-[1.5] text-[var(--cmd-palette-tooltip-body)]">
            {focusedItem.description}
          </div>
        </div>
      )}
    </div>
  );
}
