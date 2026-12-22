import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { SearchInput } from '@/components/ui/search-input';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { createHistoryPreviewCache } from './lib/sessionHistoryPreview';
import { searchSessionHistory, type SessionHistoryHit } from './lib/sessionHistorySearch';

export function SessionHistorySearch({
  sessionId,
  historyRevision,
  fromMsInclusive,
  botConversation = false,
}: {
  sessionId: string;
  fromMsInclusive?: number;
  historyRevision?: readonly unknown[];
  botConversation?: boolean;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SessionHistoryHit[]>([]);
  const [status, setStatus] = useState<'searching' | 'done' | 'failed'>('done');
  const opener = useRef<HTMLElement | null>(null);
  const previewText = useMemo(() => (open ? createHistoryPreviewCache() : undefined), [open, sessionId]);

  useEffect(() => {
    const element = host.current;
    function show() {
      if (!input.current)
        opener.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setOpen(true);
      input.current?.focus();
      input.current?.select();
    }
    element?.addEventListener('open-session-history-search', show);
    return () => element?.removeEventListener('open-session-history-search', show);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setHits([]);
    setStatus(query.trim() && open ? 'searching' : 'done');
    if (!query.trim() || !open) return;
    const timer = setTimeout(async () => {
      try {
        for await (const page of searchSessionHistory(sessionId, query.trim(), controller.signal, {
          botConversation,
          fromMsInclusive,
          previewText,
        })) {
          if (!controller.signal.aborted) setHits((previous) => previous.concat(page));
        }
        if (!controller.signal.aborted) setStatus('done');
      } catch {
        if (!controller.signal.aborted) setStatus('failed');
      }
    }, 180);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, query, open, historyRevision, botConversation, fromMsInclusive, previewText]);

  function close() {
    setOpen(false);
    setQuery('');
    opener.current?.focus({ preventScroll: true });
  }

  return (
    <div ref={host} data-session-history-search="">
      {open && (
        <section
          aria-label={t('findInPage.dialogAriaLabel')}
          role="search"
          onKeyDown={(event) => {
            if (
              event.key === 'Escape' &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.stopPropagation();
              close();
            }
          }}
          className="absolute right-3 top-12 z-float w-80 max-w-full rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-[shadow:var(--shadow-menu)]"
        >
          <div className="flex items-center gap-2">
            <SearchInput
              surface="panel"
              inputRef={input}
              autoFocus
              value={query}
              onChange={setQuery}
              placeholder={t('findInPage.placeholder')}
              aria-label={t('findInPage.placeholder')}
              className="min-w-0 flex-1"
            />
            <button type="button" onClick={close} aria-label={t('findInPage.close')}>
              <X size={16} />
            </button>
          </div>
          {query.trim() && (
            <div className="max-h-[40vh] overflow-y-auto">
              <SessionHistoryResults key={query} sessionId={sessionId} hits={hits} />
              <div role="status" className="px-2 text-xs text-muted-foreground">
                {status === 'searching' && t('ccAgent.search.searching')}
                {status === 'failed' && t('ccAgent.search.failed')}
                {status === 'done' &&
                  !hits.length &&
                  t('ccAgent.workdirBrowse.searchPanel.noResults')}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

export function SessionHistoryResults({
  sessionId,
  hits,
}: {
  sessionId: string;
  hits: readonly SessionHistoryHit[];
}) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(50);
  return (
    <>
      {hits.slice(0, visible).map((hit) => (
        <button
          type="button"
          key={hit.messageClientId}
          onClick={() => requestChatTaskFocus(sessionId, hit.messageClientId, 'history-search')}
          className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent"
        >
          <span className="block text-xs text-muted-foreground">
            {t(
              hit.role === 'user'
                ? 'ccAgent.contextRingPanel.breakdownCategoryUser'
                : 'ccAgent.contextRingPanel.breakdownCategoryAssistant',
            )}
          </span>
          {hit.preview}
        </button>
      ))}
      {hits.length > visible && (
        <button type="button" onClick={() => setVisible((n) => n + 50)}>
          {t('ccAgent.search.moreHits', { count: hits.length - visible })}
        </button>
      )}
    </>
  );
}
