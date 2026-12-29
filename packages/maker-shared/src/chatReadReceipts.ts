import type { BotGroupMessageReaders } from './botGroupChat';

export const MAIN_READ_KEY = 'main';

export type OthersReadEntries = ReadonlyArray<{ thread_key: string; read_seq: string }>;

export const readReceiptKey = (threadRootId?: string | null): string => threadRootId ? threadRootId.toLowerCase() : MAIN_READ_KEY;

const sequence = (value: unknown): bigint | null => typeof value === 'string' && /^\d{1,30}$/.test(value) ? BigInt(value) : null;

export function othersReadMap(entries: OthersReadEntries | undefined): Map<string, bigint> | null {
  if (!entries) return null;
  const map = new Map<string, bigint>();
  for (const entry of entries) {
    const seq = sequence(entry?.read_seq);
    const key = typeof entry?.thread_key === 'string' ? entry.thread_key.toLowerCase() : null;
    if (key !== null && seq !== null && seq > (map.get(key) ?? -1n)) map.set(key, seq);
  }
  return map;
}

export function isReadByOthers(seq: string, threadRootId: string | null | undefined, positions: ReadonlyMap<string, bigint>): boolean {
  const value = sequence(seq);
  return value !== null && value <= (positions.get(readReceiptKey(threadRootId)) ?? 0n);
}

export interface ReadReceiptAdvance {
  readerId: string;
  conversationId: string;
  advances: Array<{ key: string; seq: bigint }>;
}

export function parseReadReceiptFrame(frame: unknown, selfActorId: string): ReadReceiptAdvance | null {
  const value = frame as { type?: unknown; kind?: unknown; scope?: unknown; actorId?: unknown; data?: unknown } | null;
  if (value?.type !== 'ephemeral' || value.kind !== 'receipt' || value.scope !== `actor:${selfActorId}`
    || typeof value.actorId !== 'string' || typeof value.data !== 'string') return null;
  let data: { conversationId?: unknown; threadRootId?: unknown; readSeq?: unknown };
  try { data = JSON.parse(value.data); } catch { return null; }
  if (!data || typeof data !== 'object' || typeof data.conversationId !== 'string' || !data.conversationId) return null;
  if (data.threadRootId !== null && data.threadRootId !== undefined && (typeof data.threadRootId !== 'string' || !data.threadRootId)) return null;
  const read = sequence(data.readSeq);
  if (read === null) return null;
  return { readerId: value.actorId, conversationId: data.conversationId, advances: [{ key: readReceiptKey(data.threadRootId as string | null | undefined), seq: read }] };
}

export function createOthersReadOverlay() {
  interface Layer { base: OthersReadEntries | undefined; added: Map<string, bigint>; unread: Map<string, { key: string; seq: bigint }>; at: number }
  const layers = new Map<string, Layer>();
  const layer = (room: string, base: OthersReadEntries | undefined): Layer => {
    const known = layers.get(room);
    if (known && known.base === base) return known;
    const fresh: Layer = { base, added: new Map(), unread: new Map(), at: Date.now() };
    layers.set(room, fresh);
    return fresh;
  };
  return {
    positions(room: string, base: OthersReadEntries | undefined, own: ReadonlyArray<{ seq: string; threadRootId?: string | null }> = []): Map<string, bigint> | null {
      const map = othersReadMap(base);
      if (!map) { layers.delete(room); return null; }
      const current = layer(room, base);
      for (const [key, seq] of current.added) if (seq > (map.get(key) ?? 0n)) map.set(key, seq);
      for (const message of own) {
        const seq = sequence(message.seq);
        const key = readReceiptKey(message.threadRootId);
        if (seq !== null && seq > (map.get(key) ?? 0n)) current.unread.set(`${key}:${seq}`, { key, seq });
      }
      return map;
    },
    advance(room: string, advances: ReadReceiptAdvance['advances']): boolean {
      const current = layers.get(room);
      if (!current) return false;
      for (const { key, seq } of advances) if (seq > (current.added.get(key) ?? 0n)) current.added.set(key, seq);
      const base = othersReadMap(current.base)!;
      const reached = (message: { key: string; seq: bigint }) => message.seq <= maxOf(base.get(message.key), current.added.get(message.key));
      let read = false;
      for (const [id, message] of current.unread) if (reached(message)) { current.unread.delete(id); read = true; }
      return read;
    },
    stale(room: string, olderThanMs: number): boolean {
      const current = layers.get(room);
      return !!current && current.unread.size > 0 && Date.now() - current.at >= olderThanMs;
    },
    forget(room: string) { layers.delete(room); },
    clear() { layers.clear(); },
  };
}

const maxOf = (a: bigint | undefined, b: bigint | undefined): bigint => (a ?? 0n) > (b ?? 0n) ? (a ?? 0n) : (b ?? 0n);

export interface MessageReadersReply {
  messageId: string; eligibleCount: number;
  readCount?: number; listed?: boolean;
  readers: Array<{ actorId: string; readAt: string | null }>;
  relevant?: {
    readers: Array<{ actorId: string; readAt: string | null }>;
    unread: Array<{ actorId: string }>;
    truncated?: boolean;
  };
}

export function projectMessageReaders(
  reply: MessageReadersReply,
  members: ReadonlyArray<{ id: string; kind: string; state: string }>,
  nameOf: (actorId: string) => string | null,
): BotGroupMessageReaders {
  const memberById = new Map(members.map(member => [member.id, member]));
  const projectReader = (actorId: string, readAt: string | null) => {
    const at = readAt === null ? NaN : Date.parse(readAt);
    return { actorId, name: nameOf(actorId), readAt: Number.isFinite(at) ? at : null, formerMember: memberById.get(actorId)?.state !== 'joined' };
  };
  const readers = reply.readers.map(({ actorId, readAt }) => projectReader(actorId, readAt));
  const listed = reply.listed !== false;
  let relevant: BotGroupMessageReaders['relevant'];
  if (!listed && reply.relevant) {
    const seen = new Set<string>();
    const relevantReaders = [];
    for (const entry of reply.relevant.readers) {
      if (seen.has(entry.actorId)) continue;
      seen.add(entry.actorId);
      relevantReaders.push(projectReader(entry.actorId, entry.readAt));
    }
    const relevantUnread = [];
    for (const entry of reply.relevant.unread) {
      if (seen.has(entry.actorId)) continue;
      seen.add(entry.actorId);
      relevantUnread.push(projectReader(entry.actorId, null));
    }
    relevant = {
      readers: relevantReaders,
      unread: relevantUnread,
      ...(reply.relevant.truncated === true ? { truncated: true } : {}),
    };
  }
  return {
    messageId: reply.messageId,
    eligibleCount: reply.eligibleCount,
    readCount: listed ? readers.length : Math.min(reply.readCount ?? 0, reply.eligibleCount),
    listed,
    readers: listed ? readers : [],
    ...(relevant ? { relevant } : {}),
  };
}
