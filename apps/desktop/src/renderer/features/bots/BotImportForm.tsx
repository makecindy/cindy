import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { notifyFirstRunGuideCompanionImported } from '@/features/first-run-guide/firstRunGuideStore';
import { companionImportReasonKey, companionImportErrorCode, companionImportSourceLabel, compactCompanionImportSelection, areCompanionImportEntriesSelected, toggleCompanionImportEntries, companionImportCategories, type CompanionImportCategory, type CompanionImportEntry, type CompanionImportApi, type CompanionImportPreview, type CompanionImportResult, type CompanionImportSelection, type CompanionImportSource, type GrokBotImportGuide } from '@cindy/maker-shared/companion-import';
import { normalizeBotName } from '../../../shared/botCreation';
import { BOT_PORTRAIT_COUNT, BotPortraitPicker, galleryPortrait } from './BotPortraitPicker';
import { useBotProfiles } from './botStore';
import { extractIpcError } from '../../utils/ipcError';
import { Checkbox } from '@/components/ui/checkbox';

/** Import only adds a selection step. Identity and all later settings use the normal teammate UI. */
export function BotImportForm({ api = window.electronAPI.companionImport, initialSourceId, onBack, onCreated, onBusy }: {
  api?: CompanionImportApi; initialSourceId?: string; onBack(): void; onCreated(botId: string): void; onBusy(busy: boolean): void;
}) {
  const { t } = useTranslation();
  const tr = (key: string) => t(`bots.import.${key}`);
  // Bots read as "platform · name"; their owner alternatives differ only by owner ID.
  const entryLabel = (entry: CompanionImportEntry) => entry.platform ? `${t(`bots.channels.platform.${entry.platform}`)} · ${entry.name}` : entry.name;
  const bots = useBotProfiles();
  const [discoveredSources, setDiscoveredSources] = useState<CompanionImportSource[]>();
  const [manualSources, setManualSources] = useState<CompanionImportSource[]>([]);
  const manualIds = new Set(manualSources.map(source => source.id));
  const sources = discoveredSources || manualSources.length
    ? [...manualSources, ...(discoveredSources ?? []).filter(source => !manualIds.has(source.id))]
    : undefined;
  const [grokGuide, setGrokGuide] = useState<GrokBotImportGuide>();
  const [grokOpen, setGrokOpen] = useState(false);
  const [grokCopied, setGrokCopied] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [preview, setPreview] = useState<CompanionImportPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [portrait, setPortrait] = useState<string>();
  const [initialPortrait] = useState(() => Math.floor(Math.random() * BOT_PORTRAIT_COUNT));
  const [category, setCategory] = useState<CompanionImportCategory>();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [takeover, setTakeover] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadingSourceId, setLoadingSourceId] = useState<string>();
  const [error, setError] = useState<string>();
  const [details, setDetails] = useState(false);
  const [detailPage, setDetailPage] = useState(0);
  const [result, setResult] = useState<CompanionImportResult>();
  useEffect(() => setDetailPage(0), [result]);
  const intent = useRef<CompanionImportSelection | undefined>(undefined);
  const alive = useRef(true);
  const lock = useRef(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const autoChosenRef = useRef<string | undefined>(undefined);
  const guideRecordedRef = useRef<string | undefined>(undefined);
  const duplicate = bots.some(bot => bot.id !== result?.botId && bot.status !== 'archived' && normalizeBotName(bot.name) === normalizeBotName(name));
  useEffect(() => {
    alive.current = true;
    void api.sources().then(value => { if (alive.current) setDiscoveredSources(value); }).catch(cause => { if (alive.current) setError(companionImportErrorCode(cause) ?? 'IMPORT_ITEM_FAILED'); });
    if (api.grokBotGuide) {
      void api.grokBotGuide().then(value => { if (alive.current) setGrokGuide(value); }).catch(() => { /* Optional local detection */ });
    }
    return () => { alive.current = false; if (copiedTimer.current) clearTimeout(copiedTimer.current); };
  }, [api]);
  // Auto-open the Grok Bot guide when no sources exist or Grok Bot is installed without an export yet.
  const hasGrokSource = Boolean(sources?.some(source => source.kind === 'grok-bot'));
  const grokExpanded = grokOpen || (Boolean(grokGuide) && !hasGrokSource && (sources?.length === 0 || grokGuide?.installed === true));
  // Silently refresh ~/Downloads exports when returning from Grok Bot.
  useEffect(() => {
    if (preview || !api.grokBotGuide) return;
    const onFocus = () => {
      if (lock.current || !alive.current) return;
      void api.sources().then(value => {
        if (!alive.current) return;
        setDiscoveredSources(value);
      }).catch(() => {});
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [api, preview]);
  const act = async (fn: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); onBusy(true); setError(undefined);
    try { await fn(); } catch (cause) {
      const code = extractIpcError(cause)?.code;
      // Only definitive creation/preflight rejections unlock editing. An ambiguous ACK
      // keeps the same request ID and is reconciled before any retry.
      if (code && ['INVALID_SELECTION', 'PROFILE_TEXT_TOO_LARGE', 'IMPORT_NAME_EXISTS', 'SOURCE_SNAPSHOT_TOO_LARGE', 'SOURCE_TOO_MANY_FILES', 'SOURCE_FILE_TOO_LARGE', 'SOURCE_ITEM_TOO_LARGE', 'SOURCE_LINK_OUTSIDE_FOLDER', 'SOURCE_LINK_CYCLE', 'SOURCE_NOT_REGULAR_FILE', 'SOURCE_CHANGED', 'SOURCE_EXPORT_INVALID', 'SOURCE_EXPORT_CONTAINS_SECRETS'].includes(code)) {
        intent.current = undefined;
        if (alive.current) setResult(undefined);
      }
      if (code === 'PREVIEW_EXPIRED' || code === 'SELECTION_CHANGED') {
        intent.current = undefined;
        if (alive.current) { setPreview(undefined); setResult(undefined); }
        if (code === 'PREVIEW_EXPIRED' && alive.current) setManualSources([]);
        // Host restarts invalidate source IDs too. Reuse the existing source step.
        try { const refreshed = await api.sources(); if (alive.current) setDiscoveredSources(refreshed); } catch { /* Existing source buttons allow another attempt. */ }
      }
      if (alive.current) setError(companionImportErrorCode(cause) ?? 'IMPORT_ITEM_FAILED');
    }
    finally { lock.current = false; if (alive.current) { setBusy(false); onBusy(false); } }
  };
  const openPreview = async (source: CompanionImportSource) => {
    setLoadingSourceId(source.id);
    try {
      const next = await api.preview(source.id);
      const avatar = next.avatarImageBase64 ? `data:image/png;base64,${next.avatarImageBase64}` : await galleryPortrait(initialPortrait);
      if (!alive.current) return;
      setPreview(next);
      setSelected(next.entries.filter(item => item.selected).map(item => item.id));
      setName(next.name);
      setPortrait(avatar);
      setTakeover(next.source.kind !== 'grok-bot');
    } finally {
      if (alive.current) setLoadingSourceId(undefined);
    }
  };
  const choose = (source: CompanionImportSource) => act(() => openPreview(source));
  const acceptGrokSources = async (imported: CompanionImportSource[] | undefined) => {
    if (!imported?.length || !alive.current) return;
    setPasteOpen(false);
    setPasteText('');
    setManualSources(current => {
      const ids = new Set(imported.map(item => item.id));
      return [...imported, ...current.filter(item => !ids.has(item.id))];
    });
    if (imported.length === 1) {
      await openPreview(imported[0]!);
      return;
    }
    setGrokOpen(false);
  };
  const copyGrokPrompt = async () => {
    if (!grokGuide?.prompt) return;
    try {
      await navigator.clipboard.writeText(grokGuide.prompt);
      if (!alive.current) return;
      setGrokCopied(true);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => { if (alive.current) setGrokCopied(false); }, 2000);
    } catch {
      if (alive.current) setError('IMPORT_PERMISSION_DENIED');
    }
  };
  const importFromClipboard = () => act(async () => {
    if (!api.importGrokBotExportText) return;
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { setPasteOpen(true); return; }
    if (!text.trim()) { setError('SOURCE_EXPORT_INVALID'); return; }
    await acceptGrokSources(await api.importGrokBotExportText(text));
  });
  const importFromPaste = () => act(async () => {
    if (!api.importGrokBotExportText) return;
    await acceptGrokSources(await api.importGrokBotExportText(pasteText));
  });
  const pickGrokFile = () => act(async () => {
    if (!api.pickGrokBotExportFile) return;
    await acceptGrokSources(await api.pickGrokBotExportFile());
  });
  useEffect(() => {
    if (!initialSourceId || !sources || preview || busy || autoChosenRef.current === initialSourceId) return;
    const matched = sources.find(source => source.id === initialSourceId);
    if (!matched) return;
    autoChosenRef.current = initialSourceId;
    void choose(matched);
  }, [initialSourceId, sources, preview, busy]);
  const submit = () => act(async () => {
    if (!preview || !portrait) return;
    intent.current ??= { requestId: crypto.randomUUID(), previewId: preview.id, name: name.trim(), avatarImageBase64: portrait.split(',')[1], ...compactCompanionImportSelection(preview, selected), takeover: preview.source.kind === 'grok-bot' ? false : takeover, deferSetup: true };
    // A lost acknowledgement is reconciled before retrying the same host operation.
    let next = await api.status(intent.current.requestId);
    if (!next || next.status === 'needs-attention') next = await api.start(intent.current);
    while (alive.current && next?.status === 'running') {
      setResult(next); onBusy(false);
      await new Promise(resolve => setTimeout(resolve, 1000));
      next = await api.status(intent.current.requestId);
      if (!next) throw new Error('IMPORT_RECEIPT_MISSING');
    }
    if (alive.current && next) setResult(next);
  });
  const toggle = (ids: string[], value: boolean) => setSelected(current => toggleCompanionImportEntries(preview?.entries ?? [], current, ids, value));
  const selectedSet = new Set(selected);
  const locked = busy || !!intent.current;
  const saved = !!result?.saved || result?.status === 'complete';
  const outstanding = result?.checks.filter(check => check.status === 'needs-attention') ?? [];
  const savedIds = new Set(result?.savedEntryIds);
  const incomplete = result?.savedEntryIds ? selected.some(id => !savedIds.has(id)) : outstanding.some(check => check.message === 'IMPORT_ITEM_FAILED');
  const finished = result && result.status !== 'running';
  const openedRequest = useRef<string | undefined>(undefined);
  const enterChat = !!finished && saved && !incomplete && !!result?.canonicalSessionId;
  useEffect(() => {
    if (!saved || !result || guideRecordedRef.current === result.requestId) return;
    guideRecordedRef.current = result.requestId;
    notifyFirstRunGuideCompanionImported(name.trim() || preview?.name || '');
  }, [saved, result, name, preview?.name]);
  useEffect(() => {
    if (!enterChat || !result || openedRequest.current === result.requestId) return;
    openedRequest.current = result.requestId;
    onCreated(result.botId);
  }, [enterChat, result, onCreated]);
  const entriesById = new Map(preview?.entries.map(entry => [entry.id, entry]));
  const categoryEntries = preview?.entries.filter(entry => entry.category === category) ?? [];
  const filtered = categoryEntries.filter(entry => `${entryLabel(entry)} ${entry.description ?? ''}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const openCategory = (next: CompanionImportCategory) => { setCategory(next); setQuery(''); setPage(0); };
  const checkbox = (ids: string[], checked: boolean, label: string, partial = false) => <Checkbox aria-label={label}
    disabled={locked} checked={checked} indeterminate={partial} onChange={event => toggle(ids, event.target.checked)} />;
  if (enterChat) return null;
  return <div className="flex min-h-0 flex-col gap-5">
    <div className="min-h-0 space-y-5 overflow-y-auto">
    {finished && saved ? <div role="status" className="space-y-5">
      <p className="text-16 font-medium text-[var(--text-primary)]">{tr(incomplete ? 'partial' : 'complete')}</p>
      <div className="divide-y divide-[var(--border-default)]">
        {companionImportCategories.map(group => {
          const ids = new Set(preview?.entries.filter(entry => entry.category === group).map(entry => entry.id));
          const count = result.savedEntryIds ? result.savedEntryIds.filter(id => ids.has(id)).length : result.checks.filter(check => ids.has(check.entryId) && check.status !== 'needs-attention').length;
          if (!ids.size) return null;
          return <div key={group} className="flex items-center justify-between gap-3 py-3 text-14"><span>{tr(group)}</span><span className="text-[var(--text-secondary)]">{count} / {selected.filter(id => ids.has(id)).length}</span></div>;
        })}
      </div>
      {outstanding.length ? <>
        <Button variant="secondary" onClick={() => { setDetails(!details); setDetailPage(0); }}>{tr('details')} · {outstanding.length}</Button>
        {details ? <div className="space-y-3">
          {outstanding.slice(detailPage * 20, (detailPage + 1) * 20).map(check => <div key={check.entryId} className="break-words text-13">
            <p className="text-[var(--text-primary)]">{entriesById.has(check.entryId) ? entryLabel(entriesById.get(check.entryId)!) : tr('itemAttention')}</p>
            <p className="text-[var(--text-secondary)]">{tr(check.progress?.saved ? 'partlySaved' : savedIds.has(check.entryId) ? 'savedNeedsSetup' : 'notSaved')} · {tr(companionImportReasonKey(check.message))}</p>
            {check.progress ? <p className="text-[var(--text-secondary)]">{check.progress.saved} / {check.progress.total}</p> : null}
          </div>)}
          {outstanding.length > 20 ? <div className="flex justify-between gap-3"><Button variant="secondary" disabled={detailPage === 0} onClick={() => setDetailPage(detailPage - 1)}>{tr('previous')}</Button><span>{detailPage + 1} / {Math.ceil(outstanding.length / 20)}</span><Button variant="secondary" disabled={(detailPage + 1) * 20 >= outstanding.length} onClick={() => setDetailPage(detailPage + 1)}>{tr('next')}</Button></div> : null}
        </div> : null}
      </> : null}
    </div> : result?.status === 'running' ? <div role="status" className="space-y-3 py-5">
      <p className="text-16 font-medium">{tr('running')}</p>
      <p className="text-13 text-[var(--text-secondary)]">{result.checks.length} / {selected.length}</p>
    </div> : !preview ? <div className="space-y-3">
      {sources === undefined && !error ? <div role="status" className="flex items-center gap-2 py-4 text-13 text-[var(--text-secondary)]"><Spinner size={14} /><span>{tr('loading')}</span></div> : null}
      {sources?.length ? <div className="space-y-2">
        {sources.map(source => <Button key={source.id} variant="secondary" size="lg" className="w-full justify-between" loading={loadingSourceId === source.id} disabled={busy} onClick={() => void choose(source)}>{source.name}<span>{companionImportSourceLabel(source.kind)}</span></Button>)}
      </div> : null}
      {error && !sources ? <Button variant="secondary" disabled={busy} onClick={() => void act(async () => { const value = await api.sources(); if (alive.current) setDiscoveredSources(value); })}>{tr('retry')}</Button> : null}
      {sources?.length === 0 && !grokGuide ? <p className="text-13 text-[var(--text-secondary)]">{tr('empty')}</p> : null}
      {grokGuide ? <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3">
        {!grokExpanded ? <button type="button" disabled={busy} onClick={() => setGrokOpen(true)} className="flex min-h-8 w-full items-center justify-between gap-3 text-left text-14 font-medium text-[var(--text-primary)]">
          <span>{tr('grokBotTitle')}</span>
          <span className="text-13 font-normal text-[var(--text-secondary)]" aria-hidden="true">›</span>
        </button> : <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-14 font-medium text-[var(--text-primary)]">{tr('grokBotTitle')}</p>
            <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{tr('grokBotHint')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="md" disabled={busy} onClick={() => void copyGrokPrompt()}>{tr(grokCopied ? 'grokBotPromptCopied' : 'grokBotCopyPrompt')}</Button>
            {grokGuide.canOpenApp && api.openGrokBotApp ? <Button variant="secondary" size="md" disabled={busy} onClick={() => void api.openGrokBotApp?.()}>{tr('grokBotOpenApp')}</Button> : null}
            {api.importGrokBotExportText ? <Button variant="secondary" size="md" disabled={busy} onClick={() => void importFromClipboard()}>{tr('grokBotImportClipboard')}</Button> : null}
            {api.pickGrokBotExportFile ? <Button variant="secondary" size="md" disabled={busy} onClick={() => void pickGrokFile()}>{tr('grokBotChooseFile')}</Button> : null}
            {api.importGrokBotExportText ? <Button variant="secondary" size="md" tone="quiet" disabled={busy} onClick={() => setPasteOpen(open => !open)}>{tr('grokBotPasteToggle')}</Button> : null}
          </div>
          {pasteOpen && api.importGrokBotExportText ? <div className="space-y-2 pt-1">
            <Textarea rows={4} value={pasteText} disabled={busy} placeholder={tr('grokBotPastePlaceholder')} onChange={setPasteText} />
            <div className="flex justify-end">
              <Button variant="secondary" size="md" disabled={busy || !pasteText.trim()} onClick={() => void importFromPaste()}>{tr('grokBotPasteSubmit')}</Button>
            </div>
          </div> : null}
        </div>}
      </div> : null}
    </div> : category ? <section className="space-y-3">
      <div className="flex items-center justify-between gap-3"><h3 className="text-16 font-medium">{tr(category)}</h3>
        <label className="flex items-center gap-2 text-13">{checkbox(categoryEntries.map(entry => entry.id), areCompanionImportEntriesSelected(categoryEntries, selected), tr('selectAll'))}{tr('selectAll')}</label></div>
      {category !== 'bots' || categoryEntries.length > 20 ? <SearchInput aria-label={tr('search')} placeholder={tr('search')} value={query} onChange={value => { setQuery(value); setPage(0); }} /> : null}
      <div className="divide-y divide-[var(--border-default)]">
        {filtered.slice(page * 20, (page + 1) * 20).map(entry => <label key={entry.id} className="flex min-h-11 cursor-pointer items-start gap-3 py-3">
          <span className="flex h-5 shrink-0 items-center">{checkbox([entry.id], selectedSet.has(entry.id), entryLabel(entry))}</span>
          <span className="min-w-0 flex-1 break-words text-14">{entryLabel(entry)}
            {entry.owner && entry.exclusiveWith?.length ? <span className="mt-1 block text-13 text-[var(--text-secondary)]">{t('bots.import.botOwner', { id: entry.owner })}</span> : null}
            {entry.description ? <span className="mt-1 line-clamp-2 block text-13 text-[var(--text-secondary)]">{entry.description}</span> : null}</span>
          {entry.enabled === false ? <span className="shrink-0 text-12 text-[var(--text-secondary)]">{tr(entry.category === 'bots' ? 'sourceDisabled' : 'paused')}</span> : null}
        </label>)}
      </div>
      {filtered.length > 20 ? <div className="flex items-center justify-between gap-3"><Button variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>{tr('previous')}</Button><span className="text-13 text-[var(--text-secondary)]">{page + 1} / {Math.ceil(filtered.length / 20)}</span><Button variant="secondary" disabled={(page + 1) * 20 >= filtered.length} onClick={() => setPage(page + 1)}>{tr('next')}</Button></div> : null}
    </section> : <>
      <div className="flex items-center gap-5">
        <BotPortraitPicker value={portrait} onChange={setPortrait} disabled={locked} />
        <label className="min-w-0 flex-1 text-13 text-[var(--text-secondary)]">{t('bots.creationName')}
          <input autoFocus maxLength={200} value={name} disabled={locked} onChange={event => setName(event.target.value)} className="mt-2 h-11 w-full rounded-full border border-[var(--border-default)] bg-[var(--confirm-bg)] px-3 text-16 text-[var(--text-primary)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]" />
        </label>
      </div>
      <div className="divide-y divide-[var(--border-default)]">
        {companionImportCategories.map(group => {
          const entries = preview.entries.filter(item => item.category === group);
          if (!entries.length) return null;
          const count = entries.filter(item => selectedSet.has(item.id)).length;
          const allSelected = areCompanionImportEntriesSelected(entries, selected);
          return <div key={group} className="flex min-h-12 items-center gap-3 py-1">
            {checkbox(entries.map(item => item.id), allSelected, tr(group), count > 0 && !allSelected)}
            <button type="button" disabled={locked} className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 text-left text-14" onClick={() => openCategory(group)}>
              <span className="min-w-0">{tr(group)}{group === 'bots' ? <span className="mt-1 block text-13 text-[var(--text-secondary)]">{t('bots.import.botsNote', { source: companionImportSourceLabel(preview.source.kind) })}</span> : null}</span>
              <span className="shrink-0 text-[var(--text-secondary)]">{count} / {entries.length} <span aria-hidden="true">›</span></span>
            </button>
          </div>;
        })}
      </div>
      {preview.source.kind === 'grok-bot' ? <>
        {preview.entries.some(entry => (entry.category === 'memory' || entry.category === 'automations') && !selectedSet.has(entry.id)) ? <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{tr('grokBotReviewNote')}</p> : null}
        {preview.entries.some(entry => entry.category === 'automations' && selectedSet.has(entry.id)) ? <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{tr('grokBotPausedNote')}</p> : null}
      </> : preview.entries.some(entry => entry.category === 'automations' && selectedSet.has(entry.id)) ? <label className="flex items-start gap-3 text-13"><Checkbox checked={takeover} disabled={locked} onChange={event => setTakeover(event.target.checked)} className="mt-1" /><span>{tr('takeover')}</span></label> : null}
    </>}
    {(error || duplicate) ? <p role="alert" className="text-13 text-[var(--text-danger)]">{duplicate ? t('bots.guided.duplicateName') : tr(companionImportReasonKey(error))}</p> : null}
    </div>
    <div className="flex shrink-0 flex-wrap justify-between gap-3 py-3">
      {!saved ? <Button variant="secondary" size="lg" disabled={busy} onClick={() => {
        if (category) setCategory(undefined);
        else if (preview && !intent.current && (sources?.length ?? 0) > 1) {
          setPreview(undefined);
          setSelected([]);
          setError(undefined);
        } else onBack();
      }}>{tr('back')}</Button> : null}
      {finished ? <>{!saved || incomplete ? <Button variant="secondary" size="lg" disabled={busy} onClick={() => void submit()}>{tr('retry')}</Button> : null}<Button variant="cta" size="lg" className={saved ? 'ml-auto' : undefined} disabled={!result.canonicalSessionId} onClick={() => onCreated(result.botId)}>{tr('open')}</Button></> : preview && !category ? <Button variant="cta" size="lg" loading={busy} disabled={busy || !name.trim() || !portrait || duplicate} onClick={() => void submit()}>{tr('submit')}</Button> : null}
    </div>
  </div>;
}
