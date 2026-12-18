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

export type RoomMessageReadResult =
  | { status: 'found'; message: CompanionRoomMessage }
  | { status: 'missing' }
  | { status: 'gone' };

export async function readRoomMessage(api: CompanionApi, roomId: string, messageId: string): Promise<RoomMessageReadResult> {
  try {
    const message = await api<CompanionRoomMessage>(`/conversations/${roomId}/messages/${encodeURIComponent(messageId)}`);
    if (message && typeof message === 'object' && !Array.isArray(message) && message.id === messageId) {
      return { status: 'found', message };
    }
    return { status: 'missing' };
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 410) return { status: 'gone' };
    if (status === 404) return { status: 'missing' };
    throw error;
  }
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
  truncated: boolean;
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
  const since = options.sinceCreatedAt;
  const minCreatedAt = since === undefined ? options.minCreatedAt : undefined;
  const collected: CompanionTranscriptMessage[] = [];
  let before: string | undefined;
  let oldestCreatedAt = Number.POSITIVE_INFINITY;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await readTranscriptPage(api, roomId, botActorId, before);
    for (const message of result.messages) {
      if (message.createdAt < oldestCreatedAt) oldestCreatedAt = message.createdAt;
      if (since !== undefined && message.createdAt < since) continue;
      collected.push(message);
    }
    if (before !== undefined && result.nextBefore && BigInt(result.nextBefore) >= BigInt(before)) throw new Error('ROOM_HISTORY_STALLED');
    before = result.nextBefore;
    if (!before) break;
    if (collected.length >= maxMessages && (minCreatedAt === undefined || oldestCreatedAt < minCreatedAt)) break;
  }
  collected.sort(byMessageTime);
  const hasMoreOlder = before !== undefined;
  return { messages: collected, hasMoreOlder, truncated: hasMoreOlder };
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

export interface CompanionRoomSearchHit {
  teammateId: string; teammateName: string; messageId: string; role: 'user' | 'assistant'; text: string; createdAt: number;
  attachments?: CompanionTranscriptMessage['attachments'];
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

export async function searchCompanionRooms(
  api: CompanionApi,
  companions: Array<{
    id: string;
    externalId: string;
    name: string;
    room: () => Promise<string>;
    clearedAt?: () => Promise<number | null>;
  }>,
  query: string,
  filter: CompanionRoomSearchFilter = {},
  options: RoomScanOptions = {},
): Promise<CompanionRoomSearchResult> {
  const result: CompanionRoomSearchResult = { hits: [], failed: [], incomplete: false };
  const keeps = (view: CompanionTranscriptMessage) => !!view.text && (!filter.roles || filter.roles.includes(view.role))
    && (filter.fromMs == null || view.createdAt >= filter.fromMs) && (filter.toMs == null || view.createdAt < filter.toMs);
  await Promise.all(companions.map(async companion => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const hits: CompanionRoomSearchHit[] = [];
    let clearedAt: number | null | undefined = companion.clearedAt ? undefined : null;
    let clearedAtPromise: Promise<void> | undefined;
    let hitLimit = false;
    const search = async () => {
      const roomId = await companion.room();
      if (done) return;
      let before: string | undefined;
      for (let pages = 0; !done; pages += 1) {
        if (pages === ROOM_SEARCH_PAGES) { hitLimit = true; break; }
        const params = new URLSearchParams({ q: query.slice(0, ROOM_SEARCH_QUERY_MAX), limit: String(ROOM_SEARCH_PAGE) });
        if (before) params.set('before', before);
        const page = await api<CompanionRoomMessage[]>(`/conversations/${roomId}/search?${params}`);
        if (done) return;
        const rows = Array.isArray(page) ? page : [];
        for (const message of rows) {
          const view = roomMessageView(message, companion.id);
          if (!view || !keeps(view)) continue;
          hits.push({
            teammateId: companion.externalId, teammateName: companion.name, messageId: view.id, role: view.role, text: view.text, createdAt: view.createdAt,
            ...(view.attachments ? { attachments: view.attachments } : {}),
          });
          if (!clearedAtPromise && companion.clearedAt) {
            clearedAtPromise = companion.clearedAt().then(boundary => { clearedAt = boundary; });
            void clearedAtPromise.catch(() => {});
          }
        }
        if (rows.length < ROOM_SEARCH_PAGE) break;
        before = rows.at(-1)!.seq;
      }
    };
    try {
      await Promise.race([search().finally(() => clearedAtPromise), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RoomScanFailure('TIMEOUT')), options.timeoutMs ?? ROOM_SEARCH_TIMEOUT_MS);
      })]);
      if (hitLimit) result.incomplete = true;
    } catch (error) {
      if (error instanceof RoomScanFailure) options.reportFailure?.('search', error.code);
      result.failed.push({ teammateId: companion.externalId, teammateName: companion.name, code: errorCode(error) });
    } finally { done = true; clearTimeout(timer); }
    if (clearedAt === undefined) return;
    for (const hit of hits) {
      if (clearedAt === null || hit.createdAt > clearedAt) result.hits.push(hit);
    }
  }));
  result.hits.sort((a, b) => b.createdAt - a.createdAt);
  return result;
}

