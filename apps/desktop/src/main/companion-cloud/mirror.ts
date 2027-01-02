import { createHash } from 'node:crypto';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { messageSourceSenderFromMeta } from '@cindy/maker-shared/message-source';
import { imChannelDisplayName } from '../../shared/imMessageSource.js';
import { visibleMessageText } from '../localDb/conversationSearch.pure.js';
import type { CompanionCloudState } from './state.js';
import { chatRejection, errorCode, isTransientAttachmentFailure, withCompanionRequestGuard, type CompanionApi, type CompanionLog } from './types.js';

export interface CompanionMirrorRow {
  id: string;
  clientId: string;
  role: string;
  content: string;
  agentMeta: string | null;
  createdAt: number;
  samplingRuntimeId?: string | null;
}
export interface CompanionMirrorCursor { createdAt: number; id: string }

export const COMPANION_DIRECT_CLIENT_PREFIX = 'chat-direct:';
export const COMPANION_HISTORY_CLIENT_PREFIX = 'cloud-history:';
export const COMPANION_BACKFILL_LIMIT = 200;
const BACKFILL_SCAN = 1000;
const PAGE = 200;
const MAX_PAGES = 10;
const BATCH_MESSAGES = 50;
const BATCH_BYTES = 200_000;
const PART_CHARS = 30_000;
const PART_BYTES = 60_000;
const RESCAN_WINDOW_MS = 10 * 60_000;
const RESCAN_LIMIT = 200;
const RECENT_IDS = 400;
export const MIRROR_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

const parse = (raw: string | null): unknown => {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
};

function attachmentNames(content: unknown): string[] {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return [];
  const names: string[] = [];
  for (const [field, fallback] of [['images', '图片'], ['files', '文件']] as const) {
    const list = (content as Record<string, unknown>)[field];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
      const name = [record.originalName, record.name].find((value): value is string => typeof value === 'string' && !!value.trim());
      names.push((name ?? fallback).replace(/[\r\n]+/g, ' ').slice(0, 200));
    }
  }
  return names;
}

const HIDDEN_INPUT_KEYS = ['botTaskCoordination', 'autoResume'] as const;

const SCHEDULER_LABEL = '定时任务';

export function mirrorSourceLabel(meta: Record<string, unknown>): string | null {
  const sender = messageSourceSenderFromMeta(meta);
  const quote = (name: unknown) => (typeof name === 'string' && name.trim() ? `「${name.trim().slice(0, 80)}」` : '');
  if (sender?.kind === 'plugin') return `来自插件${quote(sender.name)}`;
  if (sender?.kind === 'session') return sender.botId ? `来自伙伴${quote(sender.botName)}` : `来自任务${quote(sender.title)}`;
  if (sender?.kind === 'shared-member') return `来自共享任务成员${quote(sender.name)}`;
  const origin = meta.origin && typeof meta.origin === 'object' ? meta.origin as Record<string, unknown> : null;
  if (origin?.kind === 'scheduler') return `来自${SCHEDULER_LABEL}`;
  if (origin?.kind === 'orca') return '来自协同任务';
  for (const key of ['imSource', 'hookSource'] as const) {
    const source = meta[key] && typeof meta[key] === 'object' ? meta[key] as Record<string, unknown> : null;
    if (source) return `来自${imChannelDisplayName(source.im) ?? '外部渠道'}`;
  }
  if (meta.sourceGroup) return '来自群聊';
  return null;
}

export interface CompanionMirrorAttachment {
  delivered?: boolean;
  id: string; name: string; category: 'image' | 'file'; mimeType: string; size: number; url: string | null; path: string | null;
}

export function mirrorAttachments(row: CompanionMirrorRow): CompanionMirrorAttachment[] {
  if (row.role !== 'user' || mirrorMessageText(row) === null) return [];
  const content = parse(row.content);
  if (!content || typeof content !== 'object' || Array.isArray(content)) return [];
  const record = content as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value : []).map(item => (item && typeof item === 'object' ? item as Record<string, unknown> : {}));
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const name = (item: Record<string, unknown>, fallback: string) =>
    ([item.originalName, item.name].find((value): value is string => typeof value === 'string' && !!value.trim()) ?? fallback).replace(/[\r\n]+/g, ' ').slice(0, 200);
  return [
    ...list(record.images).map((item, index) => ({ id: `${row.id}:image:${index}`, name: name(item, '图片'), category: 'image' as const,
      mimeType: text(item.mimeType) || 'image/png', size: typeof item.size === 'number' ? item.size : 0, url: text(item.url) || null, path: null })),
    ...list(record.files).map((item, index) => ({ id: `${row.id}:file:${index}`, name: name(item, '文件'), category: 'file' as const,
      mimeType: text(item.mimeType) || 'application/octet-stream', size: typeof item.size === 'number' ? item.size : 0, url: null, path: text(item.path) || null })),
  ].filter(attachment => attachment.url || attachment.path);
}

