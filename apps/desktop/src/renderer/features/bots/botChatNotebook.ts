import { TASK_ARCHIVE_DAY_MS } from '../../../shared/taskManagement';

export type NoteKind = 'todo' | 'candidate';
export interface ChatNote {
  id: string;
  source: string;
  clientId: string;
  messageId: string;
  text: string;
  kind: NoteKind;
  taskId?: string;
  progress?: string;
  edited?: boolean;
  done?: boolean;
}

export interface ChatBook {
  notes: ChatNote[];
  chats: Record<string, { projectId?: string; archived?: boolean; cursor?: string; restoredAt?: number }>;
  schedule?: { days: number; time: string };
}

export const emptyBook = (): ChatBook => ({ chats: {}, notes: [] });

export function setChatArchived(book: ChatBook, id: string, archived: boolean, now = Date.now()): ChatBook {
  return {
    ...book,
    chats: { ...book.chats, [id]: { ...book.chats[id], archived, restoredAt: archived ? undefined : now } },
  };
}

export function applyArchiveSchedule(book: ChatBook, rows: readonly {
  id: string; updatedAt: number; independentChat?: boolean; canArchiveChat?: boolean; status?: string;
}[], current: string, now: number): ChatBook {
  const schedule = book.schedule;
  if (!schedule || !Number.isInteger(schedule.days) || schedule.days < 1 || schedule.days > 365
    || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) return book;
  const last = new Date(now);
  last.setHours(Number(schedule.time.slice(0, 2)), Number(schedule.time.slice(3)), 0, 0);
  if (last.getTime() > now) last.setDate(last.getDate() - 1);
  const cutoff = last.getTime() - schedule.days * TASK_ARCHIVE_DAY_MS;
  const chats = { ...book.chats };
  for (const row of rows) {
    if (!row.independentChat || !row.canArchiveChat || row.status !== 'active' || row.id === current || chats[row.id]?.archived) continue;
    if (row.updatedAt > 0 && Math.max(row.updatedAt, chats[row.id]?.restoredAt ?? 0) <= cutoff) {
      chats[row.id] = { ...chats[row.id], archived: true };
    }
  }
  return { ...book, chats };
}

export function notebookKey(owner: string, bot: string): string {
  if (!owner || !bot) throw new Error('Missing chat owner');
  return JSON.stringify([owner, bot]);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function safeLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  const line = value.trim();
  if (!line || line.length > 280 || /(?:https?:\/\/|[A-Z]:\\|\/Users\/|\/home\/|@|password|secret|token|api[_ -]?key|credential|bearer|验证码|密[钥码]|私钥|令牌|授权码|[a-z0-9_-]{32,})/i.test(line)) return '';
  return line;
}

function fingerprint(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s。.!！]+/gu, '');
}

function extractChanges(value: unknown): { text: string; kind: NoteKind; progress?: string; done?: boolean }[] {
  const row = record(value);
  const meta = record(row.agentMeta);
  if (meta.sourcePlugin || meta.autoResume || meta.silentInput || meta.parentUuid || meta.failedSamplingAttempt
    || (meta.origin && record(meta.origin).kind !== 'desktop')) return [];
  const content = record(row.content);
  if (row.role === 'tool_use' && /^(?:TodoWrite|update_plan|todo_write)$/i.test(String(content.toolName ?? content.name))) {
    const input = record(content.input);
    const steps = input.todos ?? input.plan;
    if (!Array.isArray(steps)) return [];
    return steps.flatMap(step => {
      const item = record(step);
      const text = safeLine(item.content ?? item.step);
      if (!text || !['pending', 'in_progress', 'completed', 'cancelled'].includes(String(item.status))) return [];
      return [{ text, kind: 'todo' as const, progress: item.status === 'in_progress' ? safeLine(item.activeForm) || 'in_progress' : undefined,
        done: item.status === 'completed' || item.status === 'cancelled' }];
    });
  }
  if (row.role !== 'assistant' || meta.assistantPhase === 'commentary') return [];
  const body = typeof row.content === 'string' ? row.content : content.text;
  if (typeof body !== 'string') return [];
  const lines = body.replace(/^[ \t]*\x60{3}[^]*?(?:^[ \t]*\x60{3}|(?![^]))/gm, '').split(/\r?\n/);
  const completed = lines.some(line => /^\s*(?:[-*] )?(?:\[x\]|已完成[：:]|完成[：:]|completed:|done:)/i.test(line));
  const changes: ReturnType<typeof extractChanges> = [];
  for (const line of lines) {
    const hit = line.match(/^\s*(?:[-*]\s*)?(\[[ xX]\]|待办[：:]|未完成[：:]|下一步[：:]|todo:|next:|已完成[：:]|完成[：:]|done:|completed:|经验[：:]|可复用经验[：:]|lesson(?: learned)?:)\s*(.+)$/i);
    if (!hit) continue;
    const text = safeLine(hit[2]);
    if (!text) continue;
    if (/经验|lesson/i.test(hit[1])) {
      if (completed && text.length >= 6) changes.push({ text, kind: 'candidate' });
    } else {
      changes.push({ text, kind: 'todo', done: /^(?:\[x\]|已完成|完成|done|completed)/i.test(hit[1]) });
    }
  }
  return changes;
}

