import { useEffect, useRef, useState } from 'react';
import { Archive, ArchiveRestore, Check, History, Pencil, Plus, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import type { BotProjectOption } from '../../../shared/botWorkbench';
import type { AuxiliaryModelOption } from '../../../shared/auxiliaryModelSettings';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { makerChatStore } from '@/lib/makerChatStore';
import * as messageService from '@/lib/messageService';
import * as sessionService from '@/lib/sessionService';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import type { ConversationSearchResponse } from '../../../shared/conversationSearch';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import { canonicalBotSession, refreshBotProfiles, type BotSessionProjection } from './botStore';
import { applyArchiveSchedule, collectChatChanges, emptyBook, notebookKey, setChatArchived, updateBook, type ChatBook, type ChatNote } from './botChatNotebook';

const icon = 'shrink-0 rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';
const rowStyle = 'flex min-w-0 items-center gap-1 border-b border-[var(--border-default)] py-2 last:border-0';

function isConversation(row: BotSessionProjection) {
  return row.status !== 'deleted' && (row.role === 'canonical' || row.role === 'history'
    || (row.role === 'thread' && row.independentChat === true));
}

type ReviewSource = { id: string; sessionId: string; clientId: string; role: string };

async function previewChanges(book: ChatBook, id: string, current: () => boolean, tasks: ReadonlyMap<string, string>, sources: ReviewSource[]) {
  const observe = (rows: ReviewSource[]) => {
    sources.push(...rows.filter(r => r.role === 'assistant').map(({ id, clientId, sessionId, role }) => ({ id, clientId, sessionId, role })));
    if (sources.length > 40) sources.splice(0, sources.length - 40);
  };
  let result = book;
  const limit = 100;
  let after = book.chats[id]?.cursor;
  if (!after) {
    const pages = [];
    let before: string | undefined;
    while (current()) {
      const rows = await messageService.list(id, { limit, before });
      if (!current()) throw new Error('Chat changed');
      pages.push(rows.slice().reverse().map(row => row.role === 'tool_use' || row.role === 'assistant'
        ? row : { id: row.id, clientId: row.clientId, sessionId: row.sessionId, role: row.role, agentMeta: row.agentMeta }));
      if (rows.length < limit) break;
      if (before === rows[0]?.id) throw new Error('Invalid history cursor');
      before = rows[0]!.id;
    }
    for (const page of pages.reverse()) {
      observe(page);
      result = collectChatChanges(result, id, page, tasks);
    }
    return result;
  }
  while (current()) {
    const options = { limit, after };
    const rows = await messageService.list(id, options);
    if (!current()) throw new Error('Chat changed');
    const page = rows.slice().reverse();
    observe(page);
    result = collectChatChanges(result, id, page, tasks);
    if (rows.length < limit) break;
    const next = result.chats[id]?.cursor;
    if (!next || next === after) throw new Error('Invalid history cursor');
    after = next;
  }
  return result;
}

export function BotChatLibrary({ botId, sessionId }: { botId: string; sessionId: string }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [owner] = useState(getDataOwnerGeneration);
  const current = () => isDataOwnerGenerationCurrent(owner);
  const key = owner.dataOwnerId ? notebookKey(owner.dataOwnerId, botId) : null;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  const request = useRef<{ clientId: string; createdAt: string } | null>(null);
  const [preview, setPreview] = useState<{ base: ChatBook; archive: boolean; sources: ReviewSource[] } | null>(null);
  const [models, setModels] = useState<AuxiliaryModelOption[]>([]);
  const [model, setModel] = useState('off');
  const [error, setError] = useState(false);
  const [rows, setRows] = useState<BotSessionProjection[]>([]);
  const [projects, setProjects] = useState<BotProjectOption[]>([]);
  const [projectId, setProjectId] = useState('');
  const [memoryEnabled, setMemoryEnabled] = useState(false);
  const [tasks, setTasks] = useState(new Map<string, string>());
  const [book, setBook] = useState<ChatBook>(emptyBook);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ConversationSearchResponse['results']>([]);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const life = useRef(true);
  useEffect(() => {
    life.current = true;
    return () => {
      life.current = false;

    };
  }, [key, owner, sessionId]);

  async function run(action: () => Promise<void>) {
    if (!current() || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(false);
    try {
      await action();
    } catch {
      if (current() && life.current) setError(true);
    } finally {
      locked.current = false;
      if (life.current) setBusy(false);
    }
  }

  async function load() {
    const profile = await window.electronAPI.localDb.bots.get(botId) as { sessions: BotSessionProjection[]; status: string; capabilities?: { memory?: boolean } };
    if (!current() || !life.current) return;
    const list = profile.sessions.filter(isConversation);
    if (profile.status !== 'active' || !list.some(item => item.id === sessionId)) throw new Error('Chat unavailable');
    setRows(list.sort((a, b) => b.updatedAt - a.updatedAt));
    setMemoryEnabled(profile.capabilities?.memory === true);
    setTasks(new Map(profile.sessions.filter(item => item.role === 'delegation' && item.status === 'active').map(item => [item.id, item.title])));
    const linked = await window.electronAPI.localDb.bots.projects.list(botId);
    if (!current() || !life.current) return;
    setProjects(linked.filter(project => project.available && project.linked && !project.deviceId));
    if (key) {
      const latest = await updateBook(key, value => current() && life.current ? applyArchiveSchedule(value, list, sessionId, Date.now()) : value);
      if (current() && life.current) setBook(latest);
    }
  }

  async function save(change: (latest: ChatBook) => ChatBook) {
    if (!key) throw new Error('Missing chat owner');
    if (preview) {
      setBook(change);
      return;
    }
    const next = await updateBook(key, latest => current() ? change(latest) : latest);
    if (current() && life.current) setBook(next);
  }

  function go(id: string, jump?: ConversationSearchJump, newlyCreated = false) {
    if (!current() || !life.current) return;
    const row = rows.find(item => item.id === id);
    if (!row && !newlyCreated) return;
    setOpen(false);
    const path = row?.role === 'history' ? standardSessionRoute(id)
      : '/bots/' + encodeURIComponent(botId) + '/session/' + encodeURIComponent(id);
    navigate(path, { state: jump ? { searchJump: jump } : undefined });
  }

  const main = canonicalBotSession({ sessions: rows });
  async function create() {
    const text = draft?.trim();
    if (!main || main.status !== 'active' || !text || text.startsWith('/')) return;
    if (projectId) {
      const available = await window.electronAPI.localDb.bots.projects.list(botId);
      if (!key || !current() || !life.current || !available.some(p => p.id === projectId && p.linked && p.available && !p.deviceId)) throw new Error('Project unavailable');
    }
    const first = request.current ??= { clientId: crypto.randomUUID(), createdAt: new Date().toISOString() };
    const body = { botId, rootSessionId: main.id, rootClientId: first.clientId, independent: true };
    const result = await window.electronAPI.localDb.bots.dmThread.ensure(body);
    if (!result.ok) throw new Error('Chat unavailable');
    let accepted = false;
    try {
      if (!current() || !life.current) throw new Error('Chat changed');
      if (projectId) await save(latest => ({ ...latest, chats: { ...latest.chats,
        [result.sessionId]: { ...latest.chats[result.sessionId], projectId } } }));
      if (!current() || !life.current) throw new Error('Chat changed');
      const target = await sessionService.get(result.sessionId);
      if (!current() || !life.current || !target.workingDir || target.id !== result.sessionId) throw new Error('Chat changed');
      accepted = await makerChatStore.sendMessage(target.id, text, target.model, target.effort,
        target.permissionMode, target.workingDir, undefined, undefined, { firstMessageIdentity: first });
      if (!accepted) throw new Error('Chat send rejected');
    } catch (error) {
      if (!accepted) await window.electronAPI.localDb.sessions?.discardUnused?.(result.sessionId).catch(() => undefined);
      throw error;
    }
    if (!current() || !life.current) return;
    setDraft(null);
    request.current = null;
    refreshBotProfiles();
    go(result.sessionId, undefined, true);
  }

  function finish(archive: boolean) {
    setPreview(null);
    setEditing(null);
    if (archive) {
      if (main) go(main.id);
    } else {
      setProjectId('');
      setDraft('');
    }
  }

  async function review(archive: boolean) {
    if (!key) return;
    const base = await updateBook(key);
    if (!current() || !life.current) return;
    const sources: ReviewSource[] = [];
    const result = await previewChanges(base, sessionId, () => current() && life.current, tasks, sources);
    if (!current() || !life.current) return;
    setModel('off');
    setModels([]);
    setBook(result);
    setEditing(null);
    setPreview({ base, archive, sources });
    if (!base.chats[sessionId]?.projectId && sources.length) {
      const state = await window.electronAPI.maker.auxiliaryModelSettingsGet().catch(() => null);
      if (current() && life.current) setModels(state?.options.filter(m => m.available && !m.route) ?? []);
    }
  }

  async function askModel() {
    if (!preview || model === 'off' || !preview.sources.length || book.chats[sessionId]?.projectId) return;
    const selected = models.find(m => m.id === model);
    if (!selected && model !== 'current' && model !== 'auxiliary') throw new Error('Model unavailable');
    const response = await window.electronAPI.localDb.bots.memory.review({
      botId, sessionId, ids: preview.sources.map(row => row.id),
      ...selected ? { mode: 'explicit', provider: selected.providerId, engine: selected.agentKind, model: selected.modelId } : { mode: model },
    });
    if (!current() || !life.current) return;
    const suggestions = new Map<string, Array<{ text: string; kind: 'todo' | 'candidate' }>>();
    for (const item of JSON.parse(response) as Array<{ messageId: string; kind: string; text: string }>) {
      const list = suggestions.get(item.messageId) ?? [];
      list.push({ text: item.text, kind: item.kind === 'todo' ? 'todo' : 'candidate' });
      suggestions.set(item.messageId, list);
    }
    setBook(latest => ({ ...latest, notes: collectChatChanges(latest, sessionId, preview.sources, tasks, suggestions).notes }));
    setPreview({ ...preview, sources: [] });
  }

  async function confirm() {
    if (!key || !preview) return;
    const next = await updateBook(key, latest => {
      if (!current() || JSON.stringify(latest) !== JSON.stringify(preview.base)) throw new Error('Stale preview');
      if (!preview.archive) return book;
      return setChatArchived(book, sessionId, true);
    });
    if (!current() || !life.current) return;
    setBook(next);
    finish(preview.archive);
  }

  const name = (item: BotSessionProjection) => item.role === 'canonical' ? t('bots.capabilities.dailyFreshContext.group') : item.title || t('bots.library.new');
  const stamp = (item: BotSessionProjection) => new Date(item.updatedAt).toLocaleDateString(i18n.language);
  const hitMap = new Map(hits.map(item => [item.session.id, item.contentHit]));
  const filtered = rows.filter(item => !query.trim() || hitMap.has(item.id)
    || (stamp(item) + ' ' + name(item)).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const archived = (item: BotSessionProjection) => item.role === 'history' || book.chats[item.id]?.archived;
  const entry = (item: BotSessionProjection) => {
    const hit = hitMap.get(item.id);
    const hidden = archived(item);
    const label = hidden ? t('bots.library.restore') : t('bots.library.archive');
    const canChange = item.independentChat && item.status === 'active';
    return <div key={item.id} className={rowStyle}>
      {editing?.id === item.id ? editor(async text => {
        await sessionService.update(item.id, { title: text });
        if (!current()) return;
        setRows(items => items.map(row => row.id === item.id ? { ...row, title: text } : row));
        refreshBotProfiles();
      }) : <>
        <button type="button" aria-current={item.id === sessionId ? 'page' : undefined}
          className="min-w-0 flex-1 rounded-md px-2 py-1 text-left hover:bg-[var(--surface-hover)] aria-[current=page]:bg-[var(--surface-hover)]"
          onClick={() => go(item.id, hit ? { kind: 'conversation-search', sessionId: item.id, messageId: hit.messageId, messageClientId: hit.messageClientId } : undefined)}>
          <span className="block truncate text-13 font-medium">{name(item)}</span>
          <span className="block truncate text-11 text-[var(--text-secondary)]">{stamp(item)} {projects.find(p => p.id === book.chats[item.id]?.projectId)?.name} {hit?.preview}</span>
        </button>
        {canChange && <>
          <button type="button" className={icon} aria-label={t('bots.library.rename')} onClick={() => setEditing({ id: item.id, text: item.title })}><Pencil size={14} /></button>
          <button type="button" disabled={!key || busy} className={icon} aria-label={label} title={label} onClick={() => void run(() => save(latest => setChatArchived(latest, item.id, !hidden)))}>{hidden ? <ArchiveRestore size={15} /> : <Archive size={15} />}</button>
        </>}
      </>}
    </div>;
  };

  function editor(commit: (text: string) => Promise<void>) {
    if (!editing) return null;
    return <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={event => {
      event.preventDefault();
      if (editing.text.trim()) void run(async () => { await commit(editing.text.trim()); setEditing(null); });
    }}>
      <Input aria-label={t('bots.library.edit')} autoFocus maxLength={280} value={editing.text}
        onChange={text => setEditing({ ...editing, text })} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); setEditing(null); }
        }} />
      <button type="submit" disabled={busy || !editing.text.trim()} className={icon} aria-label={t('bots.library.save')}><Check size={16} /></button>
    </form>;
  }

  function noteRow(note: ChatNote) {
    const source = rows.find(item => item.id === note.source);
    if (!source) return null;
    const change = (patch: Partial<ChatNote>) => save(latest => ({
      ...latest, notes: latest.notes.map(item => item.id === note.id ? { ...item, ...patch } : item),
    }));
    const todo = note.kind === 'todo';
    const action = todo ? t('bots.library.done') : t('bots.library.confirm');
    return <div key={note.id} className={rowStyle}>
      {editing?.id === note.id ? editor(text => change({ text, edited: true })) : <>
        <div className="min-w-0 flex-1 break-words text-13">
          {note.kind === 'candidate' && <span className="mr-1 text-11 text-[var(--text-secondary)]">{t('bots.library.candidate')}</span>}
          {note.taskId && tasks.has(note.taskId) ? <button type="button" className="hover:underline"
            onClick={() => { if (current() && note.taskId) navigate(standardSessionRoute(note.taskId)); }}>{note.text}</button> : note.text}
          {note.progress && <div className="text-12">{note.progress === 'in_progress' ? t('bots.library.progress') : note.progress}</div>}
          <button type="button" className="block max-w-full truncate text-11 text-[var(--text-secondary)] hover:underline"
            onClick={() => go(note.source, { kind: 'conversation-search', sessionId: note.source, messageId: note.messageId, messageClientId: note.clientId })}>
            {stamp(source)} · {name(source)}
          </button>
        </div>
        {!preview && (todo || (memoryEnabled && !book.chats[note.source]?.projectId)) &&
          <button type="button" title={action} aria-label={action} className={icon} onClick={() => void run(async () => {
            if (todo) return change({ done: true });
            await window.electronAPI.localDb.bots.memory.lesson({ botId, sessionId: note.source, messageId: note.messageId, body: note.text });
            if (current()) await save(latest => ({ ...latest, notes: latest.notes.filter(item => item.id !== note.id || item.text !== note.text) }));
          })}>{todo ? <Check size={15} /> : t('bots.library.toMemory')}</button>}
        <button type="button" className={icon} aria-label={t('bots.library.edit')} onClick={() => setEditing({ id: note.id, text: note.text })}><Pencil size={14} /></button>
        <button type="button" className={icon} aria-label={t('bots.library.remove')} onClick={() => void run(() => save(latest => ({
          ...latest, notes: latest.notes.filter(item => item.id !== note.id),
        })))}><Trash2 size={14} /></button>
      </>}
    </div>;
  }

  const notes = book.notes.filter(note => !note.done && rows.some(item => item.id === note.source));
  const title = t('bots.library.title');
  return <Popover open={open} onOpenChange={value => {
    if (locked.current) return;
    setOpen(value);
    if (!value) {
      setDraft(null);
      request.current = null;
      setPreview(null);
    }
    if (value) { setQuery(''); setHits([]); setEditing(null); void run(load); }
  }}>
    <PopoverTrigger asChild><button type="button" style={WINDOW_NO_DRAG_STYLE} title={title} aria-label={title} className={icon}><History size={16} /></button></PopoverTrigger>
    <PopoverContent align="end" aria-label={title} style={WINDOW_NO_DRAG_STYLE} className="w-[min(380px,calc(100vw-24px))] p-3">
      <div className="mb-3 flex items-center justify-between gap-2">
        <strong className="text-14">{title}</strong>
        {draft === null && !preview && <Button type="button" size="sm" disabled={busy || !main} onClick={() => finish(false)}><Plus size={14} />{t('bots.library.new')}</Button>}
      </div>
      {error && <p role="alert" className="mt-2 text-12 text-[var(--text-danger)]">{t('bots.lifecycle.actionFailed')}</p>}
      {draft !== null ? <form onSubmit={event => { event.preventDefault(); void run(create); }}>
        {projects.length > 0 && key && <Select label={t('bots.projects.choose')} value={projectId} disabled={busy}
          onValueChange={setProjectId} options={[{ value: '', label: t('bots.projects.choose') },
            ...projects.map(p => ({ value: p.id, label: p.name }))]} />}
        <textarea autoFocus aria-label={t('bots.library.new')} className="w-full rounded-md border p-2 text-13" rows={4}
          disabled={busy} value={draft} onChange={event => setDraft(event.target.value)} />
        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={() => { request.current = null; setDraft(null); }}>{t('bots.cancel')}</Button>
          <Button type="submit" disabled={busy || !draft.trim() || draft.trimStart().startsWith('/')}>{t('bots.voiceMode.send')}</Button>
        </div>
      </form> : preview ? <>
        <strong className="text-13">{t('bots.voiceMode.preview')}</strong>
        {!!preview.sources.length && !book.chats[sessionId]?.projectId && <>
          <Select label={t('bots.library.model')} value={model} onValueChange={setModel} disabled={busy}
            options={[{ value: 'off', label: t('bots.library.off') }, { value: 'auxiliary', label: t('bots.library.auxiliary') },
              { value: 'current', label: t('bots.library.current') }, ...models.map(m => ({ value: m.id, label: m.group + ' · ' + m.label }))]} />
          {model !== 'off' && <Button size="sm" type="button" variant="secondary" disabled={busy || !!editing}
            onClick={() => void run(askModel)}>{t('bots.library.ask')}</Button>}
        </>}
        <div className="max-h-[42vh] overflow-y-auto">{notes.filter(note => note.source === sessionId
          && !preview.base.notes.some(item => item.id === note.id && item.messageId === note.messageId)).map(noteRow)}</div>
        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" disabled={busy} variant="secondary" onClick={() => { setBook(preview.base); setPreview(null); setEditing(null); }}>{t('bots.cancel')}</Button>
          <Button type="button" disabled={busy || !!editing} onClick={() => void run(confirm)}>{t('bots.library.save')} · {preview.archive ? t('bots.library.archive') : t('bots.library.new')}</Button>
        </div>
      </> : <>
      <div className="mb-2 flex flex-wrap gap-1">
        <Button size="sm" variant="secondary" disabled={!key || busy || !main} onClick={() => void run(() => review(false))}>{t('bots.library.reviewNew')}</Button>
        {rows.some(row => row.id === sessionId && row.independentChat && !archived(row)) &&
          <Button size="sm" variant="secondary" disabled={!key || busy || !main} onClick={() => void run(() => review(true))}>{t('bots.library.reviewArchive')}</Button>}
      </div>
      <form className="flex gap-1" onSubmit={event => {
        event.preventDefault();
        const text = query.trim();
        if (text) void run(async () => {
          const result = await window.electronAPI.localDb.bots.searchHistory({ botId, query: text, limit: 50 }) as ConversationSearchResponse;
          if (current()) setHits(result.results);
        });
      }}>
        <Input disabled={busy} aria-label={t('bots.historySearch.title')} placeholder={t('bots.historySearch.title')} value={query} onChange={text => { setQuery(text); setHits([]); }} />
        <Button type="submit" size="sm" variant="secondary" disabled={busy || !query.trim()}>{t('bots.historySearch.search')}</Button>
      </form>
      <div className="mt-2 max-h-[min(480px,58vh)] overflow-y-auto">
        {filtered.filter(item => !archived(item)).map(entry)}
        {(['archive', 'todo', 'lesson'] as const).map(kind => {
          const items = kind === 'archive' ? filtered.filter(archived).map(entry)
            : notes.filter(item => (item.kind === 'todo') === (kind === 'todo')).map(noteRow);
          return <details key={kind} className="mt-2" open={kind === 'archive' && !!query.trim() || undefined}>
            <summary className="cursor-pointer text-13 font-medium">{t(`bots.library.${kind}`)} · {items.length}</summary>
            {items}
            {kind === 'archive' && key && <form className="mt-2 flex flex-wrap items-center gap-2 text-12" key={JSON.stringify(book.schedule)}
              onSubmit={event => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const schedule = data.has('enabled') ? { days: Number(data.get('days')), time: String(data.get('time')) } : undefined;
                void run(() => save(latest => ({ ...latest, schedule })));
              }}>
              <label><input type="checkbox" name="enabled" defaultChecked={!!book.schedule} /> {t('bots.library.idle')}</label>
              <input aria-label={t('bots.library.idle')} name="days" type="number" className="w-14 rounded border p-1" min={1} max={365} required defaultValue={book.schedule?.days ?? 7} />
              <input aria-label={t('bots.library.time')} name="time" type="time" className="rounded border p-1" required defaultValue={book.schedule?.time ?? '09:00'} />
              <Button type="submit" variant="secondary" size="sm" disabled={busy}>{t('bots.library.save')}</Button>
              <p className="text-11 text-[var(--text-secondary)]">{t('bots.library.time')}</p>
            </form>}
            {kind === 'lesson' && main && memoryEnabled && <button type="button" className="mt-2 text-12 hover:underline"
              onClick={() => {
                if (!current()) return;
                setOpen(false);
                navigate('/bots/' + encodeURIComponent(botId) + '/session/' + encodeURIComponent(main.id) + '?settings=1&settingsPage=memory');
              }}>{t('bots.library.memory')}</button>}
          </details>;
        })}
      </div>
      </>}
      <p className="mt-3 text-11 text-[var(--text-secondary)]">{t('bots.library.hint')}</p>
    </PopoverContent>
  </Popover>;
}
