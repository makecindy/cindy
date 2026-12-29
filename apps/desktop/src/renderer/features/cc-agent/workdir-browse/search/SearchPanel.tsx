import { useLayoutEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { ListTree } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SearchInput } from '@/components/ui/search-input';
import { Tip } from '@/components/ui/tooltip';
import { SearchResults } from './SearchResults';
import { isProjectSearchEscape } from './projectSearchEscape';
import type { FileResult, SearchStatus } from './hooks/useProjectSearch';

export interface SearchPanelProps {
  focusRequest?: number;
  query: string;
  onQueryChange: (next: string) => void;
  caseSensitive: boolean;
  onCaseSensitiveChange: (next: boolean) => void;

  results: FileResult[];
  totalMatches: number;
  totalFiles: number;
  status: SearchStatus;
  errorMessage: string | null;
  errorCode?: string | null;

  onOpenMatch: (relPath: string, lineNumber: number) => void;
}

export function SearchPanel({
  focusRequest,
  query,
  onQueryChange,
  caseSensitive,
  onCaseSensitiveChange,
  results,
  totalMatches,
  totalFiles,
  status,
  errorMessage,
  errorCode = null,
  onOpenMatch,
}: SearchPanelProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!focusRequest) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequest]);
  const hasQuery = query.trim().length > 0;
  const placeholder = t('ccAgent.workdirBrowse.searchPanel.placeholderSearch');
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="pt-1 pr-3 pb-2 pl-3">
        <SearchInput
          inputRef={inputRef}
          surface="panel"
          value={query}
          onChange={onQueryChange}
          onKeyDown={(event) => {
            if (query && isProjectSearchEscape(event.nativeEvent)) {
              event.preventDefault();
              event.stopPropagation();
              onQueryChange('');
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          data-workdir-search-input=""
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          trailing={
            <MatchCaseToggle value={caseSensitive} onChange={onCaseSensitiveChange} />
          }
        />
      </div>

      <div className="flex items-center justify-between pt-2 pr-3 pb-1 pl-6">
        <span className="min-w-0 truncate text-12 font-medium text-sidebar-muted">
          <StatusText
            hasQuery={hasQuery}
            status={status}
            totalMatches={totalMatches}
            totalFiles={totalFiles}
            errorMessage={errorMessage}
            errorCode={errorCode}
          />
        </span>
        {hasQuery && totalMatches > 0 && (
          <span className="shrink-0 text-sidebar-action-icon">
            <ListTree size={14} strokeWidth={2} />
          </span>
        )}
      </div>

      <div className={cn('min-h-0 flex-1 p-1')}>
        <SearchResults results={results} onOpenMatch={onOpenMatch} />
      </div>
    </div>
  );
}

interface StatusTextProps {
  hasQuery: boolean;
  status: SearchStatus;
  totalMatches: number;
  totalFiles: number;
  errorMessage: string | null;
  errorCode: string | null;
}

function StatusText({
  hasQuery,
  status,
  totalMatches,
  totalFiles,
  errorMessage,
  errorCode,
}: StatusTextProps) {
  const { t } = useTranslation();
  if (!hasQuery) return <>{t('ccAgent.workdirBrowse.searchPanel.empty')}</>;
  if (status === 'searching' && totalMatches === 0) return <>{t('ccAgent.workdirBrowse.searchPanel.searching')}</>;
  if (status === 'error') {
    const text =
      errorCode === 'RG_UNAVAILABLE'
        ? t('ccAgent.workdirBrowse.searchPanel.rgUnavailable')
        : (errorMessage ?? t('ccAgent.workdirBrowse.searchPanel.failed'));
    return <span className="text-[var(--error-fg)]">{text}</span>;
  }
  if (status === 'truncated') {
    return <>{t('ccAgent.workdirBrowse.searchPanel.truncated', { max: totalMatches, files: totalFiles })}</>;
  }
  if (status === 'done' && totalMatches === 0) return <>{t('ccAgent.workdirBrowse.searchPanel.noResults')}</>;
  return (
    <>
      {t('ccAgent.workdirBrowse.searchPanel.summary', { count: totalMatches })}
      {' '}
      {t('ccAgent.workdirBrowse.searchPanel.inFile', { count: totalFiles })}
    </>
  );
}

function MatchCaseToggle({ value, onChange }: { value: boolean; onChange: (next: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <Tip
      text={
        value
          ? t('ccAgent.workdirBrowse.searchPanel.matchCaseOn')
          : t('ccAgent.workdirBrowse.searchPanel.matchCaseOff')
      }
    >
      <button
        type="button"
        onClick={() => onChange(!value)}
        aria-label={t('ccAgent.workdirBrowse.searchPanel.matchCaseAria')}
        aria-pressed={value}
        className={cn(
          'flex h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-lg px-1',
          'text-11 font-semibold leading-none transition-colors',
          value
            ? 'bg-sidebar-item-active text-sidebar-item-active-foreground'
            : 'text-sidebar-muted hover:bg-sidebar-item-hover hover:text-foreground',
        )}
      >
        Aa
      </button>
    </Tip>
  );
}
