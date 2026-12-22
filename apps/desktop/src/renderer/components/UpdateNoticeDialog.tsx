import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { Flame, Zap, Wrench, Flower, ChevronDown } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import type {
  ReleaseNoteItem,
  ReleaseNoteSection,
  ReleaseNoteTopic,
  ReleaseNotes,
} from '@/release-notes';
import type { UpdateNoticeMode } from '@/hooks/useUpdateNotice';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

interface UpdateNoticeDialogProps {
  open: boolean;
  mode: UpdateNoticeMode | null;
  releaseNotes: ReleaseNotes[] | null;
  allVersions: string[] | null;
  loadVersion: (version: string) => Promise<ReleaseNotes | null>;
  onDismiss: () => void;
}

function formatDate(dateStr: string, locale: string): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.toLocaleDateString(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

const CONTENT_COLUMN = 'w-full max-w-[800px]';

interface VersionBadgeProps {
  label: string;
  clickable?: boolean;
  icon?: boolean;
}

function VersionBadge({ label, clickable = false, icon = true }: VersionBadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-3 py-1 whitespace-nowrap',
        'bg-[var(--chat-input-chip-bg)]',
        'text-xs font-medium text-[var(--chat-input-chip-text)]',
        clickable && 'cursor-pointer hover:bg-[var(--cmd-palette-item-hover)] transition-colors',
      )}
    >
      {icon && <Flame className="h-[13px] w-[13px] shrink-0" />}
      {label}
      {clickable && <ChevronDown className="h-[13px] w-[13px] shrink-0 opacity-70" />}
    </span>
  );
}

const SECTION_ICONS = { zap: Zap, wrench: Wrench } as const;

function groupItemsByAuthor(
  items: ReleaseNoteItem[],
): Array<{ author: string; items: ReleaseNoteItem[] }> {
  const order: string[] = [];
  const buckets = new Map<string, ReleaseNoteItem[]>();
  for (const item of items) {
    if (!buckets.has(item.by)) {
      buckets.set(item.by, []);
      order.push(item.by);
    }
    buckets.get(item.by)!.push(item);
  }
  return order.map((author) => ({ author, items: buckets.get(author)! }));
}

