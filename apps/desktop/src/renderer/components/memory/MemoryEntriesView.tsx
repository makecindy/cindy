import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Check, PenLine, Search } from 'lucide-react';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import {
  BOT_MEMORY_BODY_MAX_BYTES,
  BOT_MEMORY_CHANGED,
  BOT_MEMORY_TITLE_MAX,
  BOT_MEMORY_TYPES,
  type BotMemoryDetail,
  type BotMemorySummary,
} from '../../../shared/botMemory';

const SEARCH_DEBOUNCE_MS = 200;
const SAVE_DEBOUNCE_MS = 800;

interface MemoryDraft {
  title: string;
  body: string;
  baseUpdatedAt: string;
}
const memoryDrafts = createOwnerScopedLruCache<string, MemoryDraft>(32);
const backgroundSaves = createOwnerScopedLruCache<string, Promise<void>>(32);
const draftKeyOf = (sourceKey: string, filename: string) => `${sourceKey}\0${filename}`;

type View =
  { kind: 'list' } | { kind: 'detail'; filename: string } | { kind: 'edit'; filename: string };
type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

export interface MemoryEntriesSource {
  key: string;
  list(query?: string): Promise<BotMemorySummary[]>;
  read(filename: string): Promise<BotMemoryDetail>;
  update(input: {
    filename: string;
    title: string;
    body: string;
    expectedUpdatedAt: string;
  }): Promise<BotMemoryDetail>;
  delete(input: { filename: string; expectedUpdatedAt: string }): Promise<void>;
  sharing?: {
    approved: ReadonlySet<string>;
    set(input: { filename: string; expectedUpdatedAt: string; shared: boolean }): Promise<void>;
    refresh(): Promise<void>;
  };
}

export interface MemoryEntriesTexts {
  deleteDescription(title: string): string;
  changed: string;
}

const isConflict = (error: unknown) => {
  const ipc = extractIpcError(error);
  return ipc?.code === 'PRECONDITION_FAILED' && ipc.message.includes(BOT_MEMORY_CHANGED);
};
const normalizeTitle = (title: string) => title.replace(/\s+/g, ' ').trim();
const bodyTooLong = (body: string) =>
  new TextEncoder().encode(body.trim()).length > BOT_MEMORY_BODY_MAX_BYTES;
const isDirtyFromSaved = (
  content: { title: string; body: string },
  saved: { title: string; body: string },
) =>
  normalizeTitle(content.title) !== saved.title ||
  content.body.trim() !== saved.body;
const isValidContent = (content: { title: string; body: string }) =>
  Boolean(content.title.trim() && content.body.trim()) && !bodyTooLong(content.body);

function useSourceRef(source: MemoryEntriesSource) {
  const ref = useRef(source);
  ref.current = source;
  return ref;
}

function useDateLabels() {
  const { t, i18n } = useTranslation();
  return useMemo(() => {
    const dayKey = (value: Date) => value.toDateString();
    const locale = i18n?.language;
    const dateFormat = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    const timeFormat = new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
    });
    const day = (iso: string) => {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      return dayKey(date) === dayKey(new Date()) ? t('bots.memory.today') : dateFormat.format(date);
    };
    const stamp = (iso: string) => {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      return `${day(iso)} ${timeFormat.format(date)}`;
    };
    return { day, stamp };
  }, [i18n?.language, t]);
}