function samplingPending(row: CompanionMirrorRow): boolean {
  const meta = parse(row.agentMeta);
  return row.role === 'assistant' && !!meta && typeof meta === 'object'
    && !!(meta as Record<string, unknown>).samplingAttemptPending;
}

export function mirrorMessageText(row: CompanionMirrorRow, options: { placeholders?: boolean } = {}): string | null {
  if (row.role !== 'user' && row.role !== 'assistant') return null;
  if (samplingPending(row)) return null;
  if (row.clientId.startsWith(COMPANION_DIRECT_CLIENT_PREFIX) || row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) return null;
  const parsedMeta = parse(row.agentMeta);
  const meta = parsedMeta && typeof parsedMeta === 'object' ? parsedMeta as Record<string, unknown> : {};
  if (row.role === 'assistant' && (meta.botPrivateReply === true || meta.assistantPhase === 'commentary'
    || (meta.failedSamplingAttempt !== undefined && meta.failedSamplingAttempt !== null)
    || (meta.parentToolUseId ?? null) !== null || (meta.parent_tool_use_id ?? null) !== null
    || (typeof meta.parentUuid === 'string' && !!meta.parentUuid && isSubagentParentToolUseId(meta.parentUuid)))) return null;
  if (row.role === 'user' && HIDDEN_INPUT_KEYS.some(key => meta[key] !== undefined && meta[key] !== null && meta[key] !== false)) return null;
  if (row.role === 'user' && meta.autoReviewUserText && typeof meta.autoReviewUserText === 'object'
    && (meta.autoReviewUserText as { kind?: string }).kind !== 'agent-request') return null;
  const im = row.role === 'user' && meta.imSource && typeof meta.imSource === 'object' ? meta.imSource as Record<string, unknown> : null;
  const typed = typeof im?.userText === 'string' && im.userText.trim() ? im.userText.trim() : visibleMessageText(row.role, row.content);
  const label = row.role === 'user' ? mirrorSourceLabel(meta) : null;
  const text = label && typed ? `〔${label}〕\n${typed}` : typed;
  const names = row.role === 'user' ? attachmentNames(parse(row.content)) : [];
  const result = [text, ...names.map(name => `[附件: ${name}]`)].filter(Boolean).join('\n').trim();
  if (!result) return null;
  return options.placeholders === false ? text.trim() : result;
}

function isRestoredCloudCopy(row: CompanionMirrorRow): boolean {
  const [marker, sessionId, rowId, source, cloudId, ...rest] = row.clientId.split(':');
  return marker === 'restored' && !!sessionId && rowId === row.id
    && `${source}:` === COMPANION_HISTORY_CLIENT_PREFIX && !!cloudId && rest.length === 0;
}

function mirrorUploadText(text: string): string {
  return text.replaceAll('\0', '\uFFFD');
}

export function splitMirrorText(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest) {
    let size = Math.min(rest.length, PART_CHARS);
    while (size > 1 && Buffer.byteLength(JSON.stringify(rest.slice(0, size))) > PART_BYTES) size = Math.floor(size * 0.8);
    if (size > 1 && size < rest.length && /[\uD800-\uDBFF]/.test(rest[size - 1]!)) size -= 1;
    parts.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  return parts;
}

export function partialMirrorUploadTail(row: CompanionMirrorRow, uploaded: readonly { name: string }[]): string | null {
  if (row.role !== 'user' || !uploaded.length) return null;
  const names = attachmentNames(parse(row.content));
  if (uploaded.length >= names.length) return null;
  const available = mirrorAttachments(row).filter(file => file.size <= MIRROR_ATTACHMENT_MAX_BYTES);
  for (const { name } of uploaded) {
    const index = available.findIndex(file => mirrorUploadText(file.name).trim() === name);
    if (index < 0) return null;
    const [file] = available.splice(index, 1);
    const at = names.indexOf(file!.name);
    if (at < 0) return null;
    names.splice(at, 1);
  }
  const text = mirrorMessageText(row, { placeholders: false });
  if (text === null) return null;
  const body = [text, ...names.map(name => `[附件: ${name}]`)].filter(Boolean).join('\n');
  return splitMirrorText(mirrorUploadText(body)).at(-1)?.trim() ?? null;
}

