/** Reading a companion's 1:1 room: the conversation layer every device can see. */
import type { CompanionTranscriptMessage, CompanionTranscriptPage } from '../../shared/companionCloud.js';
import { errorCode, type CompanionApi } from './types.js';

export interface CompanionRoomMessage {
  id: string;
  seq: string;
  authorId: string;
  author?: { kind?: string };
  origin?: string;
  deleted?: boolean;
  threadRootId?: string | null;
  createdAt: string;
  content?: Array<{ type?: string; text?: string; caption?: string; fallback?: string; mediaId?: string }>;
}

const PAGE = 100;

/**
 * Visible user/assistant text of a room message, with its files; null for system rows, threads
 * and deletions. Files appear as attachments, not as text.
 */
export function roomMessageView(message: CompanionRoomMessage, botActorId: string): CompanionTranscriptMessage | null {
  if (message.deleted || message.origin === 'system' || message.threadRootId) return null;
  const blocks = message.content ?? [];
  const attachments = blocks.flatMap(block => block.type === 'media' && typeof block.mediaId === 'string' && block.mediaId
    ? [{ mediaId: block.mediaId, name: (block.caption ?? '').trim() || '文件' }] : []);
  const text = blocks.map(block => block.type === 'text' ? block.text ?? ''
    : block.type === 'media' ? (block.mediaId ? '' : `[附件: ${block.caption ?? '文件'}]`) : block.fallback ?? '').filter(Boolean).join('\n').trim();
  const createdAt = Date.parse(message.createdAt);
  if ((!text && !attachments.length) || !Number.isFinite(createdAt)) return null;
  return { id: message.id, seq: message.seq, role: message.authorId === botActorId ? 'assistant' : 'user', text, createdAt,
    ...(attachments.length ? { attachments } : {}) };
}

export async function readRoomPage(api: CompanionApi, roomId: string, before?: string): Promise<CompanionRoomMessage[]> {
  const query = new URLSearchParams({ limit: String(PAGE) });
  if (before) query.set('before', before);
  const page = await api<CompanionRoomMessage[]>(`/conversations/${roomId}/messages?${query}`);
  return Array.isArray(page) ? page : [];
}

/** One page of the room for display, oldest first. */
export async function readTranscriptPage(api: CompanionApi, roomId: string, botActorId: string, before?: string): Promise<CompanionTranscriptPage> {
  const page = await readRoomPage(api, roomId, before);
  const messages = page.flatMap(message => roomMessageView(message, botActorId) ?? []).reverse();
  const oldest = page.reduce<string | undefined>((min, m) => min === undefined || BigInt(m.seq) < BigInt(min) ? m.seq : min, undefined);
  return { messages, ...(page.length === PAGE && oldest ? { nextBefore: oldest } : {}) };
}

/** Room pages read at most for the whole conversation (100 messages each). */
export const ROOM_HISTORY_MAX_PAGES = 500;

/** Message time first: history uploaded later (backfill, merges) arrives after newer messages. */
export function byMessageTime(a: CompanionTranscriptMessage, b: CompanionTranscriptMessage): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  const left = BigInt(a.seq); const right = BigInt(b.seq);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Every visible message of the room (bounded by `maxPages`), in message-time order. */
/**
 * The room's messages in message-time order. A view reads at most `ROOM_HISTORY_MAX_PAGES`
 * pages; `complete` (a take-over or a merge, which treat the result as the whole history) reads
 * to the very first page and fails rather than return part of it.
 */
export async function readAllRoomMessages(api: CompanionApi, roomId: string, botActorId: string,
  options: { complete?: boolean } = {}) {
  const collected: CompanionTranscriptMessage[] = [];
  let before: string | undefined;
  for (let page = 0; options.complete || page < ROOM_HISTORY_MAX_PAGES; page += 1) {
    const result = await readTranscriptPage(api, roomId, botActorId, before);
    collected.push(...result.messages);
    if (!result.nextBefore) break;
    // Paging must move to older messages; a cursor that does not would read forever.
    if (before !== undefined && BigInt(result.nextBefore) >= BigInt(before)) throw new Error('ROOM_HISTORY_STALLED');
    before = result.nextBefore;
  }
  return collected.sort(byMessageTime);
}

const TRANSCRIPT_PAGE = 100;

/**
 * One display page of the whole conversation in message-time order: the latest messages older
 * than `before` (a message time in ms). Messages sharing the page's oldest time stay together.
 */
export function transcriptPageOf(messages: readonly CompanionTranscriptMessage[], before?: number): CompanionTranscriptPage {
  let end = messages.length;
  if (before !== undefined) while (end > 0 && messages[end - 1]!.createdAt >= before) end -= 1;
  let start = Math.max(0, end - TRANSCRIPT_PAGE);
  while (start > 0 && messages[start - 1]!.createdAt === messages[start]!.createdAt) start -= 1;
  const page = messages.slice(start, end);
  return { messages: page, ...(start > 0 && page.length ? { nextBefore: String(page[0]!.createdAt) } : {}) };
}

