import { useEffect, useId, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { SearchInput } from '@/components/ui/search-input';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import {
  isImplausibleHistoryDay,
  resolveSessionHistoryDateRange,
  type SessionHistoryDateFilter,
} from './lib/sessionHistoryDateRange';
import { createHistoryPreviewCache } from './lib/sessionHistoryPreview';
import { searchSessionHistory, type SessionHistoryHit } from './lib/sessionHistorySearch';

const DATE_TYPING_PAUSE_MS = 1000;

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
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [fromPartial, setFromPartial] = useState(false);
  const [toPartial, setToPartial] = useState(false);
  const [typingDate, setTypingDate] = useState(false);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fromInput = useRef<HTMLInputElement>(null);
  const toInput = useRef<HTMLInputElement>(null);
  const dateMessageId = useId();
  const [hits, setHits] = useState<SessionHistoryHit[]>([]);
  const [status, setStatus] = useState<'searching' | 'done' | 'failed'>('done');
  const opener = useRef<HTMLElement | null>(null);
  const previewText = useMemo(() => (open ? createHistoryPreviewCache() : undefined), [open, sessionId]);
  const entered = useMemo<SessionHistoryDateFilter>(
    () =>
      fromPartial || toPartial
        ? { kind: 'incomplete' }
        : resolveSessionHistoryDateRange({ from: dateFrom, to: dateTo, floorMs: fromMsInclusive }),
    [dateFrom, dateTo, fromPartial, toPartial, fromMsInclusive],
  );
  const [applied, setApplied] = useState({ sessionId, fromMsInclusive, filter: entered });
  const rejected = entered.kind === 'incomplete' || entered.kind === 'inverted';
  const holding = rejected && typingDate;
  const sameScope = applied.sessionId === sessionId && Object.is(applied.fromMsInclusive, fromMsInclusive);
  if (!sameScope || (!holding && applied.filter !== entered)) {
    setApplied({ sessionId, fromMsInclusive, filter: entered });
  }
  const filter = holding && sameScope ? applied.filter : entered;
  const problem = rejected && !holding ? entered.kind : null;
  const usable = filter.kind === 'none' || filter.kind === 'range';
  const rangeFromMs = usable ? filter.fromMsInclusive : undefined;
  const rangeToMs = filter.kind === 'range' ? filter.toMsExclusive : undefined;
  const active = usable && (Boolean(query.trim()) || filter.kind === 'range');
  const fromInvalid =
    problem === 'inverted' || (problem !== null && (fromPartial || isImplausibleHistoryDay(dateFrom)));
  const toInvalid =
    problem === 'inverted' || (problem !== null && (toPartial || isImplausibleHistoryDay(dateTo)));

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
    setStatus(active && open ? 'searching' : 'done');
    if (!active || !open) return;
    const timer = setTimeout(async () => {
      try {
        for await (const page of searchSessionHistory(sessionId, query.trim(), controller.signal, {
          botConversation,
          fromMsInclusive: rangeFromMs,
          toMsExclusive: rangeToMs,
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
  }, [sessionId, query, open, historyRevision, botConversation, active, rangeFromMs, rangeToMs, previewText]);

  useEffect(() => () => clearTimeout(typingTimer.current), []);

  function stopTypingDate() {
    clearTimeout(typingTimer.current);
    setTypingDate(false);
  }

  function noteDateTyping() {
    if (problem) return;
    clearTimeout(typingTimer.current);
    setTypingDate(true);
    typingTimer.current = setTimeout(() => setTypingDate(false), DATE_TYPING_PAUSE_MS);
  }

  function readFrom(event: SyntheticEvent<HTMLInputElement>) {
    setDateFrom(event.currentTarget.value);
    setFromPartial(event.currentTarget.validity.badInput);
  }

  function readTo(event: SyntheticEvent<HTMLInputElement>) {
    setDateTo(event.currentTarget.value);
    setToPartial(event.currentTarget.validity.badInput);
  }

  function resetDates() {
    for (const field of [fromInput.current, toInput.current]) if (field) field.value = '';
    setDateFrom('');
    setDateTo('');
    setFromPartial(false);
    setToPartial(false);
    stopTypingDate();
  }

  function close() {
    setOpen(false);
    setQuery('');
    resetDates();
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
          <div className="mt-2 flex items-center gap-1">
            <input
              type="date"
              value={dateFrom}
              max="9999-12-31"
              ref={fromInput}
              onKeyDown={noteDateTyping}
              onChange={readFrom}
              onKeyUp={readFrom}
              onBlur={(event) => {
                readFrom(event);
                stopTypingDate();
              }}
              aria-label={t('ccAgent.search.dateFrom')}
              title={t('ccAgent.search.dateFrom')}
              aria-invalid={fromInvalid || undefined}
              aria-describedby={fromInvalid ? dateMessageId : undefined}
              className={DATE_INPUT_CLASS}
            />
            <span aria-hidden="true" className="text-xs text-muted-foreground">–</span>
            <input
              type="date"
              value={dateTo}
              max="9999-12-31"
              ref={toInput}
              onKeyDown={noteDateTyping}
              onChange={readTo}
              onKeyUp={readTo}
              onBlur={(event) => {
                readTo(event);
                stopTypingDate();
              }}
              aria-label={t('ccAgent.search.dateTo')}
              title={t('ccAgent.search.dateTo')}
              aria-invalid={toInvalid || undefined}
              aria-describedby={toInvalid ? dateMessageId : undefined}
              className={DATE_INPUT_CLASS}
            />
            {(dateFrom || dateTo || fromPartial || toPartial) && (
              <button
                type="button"
                onClick={() => {
                  resetDates();
                  fromInput.current?.focus();
                }}
                aria-label={t('ccAgent.search.clearDates')}
                title={t('ccAgent.search.clearDates')}
                className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X size={12} />
              </button>
            )}
          </div>
          {problem && (
            <div id={dateMessageId} role="alert" className="px-2 pt-1.5 text-xs text-[var(--error-fg)]">
              {t(problem === 'inverted' ? 'ccAgent.search.dateRangeInvalid' : 'ccAgent.search.dateIncomplete')}
            </div>
          )}
          {active && (
            <div className="mt-1 max-h-[40vh] overflow-y-auto">
              <SessionHistoryResults key={`${query}\n${rangeFromMs}\n${rangeToMs}`} sessionId={sessionId} hits={hits} />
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

const DATE_INPUT_CLASS =
  'h-7 min-w-0 flex-1 rounded border border-border bg-transparent px-1.5 text-xs text-foreground [color-scheme:inherit] focus:border-[var(--text-tertiary-stone)] focus:ring-2 focus:ring-[var(--focus-ring-soft)] aria-[invalid=true]:border-[var(--error-fg)]';

function hitTimeFormatter(locale: string | undefined): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
}

export function SessionHistoryResults({
  sessionId,
  hits,
}: {
  sessionId: string;
  hits: readonly SessionHistoryHit[];
}) {
  const { t, i18n } = useTranslation();
  const [visible, setVisible] = useState(50);
  const locale = i18n?.language;
  const clock = useMemo(() => hitTimeFormatter(locale), [locale]);
  return (
    <>
      {hits.slice(0, visible).map((hit) => {
        const createdMs = Date.parse(hit.createdAt);
        return (
        <button
          type="button"
          key={hit.messageClientId}
          onClick={() => requestChatTaskFocus(sessionId, hit.messageClientId, 'history-search')}
          className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent"
        >
          <span className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
            <span className="shrink-0">
              {t(
                hit.role === 'user'
                  ? 'ccAgent.contextRingPanel.breakdownCategoryUser'
                  : 'ccAgent.contextRingPanel.breakdownCategoryAssistant',
              )}
            </span>
            {Number.isFinite(createdMs) && (
              <time dateTime={new Date(createdMs).toISOString()} className="min-w-0 truncate tabular-nums">
                {clock.format(createdMs)}
              </time>
            )}
          </span>
          <span className="block [overflow-wrap:anywhere]">{hit.preview}</span>
        </button>
        );
      })}
      {hits.length > visible && (
        <button type="button" onClick={() => setVisible((n) => n + 50)}>
          {t('ccAgent.search.moreHits', { count: hits.length - visible })}
        </button>
      )}
    </>
  );
}