export function mirrorUploadTextPieces(row: CompanionMirrorRow): string[] {
  const full = mirrorMessageText(row);
  if (full === null) return [];
  const pieces = new Set<string>();
  const addPieces = (text: string) => {
    for (const piece of splitMirrorText(mirrorUploadText(text))) {
      const trimmed = piece.trim();
      if (trimmed) pieces.add(trimmed);
    }
  };
  addPieces(full);
  const textOnly = mirrorMessageText(row, { placeholders: false }) ?? '';
  if (textOnly !== full) {
    if (textOnly) addPieces(textOnly);
    else pieces.add('');
  }
  return [...pieces];
}

interface ImportMessage {
  sourceId: string; authorId: string; createdAt: string; content: Array<{ type: string; text?: string; mediaId?: string; caption?: string }>;
}

export type CompanionMediaUpload = (roomId: string, source: string, attachments: CompanionMirrorAttachment[], authorId: string,
  assertCurrent?: () => void | Promise<void>) =>
  Promise<Array<{ type: string; mediaId?: string; caption?: string }>>;

class CompanionMirrorStopped extends Error {
  constructor() { super('COMPANION_MIRROR_STOPPED'); }
}

type MirrorGuard = () => Promise<void>;
const unguarded: MirrorGuard = async () => {};