/** Cache a recent full scan for older display pages in the same owner runtime. */
export function createCompanionTranscriptCache() {
  const entries = new Map<string, {
    started: number;
    pending: number;
    cached?: { order: number; at: number; messages: CompanionTranscriptMessage[] };
  }>();
  return {
    async read(roomId: string, before: string | undefined, load: () => Promise<CompanionTranscriptMessage[]>, authorize?: () => Promise<unknown>) {
      let entry = entries.get(roomId);
      let loading = false;
      try {
        const cached = entry?.cached;
        if (before && cached && Date.now() - cached.at < 5 * 60_000) {
          await authorize?.();
          const current = entries.get(roomId);
          if (current === entry && current?.cached) return transcriptPageOf(current.cached.messages, Number(before));
          entry = current;
        }
        if (!entry) {
          entry = { started: 0, pending: 0 };
          entries.set(roomId, entry);
        }
        const order = ++entry.started;
        entry.pending++;
        loading = true;
        const messages = await load();
        if (entries.get(roomId) === entry && order > (entry.cached?.order ?? 0)) {
          entry.cached = { order, at: Date.now(), messages };
        }
        return transcriptPageOf(messages, before ? Number(before) : undefined);
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (status === 403 || status === 404) entries.delete(roomId);
        throw error;
      } finally {
        if (loading && entry && --entry.pending === 0 && !entry.cached && entries.get(roomId) === entry) entries.delete(roomId);
      }
    },
    invalidate(roomId: string) { entries.delete(roomId); },
  };
}

export interface CompanionRoomSearchHit {
  teammateId: string; teammateName: string; messageId: string; role: 'user' | 'assistant'; text: string; createdAt: number;
}
export interface CompanionRoomSearchResult {
  hits: CompanionRoomSearchHit[];
  /** Rooms that could not be searched: the result does not cover them. */
  failed: Array<{ teammateId: string; teammateName: string; code: string }>;
  /** More may match than `hits` holds: narrow the search instead of reading this as everything. */
  incomplete: boolean;
}
export interface CompanionRoomSearchFilter { roles?: ReadonlyArray<'user' | 'assistant'>; fromMs?: number | null; toMs?: number | null }
const ROOM_SEARCH_QUERY_MAX = 200;
const ROOM_SEARCH_PAGE = 50;
/** What one search reads of a room; reaching it is reported as `incomplete`, never as "no more". */
const ROOM_SEARCH_PAGES = 10;
const ROOM_SEARCH_TIMEOUT_MS = 8_000;

/** Keyword search of companions' rooms (the server matches substrings); newest first. One slow room only costs itself. */
export async function searchCompanionRooms(api: CompanionApi, companions: Array<{ id: string; externalId: string; name: string; room: () => Promise<string> }>,
  query: string, filter: CompanionRoomSearchFilter = {}, timeoutMs = ROOM_SEARCH_TIMEOUT_MS): Promise<CompanionRoomSearchResult> {
  const result: CompanionRoomSearchResult = { hits: [], failed: [], incomplete: false };
  const keeps = (view: CompanionTranscriptMessage) => !!view.text && (!filter.roles || filter.roles.includes(view.role))
    && (filter.fromMs == null || view.createdAt >= filter.fromMs) && (filter.toMs == null || view.createdAt < filter.toMs);
  await Promise.all(companions.map(async companion => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    // The server cannot filter by role or time, and its order is arrival, not message time: history
    // uploaded later comes first. So "the newest matches" takes reading on, not just enough rows.
    const search = async () => {
      const roomId = await companion.room();
      let before: string | undefined;
      for (let pages = 0; !done; pages += 1) {
        if (pages === ROOM_SEARCH_PAGES) { result.incomplete = true; return; }
        const params = new URLSearchParams({ q: query.slice(0, ROOM_SEARCH_QUERY_MAX), limit: String(ROOM_SEARCH_PAGE) });
        if (before) params.set('before', before);
        const page = await api<CompanionRoomMessage[]>(`/conversations/${roomId}/search?${params}`);
        const rows = Array.isArray(page) ? page : [];
        for (const message of rows) {
          const view = roomMessageView(message, companion.id);
          if (!view || !keeps(view)) continue;
          result.hits.push({ teammateId: companion.externalId, teammateName: companion.name, messageId: view.id, role: view.role, text: view.text, createdAt: view.createdAt });
        }
        if (rows.length < ROOM_SEARCH_PAGE) return;
        before = rows.at(-1)!.seq;
      }
    };
    try {
      await Promise.race([search(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
      })]);
    } catch (error) {
      result.failed.push({ teammateId: companion.externalId, teammateName: companion.name, code: errorCode(error) });
    } finally { done = true; clearTimeout(timer); }
  }));
  result.hits.sort((a, b) => b.createdAt - a.createdAt);
  return result;
}