export function MemoryEntryDetailPane({
  source,
  texts,
  filename,
  initialDetail = null,
  flushRef,
  onSaved,
  onDeleted,
  onMissing,
}: {
  source: MemoryEntriesSource;
  texts: MemoryEntriesTexts;
  filename: string;
  initialDetail?: BotMemoryDetail | null;
  flushRef: MutableRefObject<(() => Promise<boolean>) | null>;
  onSaved?: (detail: BotMemoryDetail) => void;
  onDeleted?: () => void;
  onMissing?: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [detail, setDetail] = useState<BotMemoryDetail | null>(initialDetail);
  const editorRef = useRef<{ flush: () => Promise<boolean> } | null>(null);
  const deletedRef = useRef(onDeleted);
  deletedRef.current = onDeleted;
  const missingRef = useRef(onMissing);
  missingRef.current = onMissing;
  const savedRef = useRef(onSaved);
  savedRef.current = onSaved;

  useEffect(() => {
    setEditing(false);
    setDetail(initialDetail);
  }, [source.key, filename, initialDetail]);

  useEffect(() => {
    flushRef.current = async () => (await editorRef.current?.flush()) ?? true;
    return () => {
      flushRef.current = null;
    };
  }, [flushRef]);

  const handleSaved = useCallback((next: BotMemoryDetail) => {
    setDetail(next);
    savedRef.current?.(next);
  }, []);

  const handleLoaded = useCallback((next: BotMemoryDetail) => {
    setDetail(next);
  }, []);

  const handleMissing = useCallback(() => {
    missingRef.current?.();
  }, []);

  if (editing && detail?.filename === filename) {
    return (
      <MemoryEditor
        source={source}
        texts={texts}
        initial={detail}
        editorRef={editorRef}
        onSaved={handleSaved}
        onDone={() => setEditing(false)}
      />
    );
  }
  return (
    <MemoryDetail
      source={source}
      texts={texts}
      filename={filename}
      initialDetail={detail?.filename === filename ? detail : null}
      onLoaded={handleLoaded}
      onEdit={() => setEditing(true)}
      onDeleted={() => {
        setDetail(null);
        toast.success(t('bots.memory.deleted'));
        deletedRef.current?.();
      }}
      onMissing={handleMissing}
    />
  );
}

export function MemoryEntriesView({
  source,
  texts,
  dimmed = false,
  initialFilename = null,
  listHeader,
  onDeleted,
  backRef,
  leaveRef,
}: {
  source: MemoryEntriesSource;
  texts: MemoryEntriesTexts;
  dimmed?: boolean;
  initialFilename?: string | null;
  listHeader?: ReactNode;
  onDeleted?: () => void;
  backRef: MutableRefObject<(() => Promise<boolean>) | null>;
  leaveRef: MutableRefObject<(() => Promise<boolean>) | null>;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>(() =>
    initialFilename ? { kind: 'detail', filename: initialFilename } : { kind: 'list' },
  );
  const [detail, setDetail] = useState<BotMemoryDetail | null>(null);
  const editorRef = useRef<{ flush: () => Promise<boolean> } | null>(null);
  const deletedRef = useRef(onDeleted);
  deletedRef.current = onDeleted;

  const openDetail = useCallback((filename: string) => setView({ kind: 'detail', filename }), []);
  const showList = useCallback(() => setView({ kind: 'list' }), []);

  useEffect(() => {
    backRef.current = async () => {
      if (view.kind === 'edit') {
        if (!(await (editorRef.current?.flush() ?? Promise.resolve(true)))) return true;
        setView({ kind: 'detail', filename: view.filename });
        return true;
      }
      if (view.kind === 'detail') {
        setView({ kind: 'list' });
        return true;
      }
      return false;
    };
    leaveRef.current = async () => (await editorRef.current?.flush()) ?? true;
    return () => {
      backRef.current = null;
      leaveRef.current = null;
    };
  }, [backRef, leaveRef, view]);

  if (view.kind === 'list') {
    return (
      <MemoryList
        source={source}
        dimmed={dimmed}
        header={listHeader}
        onOpen={openDetail}
      />
    );
  }
  if (view.kind === 'edit' && detail?.filename === view.filename) {
    return (
      <MemoryEditor
        source={source}
        texts={texts}
        initial={detail}
        editorRef={editorRef}
        onSaved={setDetail}
        onDone={() => setView({ kind: 'detail', filename: view.filename })}
      />
    );
  }
  return (
    <MemoryDetail
      source={source}
      texts={texts}
      filename={view.filename}
      onLoaded={setDetail}
      onEdit={() => setView({ kind: 'edit', filename: view.filename })}
      onDeleted={() => {
        setDetail(null);
        setView({ kind: 'list' });
        toast.success(t('bots.memory.deleted'));
        deletedRef.current?.();
      }}
      onMissing={showList}
    />
  );
}

function MemoryList({
  source,
  dimmed,
  header,
  onOpen,
}: {
  source: MemoryEntriesSource;
  dimmed: boolean;
  header: ReactNode;
  onOpen: (filename: string) => void;
}) {
  const { t } = useTranslation();
  const sourceRef = useSourceRef(source);
  const { day } = useDateLabels();
  const [query, setQuery] = useState('');
  const [loaded, setLoaded] = useState<{
    key: string;
    entries: BotMemorySummary[] | null;
    total: number | null;
    failed: boolean;
  }>({ key: source.key, entries: null, total: null, failed: false });
  const current = loaded.key === source.key ? loaded : { key: source.key, entries: null, total: null, failed: false };
  const { entries, total, failed } = current;
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const search = query.trim();
    const run = () => {
      sourceRef.current
        .list(search || undefined)
        .then((next) => {
          if (cancelled) return;
          setLoaded((prev) => ({
            key: source.key,
            entries: next,
            total: !search ? next.length : prev.key === source.key ? prev.total : null,
            failed: false,
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setLoaded((prev) => ({
            key: source.key,
            entries: prev.key === source.key ? prev.entries : null,
            total: prev.key === source.key ? prev.total : null,
            failed: true,
          }));
        });
    };
    const timer = search ? setTimeout(run, SEARCH_DEBOUNCE_MS) : null;
    if (!timer) run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [source.key, query, reload]);

  const groups = BOT_MEMORY_TYPES.map((type) => ({
    type,
    items: (entries ?? []).filter((entry) => entry.type === type),
  })).filter((group) => group.items.length);

  return (
    <div className="flex flex-col gap-4 pt-1">
      {header}
      {failed ? (
        <div
          className="flex flex-col items-center gap-3 py-10 text-13 text-[var(--text-secondary)]"
          role="alert"
        >
          {t('bots.memory.loadFailed')}
          <Button variant="secondary" size="md" onClick={() => setReload((value) => value + 1)}>
            {t('commonUi.retry')}
          </Button>
        </div>
      ) : entries === null ? (
        <div className="flex justify-center py-10">
          <Spinner size={16} />
        </div>
      ) : total === 0 && !query.trim() ? (
        <p className="py-12 text-center text-13 text-[var(--text-secondary)]">
          {t('bots.memory.empty')}
        </p>
      ) : (
        <div className={cn('flex flex-col gap-4', dimmed && 'opacity-60')}>
          <div className="relative">
            <Search
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 z-10 -translate-y-1/2 text-[var(--text-tertiary)]"
            />
            <Input
              size="md"
              value={query}
              onChange={setQuery}
              ariaLabel={t('bots.memory.search')}
              placeholder={t('bots.memory.search')}
              inputClassName="pl-8"
            />
          </div>
          {groups.length ? (
            groups.map((group) => (
              <section key={group.type} aria-label={t(`bots.memory.types.${group.type}`)}>
                <h3 className="flex items-baseline gap-1.5 px-1 pb-2 text-12 font-medium text-[var(--text-secondary)]">
                  {t(`bots.memory.types.${group.type}`)}
                  <span className="font-normal tabular-nums text-[var(--text-tertiary)]">
                    {group.items.length}
                  </span>
                </h3>
                <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
                  {group.items.map((entry) => (
                    <button
                      key={entry.filename}
                      type="button"
                      onClick={() => onOpen(entry.filename)}
                      className="block w-full border-b border-[var(--border-default)] px-4 py-3 text-left last:border-b-0 hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                    >
                      <span className="flex items-start gap-3">
                        <span className="min-w-0 flex-1 break-words text-14 font-medium leading-[1.45] text-[var(--text-primary)] [overflow-wrap:anywhere]">
                          {entry.title}
                        </span>
                        <span className="shrink-0 pt-0.5 text-11 tabular-nums text-[var(--text-tertiary)]">
                          {source.sharing?.approved.has(entry.filename)
                            ? `${t('settings.memory.entries.sharedTag')} · `
                            : null}
                          {day(entry.updatedAt)}
                        </span>
                      </span>
                      <span className="mt-1 line-clamp-2 break-words text-12 leading-[1.55] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                        {entry.preview}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ))
          ) : (
            <p className="py-12 text-center text-13 text-[var(--text-secondary)]">
              {t('bots.memory.noResults')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function MemoryDetail({
  source,
  texts,
  filename,
  initialDetail = null,
  onLoaded,
  onEdit,
  onDeleted,
  onMissing,
}: {
  source: MemoryEntriesSource;
  texts: MemoryEntriesTexts;
  filename: string;
  initialDetail?: BotMemoryDetail | null;
  onLoaded: (detail: BotMemoryDetail) => void;
  onEdit: () => void;
  onDeleted: () => void;
  onMissing: () => void;
}) {
  const { t } = useTranslation();
  const sourceRef = useSourceRef(source);
  const { stamp } = useDateLabels();
  const { confirm } = useConfirmDialog();
  const [detail, setDetail] = useState<BotMemoryDetail | null>(initialDetail);
  const [failed, setFailed] = useState(false);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sharingTo, setSharingTo] = useState<boolean | null>(null);
  const [reload, setReload] = useState(0);
  const preloadedRef = useRef<BotMemoryDetail | null>(initialDetail);
  preloadedRef.current = initialDetail;

  useEffect(() => {
    const saving = backgroundSaves.get(draftKeyOf(source.key, filename));
    if (!saving && reload === 0 && preloadedRef.current && preloadedRef.current.filename === filename) {
      setDetail(preloadedRef.current);
      setFailed(false);
      return;
    }
    let cancelled = false;
    const load = () => sourceRef.current.read(filename);
    if (saving) setDetail(null);
    (saving ? saving.then(load) : load())
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        onLoaded(next);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const code = extractIpcError(error)?.code;
        if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS') onMissing();
        else setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [source.key, filename, reload, onLoaded, onMissing]);

  const share = async (shared: boolean) => {
    if (!detail || !source.sharing || sharingTo !== null) return;
    setSharingTo(shared);
    try {
      await source.sharing.set({ filename, expectedUpdatedAt: detail.updatedAt, shared });
    } catch (error) {
      if (isConflict(error)) {
        setChanged(true);
        setReload((value) => value + 1);
        await source.sharing.refresh();
      } else {
        toast.error(t('bots.memory.saveFailed'));
      }
    } finally {
      setSharingTo(null);
    }
  };

  const remove = async () => {
    if (!detail || busy) return;
    const ok = await confirm({
      title: t('bots.memory.deleteTitle'),
      description: texts.deleteDescription(detail.title),
      confirmText: t('bots.memory.delete'),
      cancelText: t('bots.memory.cancel'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await sourceRef.current.delete({ filename, expectedUpdatedAt: detail.updatedAt });
      onDeleted();
    } catch (error) {
      if (isConflict(error)) {
        setChanged(true);
        setReload((value) => value + 1);
      } else if (extractIpcError(error)?.code === 'NOT_FOUND') {
        onDeleted();
      } else {
        toast.error(t('bots.memory.deleteFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  if (failed) {
    return (
      <div
        className="flex flex-col items-center gap-3 py-10 text-13 text-[var(--text-secondary)]"
        role="alert"
      >
        {t('bots.memory.loadFailed')}
        <Button variant="secondary" size="md" onClick={() => setReload((value) => value + 1)}>
          {t('commonUi.retry')}
        </Button>
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="flex justify-center py-10">
        <Spinner size={16} />
      </div>
    );
  }
  return (
    <article className="pt-2">
      {changed ? (
        <p
          className="mb-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-12 text-[var(--text-secondary)]"
          role="status"
        >
          {texts.changed}
        </p>
      ) : null}
      <h3 className="break-words text-16 font-medium leading-[1.45] text-[var(--text-primary)] [overflow-wrap:anywhere]">
        {detail.title}
      </h3>
      <p className="mt-1.5 text-12 text-[var(--text-secondary)]">
        {t(`bots.memory.types.${detail.type}`)} ·{' '}
        {t('bots.memory.updated', { time: stamp(detail.updatedAt) })}
      </p>
      <div className="mt-4 text-14 leading-[1.75] text-[var(--text-primary)]">
        <MarkdownRenderer workingDir="" content={detail.body} allowPrivilegedLinks={false} />
      </div>
      {source.sharing && detail.type === 'feedback' ? (
        <label className="mt-6 flex cursor-pointer items-start gap-4 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3">
          <span className="min-w-0 flex-1">
            <span className="block text-13 font-medium text-[var(--text-primary)]">
              {t('settings.memory.entries.shareLabel')}
            </span>
            <span className="mt-0.5 block text-12 leading-[1.5] text-[var(--text-secondary)]">
              {t('settings.memory.entries.shareHint')}
            </span>
          </span>
          <Switch
            data-settings-search-action="Let trusted shared providers use this memory"
            checked={sharingTo ?? source.sharing.approved.has(filename)}
            disabled={busy || sharingTo !== null}
            onCheckedChange={(next) => void share(next)}
            aria-label={t('settings.memory.entries.shareLabel')}
          />
        </label>
      ) : null}
      <div className="mt-6 flex items-center gap-2 border-t border-[var(--border-default)] pt-4">
        <Button variant="secondary" size="md" onClick={onEdit} disabled={busy}>
          <PenLine size={14} aria-hidden="true" />
          {t('bots.memory.edit')}
        </Button>
        <span className="flex-1" />
        <Button
          variant="secondary"
          tone="danger"
          size="md"
          onClick={() => void remove()}
          loading={busy}
        >
          {t('bots.memory.delete')}
        </Button>
      </div>
    </article>
  );
}

function MemoryEditor({
  source,
  texts,
  initial,
  editorRef,
  onSaved,
  onDone,
}: {
  source: MemoryEntriesSource;
  texts: MemoryEntriesTexts;
  initial: BotMemoryDetail;
  editorRef: MutableRefObject<{ flush: () => Promise<boolean> } | null>;
  onSaved: (detail: BotMemoryDetail) => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const sourceRef = useSourceRef(source);
  const { confirm } = useConfirmDialog();
  const owner = useRef(getDataOwnerGeneration()).current;
  const draftKey = draftKeyOf(source.key, initial.filename);
  const cachedDraft = useMemo(() => {
    const cached = memoryDrafts.get(draftKey, owner);
    return cached && isDirtyFromSaved(cached, initial) ? cached : undefined;
  }, [draftKey, owner]);
  const staleDraft = Boolean(cachedDraft && cachedDraft.baseUpdatedAt !== initial.updatedAt);
  const initialDraft = cachedDraft
    ? { title: cachedDraft.title, body: cachedDraft.body }
    : { title: initial.title, body: initial.body };
  const [title, setTitle] = useState(initialDraft.title);
  const [body, setBody] = useState(initialDraft.body);
  const [restored, setRestored] = useState(Boolean(cachedDraft));
  const [state, setState] = useState<SaveState>(staleDraft ? 'conflict' : 'idle');
  const [latest, setLatest] = useState<BotMemoryDetail | null>(staleDraft ? initial : null);
  const saved = useRef(initial);
  const draft = useRef(initialDraft);
  const shown = useRef(draft.current);
  const unmounted = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const blocked = useRef(staleDraft);
  const staleBase = useRef(staleDraft ? cachedDraft?.baseUpdatedAt : undefined);
  const composing = useRef(false);
  const fieldsRef = useRef<HTMLDivElement>(null);

  const titleMissing = !title.trim();
  const bodyMissing = !body.trim();
  const invalid = titleMissing || bodyMissing || bodyTooLong(body);
  const isDirty = () => isDirtyFromSaved(draft.current, saved.current);
  const isValid = () => isValidContent(draft.current);
  const write = (content: { title: string; body: string }) => {
    if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Data owner changed');
    return sourceRef.current.update({
      filename: saved.current.filename,
      title: content.title,
      body: content.body,
      expectedUpdatedAt: saved.current.updatedAt,
    });
  };

  const save = useCallback(async (): Promise<boolean> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (inFlight.current) return inFlight.current;
    if (blocked.current) return false;
    if (!isDirty()) {
      memoryDrafts.delete(draftKey, owner);
      return true;
    }
    if (!isValid()) return false;
    const run = (async () => {
      setState('saving');
      try {
        while (isDirty()) {
          if (!isValid()) {
            if (!unmounted.current) setState('idle');
            return false;
          }
          const result = await write(draft.current);
          saved.current = result;
          if (unmounted.current) return true;
          onSaved(result);
        }
        if (unmounted.current) return true;
        setState('saved');
        setRestored(false);
        memoryDrafts.delete(draftKey, owner);
        return true;
      } catch (error) {
        if (unmounted.current) return false;
        if (isConflict(error)) {
          blocked.current = true;
          setState('conflict');
          const nextLatest = await sourceRef.current
            .read(saved.current.filename)
            .catch(() => null);
          if (!unmounted.current) setLatest(nextLatest);
        } else {
          setState('error');
        }
        return false;
      }
    })();
    inFlight.current = run;
    try {
      return await run;
    } finally {
      inFlight.current = null;
    }
  }, [draftKey, onSaved, owner, source.key]);

  const settle = useCallback(async (): Promise<boolean> => {
    if (await save()) return true;
    const discard = await confirm({
      title: t('bots.memory.unsavedTitle'),
      description: t('bots.memory.unsavedDescription'),
      confirmText: t('bots.memory.discard'),
      cancelText: t('bots.memory.continueEditing'),
    });
    if (discard) {
      blocked.current = false;
      staleBase.current = undefined;
      memoryDrafts.delete(draftKey, owner);
      draft.current = { title: saved.current.title, body: saved.current.body };
      shown.current = draft.current;
      setTitle(saved.current.title);
      setBody(saved.current.body);
      setRestored(false);
      setLatest(null);
      setState('idle');
    }
    return discard;
  }, [confirm, draftKey, owner, save, t]);
  useEffect(() => {
    editorRef.current = { flush: settle };
    return () => {
      editorRef.current = null;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [editorRef, settle]);
  useEffect(() => () => {
    unmounted.current = true;
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (!isDirtyFromSaved(draft.current, saved.current)) {
      memoryDrafts.delete(draftKey, owner);
      return;
    }
    const pendingDraft: MemoryDraft = {
      ...draft.current,
      baseUpdatedAt: staleBase.current ?? saved.current.updatedAt,
    };
    if (!memoryDrafts.set(draftKey, pendingDraft, owner)) return;
    const flight = inFlight.current;
    if (!flight && (blocked.current || !isValidContent(pendingDraft))) return;
    const saving = (async () => {
      await flight;
      pendingDraft.baseUpdatedAt = saved.current.updatedAt;
      if (blocked.current || !isValidContent(pendingDraft)) return;
      if (isDirtyFromSaved(pendingDraft, saved.current)) await write(pendingDraft);
      if (memoryDrafts.get(draftKey, owner) === pendingDraft) memoryDrafts.delete(draftKey, owner);
    })().catch(() => undefined).finally(() => {
      if (backgroundSaves.get(draftKey, owner) === saving) backgroundSaves.delete(draftKey, owner);
    });
    backgroundSaves.set(draftKey, saving, owner);
  }, [draftKey, owner]);

  const edit = (patch: Partial<{ title: string; body: string }>) => {
    shown.current = { ...shown.current, ...patch };
    if (patch.title !== undefined) setTitle(patch.title);
    if (patch.body !== undefined) setBody(patch.body);
    if (composing.current) return;
    draft.current = shown.current;
    if (blocked.current) return;
    setState('idle');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), SAVE_DEBOUNCE_MS);
  };
  const composition = {
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: () => {
      composing.current = false;
      edit({});
    },
  };

  const resolveLatest = async () => {
    const next =
      latest ??
      (await sourceRef.current
        .read(saved.current.filename)
        .catch(() => null));
    if (!next) toast.error(t('bots.memory.loadFailed'));
    return next;
  };
  const useLatest = async () => {
    const next = await resolveLatest();
    if (!next) return;
    blocked.current = false;
    staleBase.current = undefined;
    memoryDrafts.delete(draftKey, owner);
    saved.current = next;
    draft.current = { title: next.title, body: next.body };
    shown.current = draft.current;
    setTitle(next.title);
    setBody(next.body);
    setRestored(false);
    onSaved(next);
    setLatest(null);
    setState('idle');
  };
  const keepMine = async () => {
    const next = await resolveLatest();
    if (!next) return;
    blocked.current = false;
    staleBase.current = undefined;
    saved.current = next;
    setLatest(null);
    await save();
  };

  return (
    <div className="flex flex-col gap-3 pt-2">
      {restored ? (
        <p
          className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-12 text-[var(--text-secondary)]"
          role="status"
        >
          {t('bots.memory.draftRestored')}
        </p>
      ) : null}
      {state === 'conflict' ? (
        <div
          className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
          role="alert"
        >
          <p className="text-13 font-medium text-[var(--text-primary)]">
            {texts.changed}
          </p>
          {latest ? (
            <p className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-12 leading-[1.55] text-[var(--text-secondary)]">
              {latest.body}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={() => void useLatest()}>
              {t('bots.memory.useLatest')}
            </Button>
            <Button variant="secondary" tone="quiet" size="sm" onClick={() => void keepMine()}>
              {t('bots.memory.keepMine')}
            </Button>
          </div>
        </div>
      ) : null}
      <div ref={fieldsRef} className="flex flex-col gap-3">
        <label className="block">
          <span className="mb-1.5 ml-1 block text-12 text-[var(--text-secondary)]">
            {t('bots.memory.titleLabel')}
          </span>
          <Input
            size="md"
            value={title}
            maxLength={BOT_MEMORY_TITLE_MAX}
            onChange={(value) => edit({ title: value })}
            {...composition}
            error={titleMissing}
          />
        </label>
        {titleMissing ? (
          <p className="-mt-1.5 ml-1 text-12 text-[var(--text-danger)]" role="alert">
            {t('bots.memory.titleRequired')}
          </p>
        ) : null}
        <label className="block">
          <span className="mb-1.5 ml-1 block text-12 text-[var(--text-secondary)]">
            {t('bots.memory.bodyLabel')}
          </span>
          <Textarea
            rows={10}
            value={body}
            onChange={(value) => edit({ body: value })}
            {...composition}
            error={bodyMissing || bodyTooLong(body)}
            aria-invalid={bodyMissing || bodyTooLong(body) || undefined}
            className="min-h-[220px] resize-y text-14 leading-[1.75]"
          />
        </label>
        {bodyMissing || bodyTooLong(body) ? (
          <p className="-mt-1.5 ml-1 text-12 text-[var(--text-danger)]" role="alert">
            {t(bodyMissing ? 'bots.memory.bodyRequired' : 'bots.memory.tooLong')}
          </p>
        ) : null}
      </div>
      <div className="mt-1 flex items-center justify-end gap-3">
        {state === 'saving' ? (
          <span
            role="status"
            className="inline-flex items-center gap-1 text-11 text-[var(--text-tertiary)]"
          >
            <Spinner size={12} /> {t('bots.autosave.saving')}
          </span>
        ) : state === 'saved' ? (
          <span
            role="status"
            className="inline-flex items-center gap-1 text-11 text-[var(--text-tertiary)]"
          >
            <Check size={12} /> {t('bots.autosave.saved')}
          </span>
        ) : state === 'error' ? (
          <span role="alert" className="text-11 text-[var(--text-danger)]">
            {t('bots.memory.saveFailed')}
          </span>
        ) : null}
        <Button
          variant="secondary"
          size="md"
          disabled={state === 'conflict'}
          onClick={() =>
            void (async () => {
              if (invalid && isDirty()) {
                fieldsRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
                return;
              }
              if (await save()) onDone();
            })()
          }
        >
          {t('bots.memory.done')}
        </Button>
      </div>
    </div>
  );
}