export const ROOM_HISTORY_READ_MAX_PAGES = 50;
export const ROOM_HISTORY_READ_TIMEOUT_MS = 8_000;

export type CompanionRoomHistoryResult = {
  messages: CompanionTranscriptMessage[];
  incomplete: boolean;
} & (
  | { failed: null; snapshotBefore: string }
  | { failed: { teammateId: string; teammateName: string; code: string } }
);

export async function readCompanionRoomHistory(
  api: CompanionApi,
  companion: {
    id: string;
    externalId: string;
    name: string;
    room: () => Promise<string>;
    clearedAt?: () => Promise<number | null>;
  },
  options: RoomScanOptions & { maxPages?: number; before?: string } = {},
): Promise<CompanionRoomHistoryResult> {
  const maxPages = options.maxPages ?? ROOM_HISTORY_READ_MAX_PAGES;
  const timeoutMs = options.timeoutMs ?? ROOM_HISTORY_READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const collected: CompanionTranscriptMessage[] = [];
  let incomplete = false;
  let snapshotBefore = options.before;
  let clearedAt: number | null | undefined = companion.clearedAt ? undefined : null;
  let clearedAtPromise: Promise<void> | undefined;
  const ensureClearedAt = () => {
    if (clearedAtPromise || !companion.clearedAt) return;
    clearedAtPromise = companion.clearedAt().then(boundary => { clearedAt = boundary; });
    void clearedAtPromise.catch(() => {});
  };
  const read = async () => {
    let before = options.before;
    if (before === '0') return;
    const roomId = await companion.room();
    for (let page = 0; !done; page += 1) {
      if (page === maxPages) {
        incomplete = true;
        break;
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
        if (message) {
          collected.push(message);
          ensureClearedAt();
        }
      }
      if (before !== undefined && newest !== undefined && newest >= BigInt(before)) throw new RoomScanFailure('ROOM_HISTORY_STALLED');
      snapshotBefore ??= newest === undefined ? '0' : String(newest + 1n);
      if (rows.length < PAGE || oldest === undefined) break;
      before = String(oldest);
    }
    if (clearedAtPromise) await clearedAtPromise;
  };
  try {
    await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RoomScanFailure('TIMEOUT')), timeoutMs);
      }),
    ]);
    const visible = clearedAt === null || clearedAt === undefined
      ? collected
      : collected.filter(message => message.createdAt > clearedAt!);
    visible.sort(byMessageTime);
    return { messages: visible, incomplete, failed: null, snapshotBefore: snapshotBefore ?? '0' };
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
