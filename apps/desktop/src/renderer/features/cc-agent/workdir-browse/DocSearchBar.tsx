import { forwardRef } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

export interface DocSearchBarProps {
  query: string;
  total: number;
  activeIndex: number;
  truncated?: boolean;
  onChange: (next: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

export const DocSearchBar = forwardRef<HTMLInputElement, DocSearchBarProps>(
  function DocSearchBar(
    { query, total, activeIndex, truncated = false, onChange, onNext, onPrev, onClose },
    ref,
  ) {
    const { t } = useTranslation();
    return (
      <div
        className={cn(
          'flex items-center gap-1',
          'rounded-lg border border-border',
          'bg-popover text-popover-foreground',
          'shadow-[shadow:var(--shadow-menu)]',
          'px-2 py-1',
          'w-[300px]',
        )}
        role="search"
        aria-label={t('ccAgent.workdirBrowse.docSearch.ariaLabel')}
        data-doc-search-bar=""
      >
        <input
          ref={ref}
          type="text"
          value={query}
          placeholder={t('ccAgent.workdirBrowse.docSearch.placeholder')}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              onClose();
            } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              if (e.shiftKey) onPrev();
              else onNext();
            }
          }}
          className={cn(
            'min-w-0 flex-1',
            'bg-transparent outline-none',
            'text-sm',
            'placeholder:text-[var(--text-placeholder)]',
          )}
        />
        <span
          className="select-none whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground"
          aria-live="polite"
          title={truncated ? t('ccAgent.workdirBrowse.docSearch.truncatedTitle') : undefined}
        >
          {query
            ? total > 0
              ? `${activeIndex + 1}/${total}${truncated ? '+' : ''}`
              : '0/0'
            : ''}
        </span>
        <button
          type="button"
          aria-label={t('ccAgent.workdirBrowse.docSearch.prev')}
          disabled={!query || total === 0}
          onClick={onPrev}
          className={cn(
            'flex h-6 w-6 items-center justify-center rounded-lg',
            'hover:bg-titlebar-button-hover',
            'disabled:opacity-40 disabled:hover:bg-transparent',
            'focus-visible:outline-none',
          )}
        >
          <ChevronUp size={14} />
        </button>
        <button
          type="button"
          aria-label={t('ccAgent.workdirBrowse.docSearch.next')}
          disabled={!query || total === 0}
          onClick={onNext}
          className={cn(
            'flex h-6 w-6 items-center justify-center rounded-lg',
            'hover:bg-titlebar-button-hover',
            'disabled:opacity-40 disabled:hover:bg-transparent',
            'focus-visible:outline-none',
          )}
        >
          <ChevronDown size={14} />
        </button>
        <button
          type="button"
          aria-label={t('ccAgent.workdirBrowse.docSearch.close')}
          onClick={onClose}
          className={cn(
            'flex h-6 w-6 items-center justify-center rounded-lg',
            'hover:bg-titlebar-button-hover',
            'focus-visible:outline-none',
          )}
        >
          <X size={14} />
        </button>
      </div>
    );
  },
);