export function createCompanionMirror(deps: {
  api: CompanionApi;
  state: CompanionCloudState;
  humanActorId: () => string;
  canonicalSession: (botId: string) => Promise<string | null>;
  rowsAfter: (sessionId: string, cursor: CompanionMirrorCursor, limit: number) => Promise<CompanionMirrorRow[]>;
  latestRows: (sessionId: string, limit: number) => Promise<CompanionMirrorRow[]>;
  uploadMedia?: CompanionMediaUpload;
  replyAttachments?: (botId: string, sessionId: string, row: CompanionMirrorRow, text: string, unavailable: (name: string) => void) => Promise<CompanionMirrorAttachment[]>;
  syncSince?: (botId: string) => number | undefined;
  sessionClearedAt?: (sessionId: string) => Promise<number | null>;
  log?: CompanionLog;
}) {
  async function ensureRoom(botId: string, actorId: string, name: string, assertWritable?: () => void, request = deps.api): Promise<string> {
    const known = deps.state.bot(botId);
    if (known?.actorId === actorId && known.roomId) {
      if (assertWritable && !/^[0-9a-f-]{1,64}$/i.test(known.roomId)) throw new Error('INVALID_ROOM_ID');
      return known.roomId;
    }
    const body = { kind: 'direct', name: name.trim().slice(0, 160) || '伙伴', participants: [actorId], sourceId: actorId };
    let room: { id: string };
    try {
      room = await withCompanionRequestGuard(
        assertWritable,
        () => request<{ id: string }>('/conversations', 'POST', { operationId: `companion-room:${actorId}`, ...body }),
      );
    } catch (error) {
      if (!chatRejection(error, 409, 'OPERATION_CONFLICT')) throw error;
      const suffix = createHash('sha256').update(body.name).digest('hex').slice(0, 12);
      room = await withCompanionRequestGuard(
        assertWritable,
        () => request<{ id: string }>('/conversations', 'POST', { operationId: `companion-room:${actorId}:${suffix}`, ...body }),
      );
    }
    if (assertWritable && (typeof room?.id !== 'string' || !/^[0-9a-f-]{1,64}$/i.test(room.id))) throw new Error('INVALID_ROOM_ID');
    assertWritable?.();
    deps.state.update(botId, actorId, entry => { entry.roomId = room.id; });
    return room.id;
  }

  const blocksCursor = (row: CompanionMirrorRow) => {
    if (!samplingPending(row)) return false;
    if (row.samplingRuntimeId === undefined) return true;
    const pending = (parse(row.agentMeta) as { samplingAttemptPending?: { runtimeId?: string } } | null)?.samplingAttemptPending;
    return typeof pending?.runtimeId === 'string' && pending.runtimeId === row.samplingRuntimeId;
  };

  const uploadable = (row: CompanionMirrorRow, since: number | undefined, clearedAt: number | null) =>
    !isRestoredCloudCopy(row) && !!mirrorMessageText(row) && (since === undefined || row.createdAt >= since)
      && (clearedAt === null || row.createdAt > clearedAt);

  function keepRecent(botId: string, actorId: string, sessionId: string, keep: Set<string>): void {
    const known = deps.state.bot(botId);
    if (!known || known.actorId !== actorId || known.mirror?.sessionId !== sessionId || !known.mirror.recent) return;
    const ids = known.mirror.recent;
    const recent = [...ids.filter(id => !keep.has(id)), ...ids.filter(id => keep.has(id))];
    if (recent.length === ids.length && recent.every((id, index) => id === ids[index])) return;
    deps.state.update(botId, actorId, entry => {
      if (entry.mirror?.sessionId !== sessionId || !entry.mirror.recent) return;
      entry.mirror = { ...entry.mirror, recent };
    });
  }

  async function importRows(botId: string, actorId: string, roomId: string, sessionId: string, rows: CompanionMirrorRow[], advance = true,
    guard: MirrorGuard = unguarded) {
    await guard();
    const parts: Array<{ message: ImportMessage; row: number; last: boolean; bytes: number }> = [];
    const pendingAt = rows.findIndex(blocksCursor);
    const safeCount = pendingAt < 0 ? rows.length : pendingAt;
    const recent = new Set(deps.state.bot(botId)?.mirror?.recent ?? []);
    const since = deps.syncSince?.(botId);
    const clearedAt = deps.sessionClearedAt ? await deps.sessionClearedAt(sessionId) : null;
    await guard();
    for (const [index, row] of rows.entries()) {
      if (recent.has(row.id) || !uploadable(row, since, clearedAt)) continue;
      const sourceId = `cindy:${sessionId}:${row.id}`;
      const authorId = row.role === 'user' ? deps.humanActorId() : actorId;
      const media: Array<{ type: string; mediaId?: string; caption?: string }> = [];
      const uploaded: string[] = [];
      await guard();
      const unavailable = new Set<string>();
      const replyFiles = row.role === 'assistant' && deps.uploadMedia && deps.replyAttachments
        ? await deps.replyAttachments(botId, sessionId, row, mirrorMessageText(row, { placeholders: false }) ?? '', name => unavailable.add(name)).catch((error: unknown) => {
          deps.log?.warn('Companion reply files could not be listed', { code: errorCode(error) });
          return [];
        }) : [];
      for (const file of deps.uploadMedia ? [...mirrorAttachments(row), ...replyFiles] : []) {
        if (file.size > MIRROR_ATTACHMENT_MAX_BYTES) continue;
        await guard();
        try {
          const attachment = { ...file, name: mirrorUploadText(file.name) };
          media.push(...await deps.uploadMedia!(roomId, sourceId, [attachment], authorId, ...(guard === unguarded ? [] : [guard])));
          uploaded.push(file.name);
        } catch (error) {
          if (error instanceof CompanionMirrorStopped || isTransientAttachmentFailure(error)) throw error;
          if (file.delivered) unavailable.add(file.name);
          deps.log?.warn('Companion attachment upload skipped; name only', { code: errorCode(error) });
        }
      }
      const names = attachmentNames(parse(row.content));
      for (const name of uploaded) { const at = names.indexOf(name); if (at >= 0) names.splice(at, 1); }
      const text = media.length
        ? [mirrorMessageText(row, { placeholders: false }) ?? '', ...names.map(name => `[附件: ${name}]`)].filter(Boolean).join('\n')
        : mirrorMessageText(row) ?? '';
      const body = [text, ...[...unavailable].map(name => '[附件未同步: ' + name + ']')].filter(Boolean).join('\n');
      const pieces = body ? splitMirrorText(mirrorUploadText(body)) : [''];
      pieces.forEach((piece, n) => {
        const last = n === pieces.length - 1;
        const message: ImportMessage = {
          sourceId: `${sourceId}${n ? `:p${n}` : ''}`.slice(0, 200),
          authorId,
          createdAt: new Date(row.createdAt).toISOString(),
          content: [...(piece ? [{ type: 'text', text: piece }] : []), ...(last ? media : [])],
        };
        parts.push({ message, row: index, last, bytes: Buffer.byteLength(JSON.stringify(message)) });
      });
    }
    const moveTo = (upTo: number) => {
      if (!advance) return;
      let index = Math.min(upTo, safeCount - 1);
      while (index >= 0 && rows[index]!.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)) index -= 1;
      if (index < 0) return;
      const row = rows[index]!;
      deps.state.update(botId, actorId, entry => {
        const current = entry.mirror?.sessionId === sessionId ? entry.mirror : undefined;
        if (current && (current.createdAt > row.createdAt || (current.createdAt === row.createdAt && current.id >= row.id))) return;
        entry.mirror = { sessionId, createdAt: row.createdAt, id: row.id, ...(current?.recent ? { recent: current.recent } : {}) };
      });
    };
    const remember = (ids: string[]) => {
      if (!ids.length) return;
      deps.state.update(botId, actorId, entry => {
        if (!entry.mirror || entry.mirror.sessionId !== sessionId) return;
        entry.mirror = { ...entry.mirror, recent: [...new Set([...(entry.mirror.recent ?? []), ...ids])].slice(-RECENT_IDS) };
      });
    };
    let start = 0;
    while (start < parts.length) {
      let end = start; let bytes = 0;
      while (end < parts.length && end - start < BATCH_MESSAGES && (end === start || bytes + parts[end]!.bytes <= BATCH_BYTES)) {
        bytes += parts[end]!.bytes; end += 1;
      }
      const batch = parts.slice(start, end).map(part => part.message);
      const operationId = `companion-import:${createHash('sha256').update(JSON.stringify(batch)).digest('hex').slice(0, 48)}`;
      await guard();
      try {
        await deps.api(`/conversations/${roomId}/import`, 'POST', { operationId, messages: batch });
      } catch (error) {
        if (chatRejection(error, 404, 'CONVERSATION_NOT_FOUND')) deps.state.update(botId, actorId, entry => { delete entry.roomId; });
        throw error;
      }
      const tail = parts[end - 1]!;
      const done = tail.last ? tail.row : tail.row - 1;
      if (done >= 0) moveTo(done);
      remember([...new Set(parts.slice(start, end).filter(part => part.last).map(part => rows[part.row]!.id))]);
      start = end;
    }
    if (rows.length) moveTo(rows.length - 1);
    return safeCount;
  }

  async function syncBot(botId: string, actorId: string, name: string, options: { drain?: boolean; allowed?: () => boolean | Promise<boolean> } = {}): Promise<void> {
    const allowed = options.allowed;
    const guard: MirrorGuard = allowed ? async () => { if (!await allowed()) throw new CompanionMirrorStopped(); } : unguarded;
    try {
      await mirrorBot(botId, actorId, name, options.drain === true, guard);
    } catch (error) {
      if (!(error instanceof CompanionMirrorStopped)) throw error;
    }
  }

  async function mirrorBot(botId: string, actorId: string, name: string, drain: boolean, guard: MirrorGuard): Promise<void> {
    await guard();
    const sessionId = await deps.canonicalSession(botId);
    if (!sessionId) return;
    await guard();
    const roomId = await ensureRoom(botId, actorId, name);
    await guard();
    const known = deps.state.bot(botId);
    const cursor = known?.actorId === actorId && known.mirror?.sessionId === sessionId ? known.mirror : null;
    if (!cursor) {
      const rows = (await deps.latestRows(sessionId, BACKFILL_SCAN)).reverse();
      await guard();
      const eligible = rows.flatMap((row, index) => mirrorMessageText(row) ? [index] : []);
      const from = eligible.length > COMPANION_BACKFILL_LIMIT ? eligible[eligible.length - COMPANION_BACKFILL_LIMIT]! : 0;
      deps.state.update(botId, actorId, entry => { entry.mirror = { sessionId, createdAt: 0, id: '' }; });
      const selected = rows.slice(from);
      if (selected.length) {
        const safeCount = await importRows(botId, actorId, roomId, sessionId, selected, true, guard);
        if (drain && safeCount < selected.length) throw new Error('COMPANION_STILL_CHANGING');
      }
      if (drain) await backfillBot(botId, actorId, roomId, sessionId, true, guard);
      return;
    }
    const recent = new Set(cursor.recent ?? []);
    const behind = (row: CompanionMirrorRow) => row.createdAt < cursor.createdAt || (row.createdAt === cursor.createdAt && row.id <= cursor.id);
    const since = deps.syncSince?.(botId);
    const clearedAt = deps.sessionClearedAt ? await deps.sessionClearedAt(sessionId) : null;
    await guard();
    const late = (await deps.rowsAfter(sessionId, { createdAt: cursor.createdAt - RESCAN_WINDOW_MS, id: '' }, RESCAN_LIMIT))
      .filter(row => behind(row) && uploadable(row, since, clearedAt));
    const missed = late.filter(row => !recent.has(row.id));
    if (missed.length) {
      keepRecent(botId, actorId, sessionId, new Set(late.map(row => row.id)));
      await importRows(botId, actorId, roomId, sessionId, missed, false, guard);
    }
    let after: CompanionMirrorCursor = { createdAt: cursor.createdAt, id: cursor.id };
    for (let page = 0; drain || page < MAX_PAGES;) {
      const rows = await deps.rowsAfter(sessionId, after, PAGE);
      if (!rows.length) break;
      if (rows.some(row => !row.clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX))) page += 1;
      const safeCount = await importRows(botId, actorId, roomId, sessionId, rows, true, guard);
      if (safeCount < rows.length) {
        if (drain) throw new Error('COMPANION_STILL_CHANGING');
        break;
      }
      after = rows[rows.length - 1]!;
      if (rows.length < PAGE) break;
    }
    await backfillBot(botId, actorId, roomId, sessionId, drain, guard);
  }

  async function backfillBot(botId: string, actorId: string, roomId: string, sessionId: string, drain: boolean, guard: MirrorGuard) {
    const entry = deps.state.bot(botId);
    const mirror = entry?.mirror;
    if (!mirror || mirror.sessionId !== sessionId) return;
    const progress = entry?.backfill?.sessionId === sessionId ? entry.backfill : { sessionId, createdAt: 0, id: '' };
    if (progress.done) return;
    const behindMirror = (row: CompanionMirrorRow) => row.createdAt < mirror.createdAt || (row.createdAt === mirror.createdAt && row.id <= mirror.id);
    let after: CompanionMirrorCursor = { createdAt: progress.createdAt, id: progress.id };
    for (let page = 0; drain || page < MAX_PAGES; page += 1) {
      const fetched = await deps.rowsAfter(sessionId, after, PAGE);
      const rows = fetched.filter(behindMirror);
      const recent = new Set(deps.state.bot(botId)?.mirror?.recent ?? []);
      const pending = rows.filter(row => !recent.has(row.id));
      if (pending.length) await importRows(botId, actorId, roomId, sessionId, pending, false, guard);
      const pendingAt = rows.findIndex(blocksCursor);
      const safeCount = pendingAt < 0 ? rows.length : pendingAt;
      if (safeCount) after = rows[safeCount - 1]!;
      const done = pendingAt < 0 && (rows.length < fetched.length || fetched.length < PAGE);
      deps.state.update(botId, actorId, next => { next.backfill = { sessionId, createdAt: after.createdAt, id: after.id, ...(done ? { done: true } : {}) }; });
      if (pendingAt >= 0) {
        if (drain) throw new Error('COMPANION_STILL_CHANGING');
        return;
      }
      if (done) return;
    }
  }

  async function hasUnsent(botId: string, actorId: string): Promise<boolean> {
    const sessionId = await deps.canonicalSession(botId);
    if (!sessionId) return false;
    const known = deps.state.bot(botId);
    const mirrored = known?.actorId === actorId && known.mirror?.sessionId === sessionId ? known.mirror : undefined;
    const cursor: CompanionMirrorCursor = mirrored ?? { createdAt: 0, id: '' };
    const recent = new Set(mirrored?.recent);
    const since = deps.syncSince?.(botId);
    const clearedAt = deps.sessionClearedAt ? await deps.sessionClearedAt(sessionId) : null;
    const unsent = (row: CompanionMirrorRow) => !recent.has(row.id) && uploadable(row, since, clearedAt);
    const late = await deps.rowsAfter(sessionId, { createdAt: cursor.createdAt - RESCAN_WINDOW_MS, id: '' }, RESCAN_LIMIT);
    if (late.some(unsent)) return true;
    let after = cursor;
    for (;;) {
      const rows = await deps.rowsAfter(sessionId, after, PAGE);
      if (rows.some(row => blocksCursor(row) || unsent(row))) return true;
      if (rows.length < PAGE) return false;
      after = rows[rows.length - 1]!;
    }
  }

  return { ensureRoom, syncBot, hasUnsent };
}
