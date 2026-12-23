import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import type { MessageFocusPlacement } from '@/components/chat/MessageStream';
import { Button } from '@/components/ui/button';
import { scrollRangeIntoView } from '@/lib/scrollRangeIntoView';
import { SearchInput } from '@/components/ui/search-input';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import {
  isImplausibleHistoryDay,
  resolveSessionHistoryDateRange,
  type SessionHistoryDateFilter,
} from './lib/sessionHistoryDateRange';
import {
  clearSessionHistoryHighlights,
  collectSessionHistoryMatches,
  paintSessionHistoryHighlights,
} from './lib/sessionHistoryMatches';
import { createHistoryPreviewCache } from './lib/sessionHistoryPreview';
import { searchSessionHistory, type SessionHistoryHit } from './lib/sessionHistorySearch';

const DATE_TYPING_PAUSE_MS = 1000;
const VISIBLE_HIT_PAGE = 50;

type MatchDirection = 1 | -1;
type MatchPosition = { index: number; total: number };

interface HistorySelection {
  clientId: string;
  message?: HTMLElement;
  viewport?: HTMLElement;
  ranges: Range[];
  index: number;
  stopObserving?: () => void;
}

export function SessionHistorySearch({
  sessionId,
  historyRevision,
  fromMsInclusive,
  botConversation = false,
  navigateHistoryHit,
}: {
  sessionId: string;
  fromMsInclusive?: number;
  historyRevision?: readonly unknown[];
  botConversation?: boolean;
  navigateHistoryHit?: (clientId: string, placement: MessageFocusPlacement) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [queryDraft, setQueryDraft] = useState('');
  const composing = useRef(false);
  const selection = useRef<HistorySelection | null>(null);
  const waitingForPage = useRef<MatchDirection | null>(null);
  const [position, setPosition] = useState<MatchPosition | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const highlightId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const highlightNames = useMemo(() => [
    `cindy-session-history-match-${highlightId}`,
    `cindy-session-history-active-${highlightId}`,
  ] as const, [highlightId]);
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

  const clearSelection = useCallback(() => {
    selection.current?.stopObserving?.();
    selection.current = null;
    waitingForPage.current = null;
    clearSessionHistoryHighlights(highlightNames);
  }, [highlightNames]);

  useLayoutEffect(() => {
    clearSelection();
    setSelectedId(null);
    setPosition(null);
    setHits([]);
    return clearSelection;
  }, [sessionId, query, open, active, rangeFromMs, rangeToMs, botConversation, clearSelection]);

  useEffect(() => {
    const controller = new AbortController();
    setStatus(active && open ? 'searching' : 'done');
    if (!active || !open) return;
    const timer = setTimeout(async () => {
      let published = false;
      try {
        for await (const page of searchSessionHistory(sessionId, query.trim(), controller.signal, {
          botConversation,
          fromMsInclusive: rangeFromMs,
          toMsExclusive: rangeToMs,
          previewText,
        })) {
          if (controller.signal.aborted) return;
          if (published) setHits((previous) => previous.concat(page));
          else setHits(page);
          published = true;
        }
        if (!controller.signal.aborted) {
          if (!published) setHits([]);
          setStatus('done');
        }
      } catch {
        if (!controller.signal.aborted) {
          if (!published) setHits([]);
          setStatus('failed');
        }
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
    clearSelection();
    composing.current = false;
    setOpen(false);
    setQueryDraft('');
    setQuery('');
    resetDates();
    opener.current?.focus({ preventScroll: true });
  }

  const showMatch = useCallback((target: HistorySelection, scroll: boolean) => {
    const range = target.ranges[target.index];
    paintSessionHistoryHighlights(highlightNames, target.ranges, target.index);
    setPosition(range ? { index: target.index, total: target.ranges.length } : null);
    if (range && scroll && target.viewport) {
      const viewport = target.viewport;
      scrollRangeIntoView(range, viewport);
      const rect = range.getClientRects()[0];
      if (rect) {
        const bounds = viewport.getBoundingClientRect();
        const top = bounds.top + viewport.clientTop;
        const bottom = top + viewport.clientHeight;
        if (rect.top < top + 8 || rect.bottom > bottom - 8) {
          viewport.scrollTop += (rect.top + rect.bottom - top - bottom) / 2;
        }
      }
    }
  }, [highlightNames]);

  const selectHit = useCallback((hit: SessionHistoryHit, direction: MatchDirection = 1) => {
    clearSelection();
    const keyword = query.trim();
    const target: HistorySelection = { clientId: hit.messageClientId, ranges: [], index: 0 };
    selection.current = target;
    setSelectedId(target.clientId);
    setPosition(null);
    const isCurrent = () => selection.current === target;
    const place: MessageFocusPlacement['place'] = (message, viewport) => {
      if (!isCurrent()) return false;
      if (!keyword) return false;
      target.message = message;
      target.viewport = viewport;
      target.ranges = collectSessionHistoryMatches(message, keyword);
      target.index = direction === -1 ? Math.max(0, target.ranges.length - 1) : 0;
      showMatch(target, true);
      let frame: number | undefined;
      const observer = new MutationObserver(() => {
        if (frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          if (!isCurrent()) return;
          const mounted = viewport.isConnected && viewport.contains(message);
          if (!mounted) {
            observer.disconnect();
            target.message = undefined;
            target.viewport = undefined;
            target.stopObserving = undefined;
          }
          target.ranges = mounted ? collectSessionHistoryMatches(message, keyword) : [];
          target.index = Math.min(target.index, Math.max(0, target.ranges.length - 1));
          showMatch(target, false);
        });
      });
      observer.observe(message, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['open', 'hidden', 'class', 'aria-hidden', 'style'],
      });
      for (let parent = message.parentElement; parent && viewport.contains(parent); parent = parent.parentElement) {
        observer.observe(parent, {
          childList: true,
          attributes: true,
          attributeFilter: ['open', 'hidden', 'aria-hidden', 'inert'],
        });
      }
      target.stopObserving = () => {
        observer.disconnect();
        if (frame !== undefined) cancelAnimationFrame(frame);
      };
      return target.ranges.length > 0;
    };
    if (navigateHistoryHit) {
      void navigateHistoryHit(target.clientId, { isCurrent, place }).then((accepted) => {
        if (accepted || !isCurrent()) return;
        clearSelection();
        setSelectedId(null);
        setPosition(null);
      });
    } else {
      requestChatTaskFocus(sessionId, target.clientId, 'history-search');
      const candidates = host.current?.parentElement?.querySelectorAll<HTMLElement>(
        '[data-scroll-container] [data-message-client-id]',
      );
      const message = candidates && Array.from(candidates).find(
        (element) => element.dataset.messageClientId === target.clientId,
      );
      const viewport = message?.closest<HTMLElement>('[data-scroll-container]');
      if (message && viewport && !place(message, viewport)) message.scrollIntoView?.({ block: 'center' });
    }
    input.current?.focus({ preventScroll: true });
  }, [clearSelection, navigateHistoryHit, query, sessionId, showMatch]);

  const moveMatch = useCallback((direction: MatchDirection) => {
    if (!query.trim() || composing.current) return;
    waitingForPage.current = null;
    if (!hits.length) {
      if (status === 'searching') waitingForPage.current = direction;
      return;
    }
    const target = selection.current;
    const next = (target?.index ?? 0) + direction;
    if (target?.viewport?.contains(target.message ?? null) && target.viewport.isConnected && target.ranges[next]) {
      target.index = next;
      showMatch(target, true);
      return;
    }
    const index = target ? hits.findIndex((hit) => hit.messageClientId === target.clientId) : -1;
    const nextIndex = index === -1 ? (direction === 1 ? 0 : hits.length - 1) : index + direction;
    if (hits[nextIndex]) selectHit(hits[nextIndex], direction);
    else if (nextIndex === hits.length && status === 'searching') waitingForPage.current = direction;
  }, [query, hits, selectHit, showMatch, status]);

  useEffect(() => {
    const direction = waitingForPage.current;
    if (!direction) return;
    waitingForPage.current = null;
    moveMatch(direction);
  }, [moveMatch]);

  return (
    <div ref={host} data-session-history-search="">
      {open && (
        <section
          aria-label={t('findInPage.dialogAriaLabel')}
          role="search"
          onKeyDown={(event) => {
            if (
              event.key === 'Escape' &&
              !composing.current &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.stopPropagation();
              close();
            }
          }}
          className="absolute right-3 top-12 z-float w-80 max-w-full rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-[shadow:var(--shadow-menu)]"
        >
          <style>{`
            ::highlight(${highlightNames[0]}) {
              background-color: hsl(var(--search-match-bg));
              color: hsl(var(--search-match-fg));
            }
            ::highlight(${highlightNames[1]}) {
              background-color: hsl(var(--search-match-active-bg));
              color: hsl(var(--search-match-active-fg));
              text-decoration: underline;
            }
          `}</style>
          <div className="flex items-center gap-2">
            <SearchInput
              surface="panel"
              inputRef={input}
              autoFocus
              value={queryDraft}
              onChange={(value) => {
                setQueryDraft(value);
                if (!composing.current) setQuery(value);
              }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={(event) => {
                composing.current = false;
                setQueryDraft(event.currentTarget.value);
                setQuery(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== 'Enter' || composing.current ||
                  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
                ) return;
                if (event.altKey || event.ctrlKey || event.metaKey || !query.trim()) return;
                event.preventDefault();
                event.stopPropagation();
                moveMatch(event.shiftKey ? -1 : 1);
              }}
              trailing={position && (
                <span role="status" className="shrink-0 px-1 text-xs tabular-nums text-muted-foreground">
                  {position.index + 1} / {position.total}
                </span>
              )}
              placeholder={t('findInPage.placeholder')}
              aria-label={t('findInPage.placeholder')}
              className="min-w-0 flex-1"
            />
            {active && query.trim() && (
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  className="w-7 px-0"
                  aria-label={t('findInPage.previous')}
                  title={t('findInPage.previous')}
                  disabled={!hits.length}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => moveMatch(-1)}
                >
                  <ChevronUp size={14} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  className="w-7 px-0"
                  aria-label={t('findInPage.next')}
                  title={t('findInPage.next')}
                  disabled={!hits.length}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => moveMatch(1)}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                </Button>
              </div>
            )}
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 px-0"
              onClick={close}
              aria-label={t('findInPage.close')}
            >
              <X size={16} aria-hidden="true" />
            </Button>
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
              <SessionHistoryResults
                key={`${query}\n${rangeFromMs}\n${rangeToMs}`}
                sessionId={sessionId}
                hits={hits}
                selectedId={selectedId}
                onSelect={selectHit}
              />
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
  selectedId,
  onSelect,
}: {
  sessionId: string;
  hits: readonly SessionHistoryHit[];
  selectedId?: string | null;
  onSelect?: (hit: SessionHistoryHit) => void;
}) {
  const { t, i18n } = useTranslation();
  const [visible, setVisible] = useState(VISIBLE_HIT_PAGE);
  const selectedIndex = selectedId ? hits.findIndex((hit) => hit.messageClientId === selectedId) : -1;
  if (selectedIndex >= visible) {
    setVisible((Math.floor(selectedIndex / VISIBLE_HIT_PAGE) + 1) * VISIBLE_HIT_PAGE);
  }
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
          aria-current={selectedId === hit.messageClientId || undefined}
          onClick={() => {
            if (onSelect) onSelect(hit);
            else requestChatTaskFocus(sessionId, hit.messageClientId, 'history-search');
          }}
          className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent aria-[current=true]:bg-accent"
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
        <button type="button" onClick={() => setVisible((count) => count + VISIBLE_HIT_PAGE)}>
          {t('ccAgent.search.moreHits', { count: hits.length - visible })}
        </button>
      )}
    </>
  );
}
