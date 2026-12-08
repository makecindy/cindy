import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, Folder as FolderIcon, FolderPlus } from 'lucide-react';

import { cn } from '@/lib/utils';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SearchInput } from '@/components/ui/search-input';
import { MORPH_CONTENT_RESIZE_EVENT } from '@/components/ui/morph-popover';
import { Tip } from '@/components/ui/tooltip';
import { MENU_CURRENT_ROW_ATTR, currentMarkedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { filterFolderPickerOptions, type FolderPickerOption } from './FolderPickerPopover';
import { selectableRecentExtraDirs } from './extraDirsActions';

const ROW_ATTR = 'data-add-dir-row';

const SEARCH_MIN_COUNT = 5;

function parentHint(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const parent = parts.slice(0, -1);
  if (parent.length === 0) return '';
  return parent.length > 2 ? `…/${parent.slice(-2).join('/')}` : `/${parent.join('/')}`;
}

interface AddDirectoryPanelProps {
  addedDirs: readonly string[];
  workingDir?: string | null;
  onBack: () => void;
  onSelectRecent: (option: FolderPickerOption) => Promise<void>;
  onBrowse: () => Promise<void>;
}

export function AddDirectoryPanel({
  addedDirs,
  workingDir,
  onBack,
  onSelectRecent,
  onBrowse,
}: AddDirectoryPanelProps) {
  const { t } = useTranslation();
  const projectOptions = useProjectPickerOptions();
  const recentOptions = useMemo(
    () => selectableRecentExtraDirs(projectOptions, { addedDirs, workingDir }),
    [projectOptions, addedDirs, workingDir],
  );
  const [query, setQuery] = useState('');
  const showSearch = recentOptions.length >= SEARCH_MIN_COUNT;
  const visibleOptions = useMemo(
    () => filterFolderPickerOptions(recentOptions, showSearch ? query : ''),
    [recentOptions, showSearch, query],
  );
  const rowCount = visibleOptions.length + 1;
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const pendingRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const highlightPanelRef = useMenuPanel(panelRef, {
    lockWidth: false,
    options: {
      current: currentMarkedRow,
      currentAttributes: [MENU_CURRENT_ROW_ATTR],
      keyboardSource: document,
    },
  });
  const focusedRowRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    (searchRef.current ?? rootRef.current)?.focus();
  }, [showSearch]);

  useLayoutEffect(() => {
    rootRef.current?.dispatchEvent(new CustomEvent(MORPH_CONTENT_RESIZE_EVENT, { bubbles: true }));
  }, [visibleOptions.length, showSearch, failed]);

  useEffect(() => {
    if (focusedIndex >= rowCount) setFocusedIndex(Math.max(0, rowCount - 1));
  }, [focusedIndex, rowCount]);

  useEffect(() => {
    focusedRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focusedIndex]);

  const run = async (action: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  const activate = (index: number) => {
    const option = visibleOptions[index];
    void run(option ? () => onSelectRecent(option) : onBrowse);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const fromSearch = event.target === searchRef.current;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (focusedIndex + step + rowCount) % rowCount;
      setFocusedIndex(next);
      if (event.target instanceof HTMLElement && event.target.hasAttribute(ROW_ATTR)) {
        rootRef.current?.querySelectorAll<HTMLElement>(`[${ROW_ATTR}]`)[next]?.focus();
      }
      return;
    }
    if (event.key === 'Enter' && (fromSearch || event.target === rootRef.current)) {
      event.preventDefault();
      activate(focusedIndex);
      return;
    }
    if (event.key === 'Backspace' && (event.target === rootRef.current || (fromSearch && !query))) {
      event.preventDefault();
      onBack();
    }
  };

  const rowClass = (disabled?: boolean) =>
    cn(
      COMPOSER_MENU_ROW,
      'flex w-full items-center gap-2 px-2.5 text-left',
      disabled && 'cursor-not-allowed opacity-50',
    );

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-composer-suggestion-panel=""
      data-morph-scroll="inner"
      data-composer-suggestion-search=""
      onKeyDown={handleKeyDown}
      aria-busy={pending}
      className="pointer-events-auto relative flex min-h-0 max-h-full flex-1 flex-col outline-none"
    >
      <div
        ref={highlightPanelRef}
        {...menuPanelAttrs}
        className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden p-1.5"
      >
        <MenuHighlightLayer />
        <div className="flex h-[32px] items-center gap-1 pb-0.5">
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onBack}
            aria-label={t('extraDirs.back')}
            className={cn(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
              'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--cmd-palette-item-hover)]',
              'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <ChevronLeft size={16} />
          </button>
          <span className="min-w-0 truncate text-14 font-medium text-[var(--cmd-palette-item-text)]">
            {t('extraDirs.addTitle')}
          </span>
          <Tip text={t('extraDirs.writableHintDetail')} side="top">
            <span className="ml-auto shrink-0 pr-1.5 text-12 text-[var(--cmd-palette-item-meta)]">
              {t('extraDirs.writableHint')}
            </span>
          </Tip>
        </div>
        {!showSearch && (
          <div className="flex h-[24px] items-center px-2.5 text-12 font-medium text-[var(--cmd-palette-item-meta)]">
            {t('newChat.folderPicker.recent')}
          </div>
        )}
        {showSearch && (
          <div className="px-1 pb-1.5">
            <SearchInput
              surface="panel"
              inputRef={searchRef}
              value={query}
              onChange={(value) => {
                setQuery(value);
                setFocusedIndex(0);
              }}
              placeholder={t('extraDirs.searchRecent')}
              aria-label={t('extraDirs.searchRecent')}
            />
          </div>
        )}
        <div
          role="list"
          aria-label={t('newChat.folderPicker.recent')}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
        >
          {visibleOptions.map((option, index) => (
            <button
              key={option.path}
              ref={index === focusedIndex ? focusedRowRef : undefined}
              type="button"
              disabled={pending}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setFocusedIndex(index)}
              onFocus={() => setFocusedIndex(index)}
              {...{ [ROW_ATTR]: '' }}
              onClick={() => activate(index)}
              {...menuRowAttrs({ current: index === focusedIndex, disabled: pending })}
              className={cn(rowClass(pending), 'shrink-0 py-2')}
            >
              <FolderIcon size={14} className="shrink-0 text-[var(--cmd-palette-item-icon)]" />
              {withMenuLabels(<span className="min-w-0 shrink truncate">{option.name}</span>)}
              <Tip text={option.description ?? option.path} mono>
                <span className="ml-auto min-w-0 shrink-[2] truncate pl-2 text-12 font-normal text-[var(--cmd-palette-item-meta)]">
                  {parentHint(option.path)}
                </span>
              </Tip>
            </button>
          ))}
          {visibleOptions.length === 0 && (
            <div
              role="status"
              className="flex h-[40px] select-none items-center px-2.5 text-13 text-[var(--cmd-palette-empty)]"
            >
              {query && showSearch ? t('extraDirs.noMatchingRecent') : t('extraDirs.noRecent')}
            </div>
          )}
        </div>
        {failed && (
          <ErrorNotice
            role="alert"
            className="mx-1 my-1"
            message={t('extraDirs.addFailed')}
          />
        )}
        <div role="separator" className="my-1.5 border-t border-[var(--cmd-palette-border)]" />
        <button
          ref={focusedIndex === rowCount - 1 ? focusedRowRef : undefined}
          type="button"
          disabled={pending}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => setFocusedIndex(rowCount - 1)}
          onFocus={() => setFocusedIndex(rowCount - 1)}
          {...{ [ROW_ATTR]: '' }}
          onClick={() => activate(rowCount - 1)}
          {...menuRowAttrs({ current: focusedIndex === rowCount - 1, disabled: pending })}
          className={cn(rowClass(pending), 'shrink-0 py-2')}
        >
          <FolderPlus size={14} className="shrink-0 text-[var(--cmd-palette-item-icon)]" />
          {withMenuLabels(
            <span className="min-w-0 flex-1 truncate">
              {t('newChat.folderPicker.browseFolder')}
            </span>,
          )}
        </button>
      </div>
    </div>
  );
}
