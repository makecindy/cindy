import type { CompanionTranscriptMessage, CompanionTranscriptPage } from '../../shared/companionCloud.js';
import { errorCode, type CompanionApi, type CompanionLog } from './types.js';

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

export async function readTranscriptPage(api: CompanionApi, roomId: string, botActorId: string, before?: string): Promise<CompanionTranscriptPage> {
  const page = await readRoomPage(api, roomId, before);
  const messages = page.flatMap(message => roomMessageView(message, botActorId) ?? []).sort(byMessageTime);
  const oldest = page.reduce<string | undefined>((min, m) => min === undefined || BigInt(m.seq) < BigInt(min) ? m.seq : min, undefined);
  return { messages, ...(page.length === PAGE && oldest ? { nextBefore: oldest } : {}) };
}

export const ROOM_HISTORY_MAX_PAGES = 500;
export const RECENT_ROOM_DEFAULT_MAX_PAGES = 10;

export interface RecentRoomMessagesOptions {
  maxMessages: number;
  minCreatedAt?: number;
  sinceCreatedAt?: number;
  maxPages?: number;
}

export interface RecentRoomMessagesResult {
  messages: CompanionTranscriptMessage[];
  hasMoreOlder: boolean;
}

export function byMessageTime(a: CompanionTranscriptMessage, b: CompanionTranscriptMessage): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  const left = BigInt(a.seq); const right = BigInt(b.seq);
  return left < right ? -1 : left > right ? 1 : 0;
}

export async function readRecentRoomMessages(
  api: CompanionApi,
  roomId: string,
  botActorId: string,
  options: RecentRoomMessagesOptions,
): Promise<RecentRoomMessagesResult> {
  const maxPages = Math.max(1, options.maxPages ?? RECENT_ROOM_DEFAULT_MAX_PAGES);
  const maxMessages = Math.max(1, options.maxMessages);
  const collected: CompanionTranscriptMessage[] = [];
  let before: string | undefined;
  let hasMoreOlder = false;
  let oldestCreatedAt = Number.POSITIVE_INFINITY;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await readTranscriptPage(api, roomId, botActorId, before);
    for (const message of result.messages) {
      if (message.createdAt < oldestCreatedAt) oldestCreatedAt = message.createdAt;
      if (options.sinceCreatedAt !== undefined && message.createdAt < options.sinceCreatedAt) continue;
      collected.push(message);
    }
    if (!result.nextBefore) {
      hasMoreOlder = false;
      break;
    }
    if (before !== undefined && BigInt(result.nextBefore) >= BigInt(before)) throw new Error('ROOM_HISTORY_STALLED');
    before = result.nextBefore;
    if (options.sinceCreatedAt !== undefined) {
      if (
        collected.length >= maxMessages
        || (result.messages.length > 0 && oldestCreatedAt < options.sinceCreatedAt)
      ) {
        hasMoreOlder = true;
        break;
      }
    } else if (
      collected.length >= maxMessages
      && (options.minCreatedAt === undefined || oldestCreatedAt < options.minCreatedAt)
    ) {
      hasMoreOlder = true;
      break;
    }
    if (page === maxPages - 1) {
      hasMoreOlder = true;
    }
  }
  collected.sort(byMessageTime);
  return { messages: collected, hasMoreOlder };
}

export async function readAllRoomMessages(api: CompanionApi, roomId: string, botActorId: string,
  options: { complete?: boolean } = {}) {
  const collected: CompanionTranscriptMessage[] = [];
  let before: string | undefined;
  for (let page = 0; options.complete || page < ROOM_HISTORY_MAX_PAGES; page += 1) {
    const result = await readTranscriptPage(api, roomId, botActorId, before);
    collected.push(...result.messages);
    if (!result.nextBefore) break;
    if (before !== undefined && BigInt(result.nextBefore) >= BigInt(before)) throw new Error('ROOM_HISTORY_STALLED');
    before = result.nextBefore;
  }
  return collected.sort(byMessageTime);
}

const TRANSCRIPT_PAGE = 100;

export function transcriptPageOf(messages: readonly CompanionTranscriptMessage[], before?: number): CompanionTranscriptPage {
  let end = messages.length;
  if (before !== undefined) while (end > 0 && messages[end - 1]!.createdAt >= before) end -= 1;
  let start = Math.max(0, end - TRANSCRIPT_PAGE);
  while (start > 0 && messages[start - 1]!.createdAt === messages[start]!.createdAt) start -= 1;
  const page = messages.slice(start, end);
  return { messages: page, ...(start > 0 && page.length ? { nextBefore: String(page[0]!.createdAt) } : {}) };
}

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
  failed: Array<{ teammateId: string; teammateName: string; code: string }>;
  incomplete: boolean;
}
export interface CompanionRoomSearchFilter { roles?: ReadonlyArray<'user' | 'assistant'>; fromMs?: number | null; toMs?: number | null }
const ROOM_SEARCH_QUERY_MAX = 200;
const ROOM_SEARCH_PAGE = 50;
const ROOM_SEARCH_PAGES = 10;
const ROOM_SEARCH_TIMEOUT_MS = 8_000;
const ROOM_SCAN_WARNING_INTERVAL_MS = 60_000;