export function collectChatChanges(book: ChatBook, sessionId: string, rows: unknown[], tasks: ReadonlyMap<string, string> = new Map(),
  suggestions?: ReadonlyMap<string, Array<{ text: string; kind: 'todo' | 'candidate' }>>): ChatBook {
  const notes = [...book.notes];
  const state = book.chats[sessionId] ?? {};
  let cursor = state.cursor;
  for (const raw of rows) {
    const row = record(raw);
    if (row.sessionId !== sessionId || typeof row.id !== 'string' || typeof row.clientId !== 'string') throw new Error('Invalid chat page');
    cursor = row.id;
    const meta = record(row.agentMeta);
    const report = record(meta.botCollaboration);
    const coordination = record(meta.botTaskCoordinationInput);
    const taskId = report.parentSessionId === sessionId ? report.childSessionId : coordination.senderSessionId;
    if (typeof taskId === 'string' && tasks.has(taskId)) {
      const id = JSON.stringify([sessionId, 'task', taskId]);
      const index = notes.findIndex(note => note.id === id);
      const status = record(report.result).status;
      if (status === 'completed' || status === 'cancelled') {
        if (index >= 0) notes.splice(index, 1);
      } else if (index < 0) {
        notes.push({ id, taskId, source: sessionId, clientId: row.clientId, messageId: row.id,
          text: tasks.get(taskId)!, kind: 'todo', progress: status ? undefined : 'in_progress' });
      }
      continue;
    }
    if (meta.botCollaboration || meta.botTaskCoordinationInput || meta.botTaskCoordination) continue;
    const changes = extractChanges(row);
    if (row.role === 'assistant') changes.push(...(suggestions?.get(row.id) ?? []));
    for (const change of changes) {
      const normalized = fingerprint(change.text);
      const todo = change.kind === 'todo';
      const id = JSON.stringify([todo ? sessionId : null, normalized]);
      const index = notes.findIndex(note => note.id === id ||
        (!todo && note.kind !== 'todo' && fingerprint(note.text) === normalized));
      if (index >= 0) {
        const prior = notes[index]!;
        if (todo && !prior.done) {
          if (change.done) notes.splice(index, 1);
          else notes[index] = { ...prior, progress: change.progress, clientId: row.clientId, messageId: row.id };
        }
      } else if (!change.done) {
        notes.push({ ...change, id, source: sessionId, clientId: row.clientId, messageId: row.id });
      }
    }
  }
  return { ...book, notes, chats: { ...book.chats, [sessionId]: { ...state, cursor } } };
}

export async function updateBook(key: string, mutate?: (book: ChatBook) => ChatBook): Promise<ChatBook> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('buddy-chat-library', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('books');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<ChatBook>((resolve, reject) => {
      const tx = database.transaction('books', mutate ? 'readwrite' : 'readonly');
      const store = tx.objectStore('books');
      const read = store.get(key);
      let result: ChatBook;
      tx.onabort = () => reject(tx.error ?? new Error('Notebook write interrupted'));
      tx.oncomplete = () => resolve(result);
      read.onsuccess = () => {
        try {
          result = read.result ?? emptyBook();
          if (mutate) {
            result = mutate(result);
            store.put(result, key);
          }
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    });
  } finally {
    database.close();
  }
}