function SectionList({ sections }: { sections: ReleaseNoteSection[] }) {
  const { t } = useTranslation();
  const labelFor = (title: string) => {
    if (title === 'Bug Fixes') {
      return { text: t('update.notice.bugFixes'), Icon: SECTION_ICONS.wrench };
    }
    if (title === 'New Features') {
      return { text: t('update.notice.newFeatures'), Icon: SECTION_ICONS.zap };
    }
    return { text: title, Icon: SECTION_ICONS.zap };
  };
  const filled = sections.filter((s) => s.items.length > 0);
  return (
    <>
      {filled.map((section, i) => {
        const { text, Icon } = labelFor(section.title);
        const groups = groupItemsByAuthor(section.items);
        return (
          <div key={`${i}-${section.title}`} className={cn(CONTENT_COLUMN, 'pt-4 pb-1')}>
            <div className="mb-2.5 flex items-center gap-1.5">
              <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--cmd-palette-item-meta)]" />
              <span className="text-13 font-medium text-[var(--cmd-palette-item-meta)]">
                {text}
              </span>
            </div>
            <div className="flex flex-col gap-3.5">
              {groups.map((group) => (
                <AuthorGroup key={group.author} author={group.author} items={group.items} />
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}

function AuthorGroup({ author, items }: { author: string; items: ReleaseNoteItem[] }) {
  return (
    <div>
      <div
        className={cn(
          'mb-2 text-15 font-semibold leading-none tracking-tight',
          'text-[var(--msg-assistant-text)]',
        )}
      >
        {author}
      </div>
      <ul className="flex flex-col gap-1 list-none">
        {items.map((item) => (
          <li key={item.text} className="flex gap-2">
            <span className="shrink-0 text-sm leading-[1.5] text-[var(--settings-section-desc)]">
              &bull;
            </span>
            <span className="text-sm leading-[1.5] text-[var(--msg-assistant-text)]">
              {item.text}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ThanksLine({ contributors }: { contributors: string[] }) {
  const { t } = useTranslation();
  if (contributors.length === 0) return null;
  return (
    <div
      className={cn(
        CONTENT_COLUMN,
        'mt-3 flex items-start gap-1.5 border-t border-[var(--cmd-palette-border)] pt-4',
        'text-12 leading-[1.7] select-text',
      )}
    >
      <Flower
        className="mt-[3px] h-3.5 w-3.5 shrink-0 text-[var(--status-bar-accent)]"
        strokeWidth={2.25}
      />
      <span className="shrink-0 text-[var(--cmd-palette-item-meta)]">
        {t('update.notice.thanksTo')}
      </span>
      <span className="min-w-0 break-words text-[var(--cmd-palette-item-meta)]">
        {contributors.join(' · ')}
      </span>
    </div>
  );
}

function TopicList({ intro, topics }: { intro?: string; topics: ReleaseNoteTopic[] }) {
  return (
    <>
      {intro && (
        <div
          className={cn(
            CONTENT_COLUMN,
            'pt-3 pb-1 text-sm leading-[1.7] break-words text-[var(--cmd-palette-item-meta)]',
          )}
        >
          {intro}
        </div>
      )}
      {topics.map((topic, i) => (
        <div key={`${i}-${topic.title}`} className={cn(CONTENT_COLUMN, 'py-3')}>
          <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            {topic.emoji && <span className="text-15 leading-none">{topic.emoji}</span>}
            <span
              className={cn(
                'min-w-0 break-words text-15 font-medium leading-tight tracking-tight',
                'text-[var(--msg-assistant-text)]',
              )}
            >
              {topic.title}
            </span>
            {topic.contributors.length > 0 && (
              <span className="ml-auto max-w-full break-words text-right text-12 text-[var(--cmd-palette-item-meta)]">
                {topic.contributors.join(' · ')}
              </span>
            )}
          </div>
          <div className="text-sm leading-[1.7] break-words text-[var(--msg-assistant-text)]">
            {topic.text}
          </div>
        </div>
      ))}
    </>
  );
}

function VersionBlock({ notes, locale }: { notes: ReleaseNotes; locale: string }) {
  const isTopicFormat = notes.topics.length > 0;
  const formattedDate = formatDate(notes.date, locale);
  return (
    <div className="flex flex-col items-center px-7 pb-2">
      <div className={cn(CONTENT_COLUMN, 'flex items-center gap-2 pt-5')}>
        <VersionBadge label={`v${notes.version}`} />
        <span className="whitespace-nowrap text-13 text-[var(--cmd-palette-item-meta)]">
          {formattedDate}
        </span>
      </div>
      {isTopicFormat ? (
        <TopicList intro={notes.intro} topics={notes.topics} />
      ) : (
        <SectionList sections={notes.sections} />
      )}
      <ThanksLine contributors={notes.contributors} />
    </div>
  );
}

function PlaceholderBlock({
  version,
  isLoading,
  isError,
  onRetry,
}: {
  version: string;
  isLoading: boolean;
  isError: boolean;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-[180px] flex-col items-center px-7">
      <div className={cn(CONTENT_COLUMN, 'flex items-center gap-3 pt-5')}>
        <VersionBadge label={`v${version}`} />
        {isLoading && (
          <span className="inline-flex items-center gap-1.5 text-12 text-[var(--cmd-palette-item-meta)]">
            <Spinner size={14} />
            {t('update.notice.loading')}
          </span>
        )}
        {isError && (
          <span className="inline-flex items-center gap-2 text-12 text-[var(--cmd-palette-item-meta)]">
            {t('update.notice.loadFailed')}
            {onRetry && (
              <Button variant="secondary" size="xxs" compact type="button" onClick={onRetry}>
                {t('update.notice.retry')}
              </Button>
            )}
          </span>
        )}
      </div>
      <div className="flex min-h-[120px] flex-1 items-center justify-center" aria-hidden />
    </div>
  );
}

interface VersionDropdownProps {
  versions: string[];
  currentVersion: string;
  onSelect: (version: string) => void;
  triggerLabel: string;
  triggerAriaLabel: string;
  onOpenChange?: (open: boolean) => void;
}

export function VersionDropdown({
  versions,
  currentVersion,
  onSelect,
  triggerLabel,
  triggerAriaLabel,
  onOpenChange,
}: VersionDropdownProps) {
  return (
    <DropdownMenu onOpenChange={onOpenChange} modal>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex outline-none"
          style={WINDOW_NO_DRAG_STYLE}
          aria-label={triggerAriaLabel}
        >
          <VersionBadge label={triggerLabel} clickable icon={false} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="end"
        sideOffset={6}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[400px] overflow-y-auto"
      >
        <DropdownMenuRadioGroup value={currentVersion}>
          {versions.map((v) => (
            <DropdownMenuRadioItem key={v} value={v} onSelect={() => onSelect(v)}>
              <span className="tabular-nums">v{v}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AutoBody({
  releaseNotes,
  locale,
  onStickyChange,
}: {
  releaseNotes: ReleaseNotes[];
  locale: string;
  onStickyChange: (version: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || releaseNotes.length <= 1) return;
    const observer = new IntersectionObserver(
      (entries) => {
        let best: { v: string; top: number } | null = null;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const v = (entry.target as HTMLElement).dataset.version;
          if (!v) continue;
          const top = entry.boundingClientRect.top;
          if (best === null || top > best.top) best = { v, top };
        }
        if (best) onStickyChange(best.v);
      },
      { root, rootMargin: '0px 0px -99% 0px', threshold: 0 },
    );
    for (const el of blockRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [releaseNotes, onStickyChange]);

  const lastVersion = releaseNotes[releaseNotes.length - 1]?.version;
  const handleAutoScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !lastVersion) return;
    if (
      el.scrollHeight > el.clientHeight + 1 &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 1
    ) {
      onStickyChange(lastVersion);
      return;
    }
    const containerTop = el.getBoundingClientRect().top;
    let best: { v: string; top: number } | null = null;
    for (const [version, blockEl] of blockRefs.current.entries()) {
      const top = blockEl.getBoundingClientRect().top;
      if (top > containerTop + 9) continue;
      if (best === null || top > best.top) best = { v: version, top };
    }
    if (best) onStickyChange(best.v);
  }, [lastVersion, onStickyChange]);

  return (
    <div
      ref={scrollRef}
      onScroll={handleAutoScroll}
      className="flex flex-1 min-h-0 flex-col overflow-y-auto py-2 select-text"
    >
      {releaseNotes.map((notes, i) => (
        <div
          key={notes.version}
          ref={(el) => {
            if (el) blockRefs.current.set(notes.version, el);
            else blockRefs.current.delete(notes.version);
          }}
          data-version={notes.version}
          className="flex flex-col"
        >
          {i > 0 && <div className="mx-auto h-px w-full max-w-[800px] bg-[var(--cmd-palette-border)]" />}
          <VersionBlock notes={notes} locale={locale} />
        </div>
      ))}
    </div>
  );
}

type LoadState = 'idle' | 'loading' | 'loaded' | 'error';

interface ManualBodyProps {
  allVersions: string[];
  initialLoaded: Map<string, ReleaseNotes>;
  loadVersion: (v: string) => Promise<ReleaseNotes | null>;
  locale: string;
  onStickyChange: (version: string) => void;
  registerJump: (fn: (v: string) => void) => void;
}

function ManualBody({
  allVersions,
  initialLoaded,
  loadVersion,
  locale,
  onStickyChange,
  registerJump,
}: ManualBodyProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [notesMap, setNotesMap] = useState<Map<string, ReleaseNotes>>(initialLoaded);
  const [stateMap, setStateMap] = useState<Map<string, LoadState>>(() => {
    const m = new Map<string, LoadState>();
    for (const v of allVersions) {
      m.set(v, initialLoaded.has(v) ? 'loaded' : 'idle');
    }
    return m;
  });
  const inFlightRef = useRef<Map<string, number>>(new Map());
  const localeGenerationRef = useRef(0);
  const previousLocaleRef = useRef(locale);
  const notesMapRef = useRef(notesMap);
  const stateMapRef = useRef(stateMap);
  useEffect(() => { stateMapRef.current = stateMap; }, [stateMap]);
  useEffect(() => { notesMapRef.current = notesMap; }, [notesMap]);

  useEffect(() => {
    if (initialLoaded.size === 0) return;
    setNotesMap((prev) => {
      const next = new Map(prev);
      for (const [version, notes] of initialLoaded) next.set(version, notes);
      notesMapRef.current = next;
      return next;
    });
    setStateMap((prev) => {
      const next = new Map(prev);
      for (const version of initialLoaded.keys()) next.set(version, 'loaded');
      stateMapRef.current = next;
      return next;
    });
  }, [initialLoaded]);

  useEffect(() => {
    if (previousLocaleRef.current === locale) return;
    previousLocaleRef.current = locale;
    const generation = localeGenerationRef.current + 1;
    localeGenerationRef.current = generation;
    inFlightRef.current.clear();
    setStateMap((prev) => {
      const next = new Map(prev);
      for (const [version, state] of next) {
        if (state === 'loading') next.set(version, 'idle');
      }
      stateMapRef.current = next;
      return next;
    });

    const loadedVersions = [...notesMapRef.current.keys()];
    if (loadedVersions.length === 0) return;
    let cancelled = false;
    void Promise.all(loadedVersions.map((version) => loadVersion(version)))
      .then((results) => {
        if (cancelled || localeGenerationRef.current !== generation) return;
        setNotesMap((prev) => {
          const next = new Map(prev);
          results.forEach((notes, index) => {
            if (notes) next.set(loadedVersions[index], notes);
          });
          notesMapRef.current = next;
          return next;
        });
      })
      .catch(() => {
      });
    return () => { cancelled = true; };
  }, [locale, loadVersion]);

  const startLoad = useCallback(
    async (version: string) => {
      if (inFlightRef.current.has(version)) return;
      const current = stateMapRef.current.get(version);
      if (current === 'loaded' || current === 'loading' || current === 'error') return;
      const generation = localeGenerationRef.current;
      inFlightRef.current.set(version, generation);
      setStateMap((prev) => new Map(prev).set(version, 'loading'));
      try {
        const notes = await loadVersion(version);
        if (localeGenerationRef.current !== generation) return;
        if (notes) {
          setNotesMap((prev) => {
            const next = new Map(prev).set(version, notes);
            notesMapRef.current = next;
            return next;
          });
          setStateMap((prev) => new Map(prev).set(version, 'loaded'));
        } else {
          setStateMap((prev) => new Map(prev).set(version, 'error'));
        }
      } catch {
        if (localeGenerationRef.current !== generation) return;
        setStateMap((prev) => new Map(prev).set(version, 'error'));
      } finally {
        if (inFlightRef.current.get(version) === generation) {
          inFlightRef.current.delete(version);
        }
      }
    },
    [loadVersion],
  );

  const retryVersion = useCallback(
    (version: string) => {
      if (stateMapRef.current.get(version) !== 'error') return;
      const next = new Map(stateMapRef.current);
      next.set(version, 'idle');
      stateMapRef.current = next;
      setStateMap(next);
      void startLoad(version);
    },
    [startLoad],
  );

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const v = (entry.target as HTMLElement).dataset.version;
          if (v) void startLoad(v);
        }
      },
      { root, rootMargin: '400px 0px 400px 0px', threshold: 0 },
    );
    for (const el of blockRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [allVersions, startLoad]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        let best: { v: string; top: number } | null = null;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const v = (entry.target as HTMLElement).dataset.version;
          if (!v) continue;
          const top = entry.boundingClientRect.top;
          if (best === null || top > best.top) best = { v, top };
        }
        if (best) onStickyChange(best.v);
      },
      { root, rootMargin: '0px 0px -99% 0px', threshold: 0 },
    );
    for (const el of blockRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [allVersions, onStickyChange]);

  const lastVersion = allVersions[allVersions.length - 1];
  const handleManualScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !lastVersion) return;
    if (
      el.scrollHeight > el.clientHeight + 1 &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 1
    ) {
      onStickyChange(lastVersion);
      return;
    }
    const containerTop = el.getBoundingClientRect().top;
    let best: { v: string; top: number } | null = null;
    for (const [version, blockEl] of blockRefs.current.entries()) {
      const top = blockEl.getBoundingClientRect().top;
      if (top > containerTop + 9) continue;
      if (best === null || top > best.top) best = { v: version, top };
    }
    if (best) onStickyChange(best.v);
  }, [lastVersion, onStickyChange]);

  useEffect(() => {
    registerJump((v: string) => {
      const el = blockRefs.current.get(v);
      if (!el) return;
      el.scrollIntoView({ behavior: 'instant', block: 'start' });
      void startLoad(v);
    });
  }, [registerJump, startLoad]);

  return (
    <div
      ref={scrollRef}
      onScroll={handleManualScroll}
      className="flex flex-1 min-h-0 flex-col overflow-y-auto py-2 select-text"
    >
      {allVersions.map((v, i) => {
        const notes = notesMap.get(v);
        const state = stateMap.get(v) ?? 'idle';
        return (
          <div
            key={v}
            ref={(el) => {
              if (el) blockRefs.current.set(v, el);
              else blockRefs.current.delete(v);
            }}
            data-version={v}
            className="flex flex-col"
          >
            {i > 0 && <div className="mx-auto h-px w-full max-w-[800px] bg-[var(--cmd-palette-border)]" />}
            {notes ? (
              <VersionBlock notes={notes} locale={locale} />
            ) : (
              <PlaceholderBlock
                version={v}
                isLoading={state === 'loading'}
                isError={state === 'error'}
                onRetry={() => retryVersion(v)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function UpdateNoticeDialog({
  open,
  mode,
  releaseNotes,
  allVersions,
  loadVersion,
  onDismiss,
}: UpdateNoticeDialogProps) {
  const { t, i18n } = useTranslation();

  const initialLoaded = useMemo(
    () => new Map((releaseNotes ?? []).map((n) => [n.version, n])),
    [releaseNotes],
  );

  const initialSticky = releaseNotes?.[0]?.version ?? '';
  const [stickyVersion, setStickyVersion] = useState<string>(initialSticky);

  const jumpRef = useRef<((v: string) => void) | null>(null);
  const registerJump = useCallback((fn: (v: string) => void) => {
    jumpRef.current = fn;
  }, []);

  const DROPDOWN_CLOSE_GRACE_MS = 200;
  const dropdownOpenRef = useRef(false);
  const dropdownClosedAtRef = useRef(0);
  const dismissIfDialogOnly = useCallback(() => {
    if (dropdownOpenRef.current) return;
    if (Date.now() - dropdownClosedAtRef.current < DROPDOWN_CLOSE_GRACE_MS) return;
    onDismiss();
  }, [onDismiss]);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open) {
      if (!wasOpenRef.current) {
        setStickyVersion(releaseNotes?.[0]?.version ?? '');
      }
    }
    wasOpenRef.current = open;
  }, [open, releaseNotes]);

  if (!releaseNotes || !mode || releaseNotes.length === 0) {
    return null;
  }

  const isManual = mode === 'manual';
  const newest = releaseNotes[0];
  const oldestLoaded = releaseNotes[releaseNotes.length - 1];

  const isAutoMulti = mode === 'auto' && releaseNotes.length > 1;

  const ariaDescription = isManual
    ? t('update.notice.ariaDescriptionSpan', {
        from: (allVersions && allVersions.length > 0)
          ? allVersions[allVersions.length - 1]
          : newest.version,
        count: allVersions?.length ?? 1,
      })
    : isAutoMulti
      ? t('update.notice.ariaDescriptionSpan', {
          from: oldestLoaded.version,
          count: releaseNotes.length,
        })
      : t('update.notice.ariaDescription', { version: newest.version });

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(v) => { if (!v) dismissIfDialogOnly(); }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE}>
          <AlertDialog.Content
            className={cn(
              'modal-panel fixed inset-0 z-modal m-auto',
              'w-[920px] h-[838px] max-w-[95vw] max-h-[90vh] flex flex-col',
            )}
            style={WINDOW_NO_DRAG_STYLE}
          >
            <AlertDialog.Description className="sr-only">
              {ariaDescription}
            </AlertDialog.Description>

            <div
              className="mb-3.5 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 px-6 pt-4"
              style={WINDOW_DRAG_STYLE}
            >
              <span aria-hidden />
              <AlertDialog.Title className="text-20 leading-[1.4] font-medium text-[var(--msg-assistant-text)] justify-self-center whitespace-nowrap">
                {t('update.notice.title')}
              </AlertDialog.Title>
              <div className="min-w-0 justify-self-end">
                {isManual && allVersions && allVersions.length > 1 ? (
                  <VersionDropdown
                    versions={allVersions}
                    currentVersion={stickyVersion || newest.version}
                    triggerLabel={`v${stickyVersion || newest.version}`}
                    triggerAriaLabel={t('update.notice.versionJumpAria', {
                      count: allVersions.length,
                      version: stickyVersion || newest.version,
                    })}
                    onSelect={(v) => jumpRef.current?.(v)}
                    onOpenChange={(dropOpen) => {
                      dropdownOpenRef.current = dropOpen;
                      if (!dropOpen) dropdownClosedAtRef.current = Date.now();
                    }}
                  />
                ) : (
                  <VersionBadge label={`v${stickyVersion || newest.version}`} />
                )}
              </div>
            </div>

            <div className="h-px bg-[var(--cmd-palette-border)]" />

            {isManual && allVersions ? (
              <ManualBody
                allVersions={allVersions}
                initialLoaded={initialLoaded}
                loadVersion={loadVersion}
                locale={i18n.language}
                onStickyChange={setStickyVersion}
                registerJump={registerJump}
              />
            ) : (
              <AutoBody
                releaseNotes={releaseNotes}
                locale={i18n.language}
                onStickyChange={setStickyVersion}
              />
            )}

            <div className="h-px bg-[var(--cmd-palette-border)]" />

            <div className="flex justify-center px-7 pt-4 pb-5">
              <Button variant="primary" size="lg" type="button" onClick={onDismiss}>
                {t('update.notice.gotIt')}
              </Button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Overlay>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