type RoomScanFailureCode = 'TIMEOUT' | 'ROOM_HISTORY_STALLED';
type RoomScanFailureReporter = (operation: 'search' | 'read', code: RoomScanFailureCode) => void;

class RoomScanFailure extends Error {
  constructor(readonly code: RoomScanFailureCode) {
    super(code);
  }
}

export function createRoomScanFailureReporter(log: CompanionLog | undefined): RoomScanFailureReporter {
  const lastWarning = new Map<string, number>();
  return (operation, code) => {
    if (!log) return;
    const key = `${operation}:${code}`;
    const now = Date.now();
    const last = lastWarning.get(key);
    if (last !== undefined && now - last < ROOM_SCAN_WARNING_INTERVAL_MS) return;
    lastWarning.set(key, now);
    log.warn('Companion room scan failed', { operation, code });
  };
}

interface RoomScanOptions {
  timeoutMs?: number;
  reportFailure?: RoomScanFailureReporter;
}

export async function searchCompanionRooms(api: CompanionApi, companions: Array<{ id: string; externalId: string; name: string; room: () => Promise<string> }>,
  query: string, filter: CompanionRoomSearchFilter = {}, options: RoomScanOptions = {}): Promise<CompanionRoomSearchResult> {
  const result: CompanionRoomSearchResult = { hits: [], failed: [], incomplete: false };
  const keeps = (view: CompanionTranscriptMessage) => !!view.text && (!filter.roles || filter.roles.includes(view.role))
    && (filter.fromMs == null || view.createdAt >= filter.fromMs) && (filter.toMs == null || view.createdAt < filter.toMs);
  await Promise.all(companions.map(async companion => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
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
        timer = setTimeout(() => reject(new RoomScanFailure('TIMEOUT')), options.timeoutMs ?? ROOM_SEARCH_TIMEOUT_MS);
      })]);
    } catch (error) {
      if (error instanceof RoomScanFailure) options.reportFailure?.('search', error.code);
      result.failed.push({ teammateId: companion.externalId, teammateName: companion.name, code: errorCode(error) });
    } finally { done = true; clearTimeout(timer); }
  }));
  result.hits.sort((a, b) => b.createdAt - a.createdAt);
  return result;
}

export const ROOM_HISTORY_READ_MAX_PAGES = 50;
const ROOM_HISTORY_READ_TIMEOUT_MS = 8_000;

export type CompanionRoomHistoryResult = {
  messages: CompanionTranscriptMessage[];
  incomplete: boolean;
} & (
  | { failed: null; snapshotBefore: string }
  | { failed: { teammateId: string; teammateName: string; code: string } }
);

export async function readCompanionRoomHistory(
  api: CompanionApi,
  companion: { id: string; externalId: string; name: string; room: () => Promise<string> },
  options: RoomScanOptions & { maxPages?: number; before?: string } = {},
): Promise<CompanionRoomHistoryResult> {
  const maxPages = options.maxPages ?? ROOM_HISTORY_READ_MAX_PAGES;
  const timeoutMs = options.timeoutMs ?? ROOM_HISTORY_READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const collected: CompanionTranscriptMessage[] = [];
  let incomplete = false;
  let snapshotBefore = options.before;
  const read = async () => {
    let before = options.before;
    if (before === '0') return;
    const roomId = await companion.room();
    for (let page = 0; !done; page += 1) {
      if (page === maxPages) {
        incomplete = true;
        return;
      }
      const rows = await readRoomPage(api, roomId, before);
      if (done) return;
      let oldest: bigint | undefined;
      let newest: bigint | undefined;
      for (const row of rows) {
        const seq = BigInt(row.seq);
        if (oldest === undefined || seq < oldest) oldest = seq;
        if (newest === undefined || seq > newest) newest = seq;
        const message = roomMessageView(row, companion.id);
        if (message) collected.push(message);
      }
      if (before !== undefined && newest !== undefined && newest >= BigInt(before)) throw new RoomScanFailure('ROOM_HISTORY_STALLED');
      snapshotBefore ??= newest === undefined ? '0' : String(newest + 1n);
      if (rows.length < PAGE || oldest === undefined) return;
      before = String(oldest);
    }
  };
  try {
    await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RoomScanFailure('TIMEOUT')), timeoutMs);
      }),
    ]);
    collected.sort(byMessageTime);
    return { messages: collected, incomplete, failed: null, snapshotBefore: snapshotBefore ?? '0' };
  } catch (error) {
    if (error instanceof RoomScanFailure) options.reportFailure?.('read', error.code);
    return {
      messages: [],
      incomplete: false,
      failed: { teammateId: companion.externalId, teammateName: companion.name, code: errorCode(error) },
    };
  } finally {
    done = true;
    clearTimeout(timer);
  }
}
