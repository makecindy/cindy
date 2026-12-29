import { z } from 'zod';
import { parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '@cindy/device-link';
import { projectMessageReaders } from '@cindy/maker-shared/chat-read-receipts';
import { describeBotGroupThreadRootFallback, extractBotGroupThreadCodeRefsFromMessages } from '@cindy/maker-shared/botGroupPresentation';
import type {
  BotGroupExecutionFailureView, BotGroupMessageReaders, BotGroupMessageView, BotGroupThreadSummary, BotGroupThreadUnread, ChatServerApi,
} from '@cindy/maker-shared/botGroupChat';
import { chatId as id, isGroupRoom, readChatMessages, readChatSnapshot, type ChatRequest, type Member, type Message } from './chatServerGroupCore.js';
import { threadPreviewText } from './chatServerThreads.js';
import { ChatResponseError, rateLimitDeadline } from './chatServerErrors.js';

type Check = () => void;
type Reply<K extends keyof ChatServerApi> = Omit<Extract<Awaited<ReturnType<NonNullable<ChatServerApi[K]>>>, { ok: true }>, 'ok'>;
type Reactor = Reply<'reactors'>['reactors'][number];
type ReactorSnapshot = { room: unknown; members?: Member[] };
type MemberName = (member: Member, members: Member[]) => string;

export const THREAD_LIST_RATE_LIMIT_FALLBACK_MS = 15_000;
export const MESSAGE_READERS_TTL_MS = 60_000;
export const MESSAGE_READERS_CACHE_LIMIT = 200;
export const THREAD_FAILURES_TTL_MS = 30_000;
export const THREAD_FAILURES_CACHE_LIMIT = 128;
export const REACTOR_PAGE_SIZE = 100;

export const threadInput = z.object({
  groupId: id, rootId: id, before: z.number().int().positive().optional(), sourceMessageIds: z.array(id).optional(),
  markRead: z.boolean().optional(), cacheOnly: z.boolean().optional(),
});

export async function readThreadOutsideHistory(api: ChatRequest, room: string, rootId: string, query: URLSearchParams, selfId: string) {
  const snapshot = await readChatSnapshot(api, room);
  if (snapshot.room.id !== room || !isGroupRoom(snapshot.room)) throw new Error('NOT_A_GROUP');
  if ((snapshot.room.state && snapshot.room.state !== 'joined') || snapshot.members.some(m => m.id === selfId && m.state !== 'joined')) {
    throw new ChatResponseError('NOT_MEMBER', 403);
  }
  const [root, page] = await Promise.all([
    api<Message>(`/conversations/${room}/messages/${rootId}`),
    readChatMessages(api, room, query),
  ]);
  if (root?.id !== rootId || !/^\d+$/.test(root.seq) || !Array.isArray(page)
    || page.some(reply => reply.threadRootId !== rootId || !/^\d+$/.test(reply.seq))) throw new Error('CHAT_RESPONSE_INVALID');
  return { snapshot, root, page };
}

export const listThreadsInput = z.object({
  groupId: id,
  scope: z.enum(['mine', 'all']).optional(),
  before: z.string().regex(/^\d{1,30}$/).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  query: z.string().trim().max(200).optional(),
}).strict();
export const reactorsInput = z.object({ groupId: id, messageId: id, emoji: z.string().min(1).max(128) }).strict();
export const readersInput = z.object({ groupId: id, messageId: id }).strict();
export const inviteTokenValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const inviteExpiry = z.string().refine(value => Number.isFinite(Date.parse(value))).nullable();
export const inviteFields = { expiresAt: inviteExpiry, reusable: z.boolean().optional() };
export const validInvite = (value: { expiresAt: string | null; reusable?: boolean }) => value.expiresAt !== null || value.reusable === true;
const pendingRequestSummary = z.object({
  id: z.string().min(1),
  status: z.literal('pending'),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
  expiresAt: inviteExpiry,
});
const previewJoinFields = {
  joinScope: z.enum(['any', 'org_only']).optional(),
  joinVerification: z.enum(['open', 'external_approval', 'approval_required', 'closed']).optional(),
  requiresApproval: z.boolean().optional(),
  orgName: z.string().nullable().optional(),
  externalNotice: z.boolean().optional(),
  pendingRequest: pendingRequestSummary.nullable().optional(),
};
const tokenPreview = z.object({ groupId: id, name: z.string(), inviterName: z.string(), ...inviteFields, joined: z.boolean(), ...previewJoinFields }).refine(validInvite);
const addressPreview = z.object({ groupId: id, name: z.string(), joined: z.boolean(), ...previewJoinFields });
const readersReply = z.object({
  messageId: id, eligibleCount: z.number().int().min(0),
  readCount: z.number().int().min(0).optional(), listed: z.boolean().optional(),
  readers: z.array(z.object({ actorId: id, readAt: z.string().nullable() })),
  relevant: z.object({
    readers: z.array(z.object({ actorId: id, readAt: z.string().nullable() })),
    unread: z.array(z.object({ actorId: id })),
    truncated: z.boolean().optional(),
  }).optional(),
});
const reactorRows = z.array(z.object({ actor_id: id }).passthrough());

export function inviteResponse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('CHAT_RESPONSE_INVALID');
  return parsed.data;
}

export function threadReadAdvance(reads: ReadonlyMap<string, bigint>, root: Pick<Message, 'id' | 'seq'>, newestFirst: readonly Pick<Message, 'seq'>[]) {
  const before = reads.get(root.id) ?? 0n;
  const newest = newestFirst.reduce((max, m) => BigInt(m.seq) > max ? BigInt(m.seq) : max, BigInt(root.seq));
  return { before, newest, advanced: newest > before };
}

export interface ServerThreadRow {
  replyCount: number;
  lastReplySeq: string;
  lastReplyAt: string;
  following?: boolean;
  participated?: boolean;
  mentionedMe?: boolean;
  unread?: { count: number; mentioned: boolean; latestSeq?: string | null };
  root: Message | null;
  latestReply: Message | null;
  lastMention?: Message | null;
  recentResponders?: Array<{ id: string; authorId: string; authorName: string }>;
  codeRefUrls?: string[];
}

export interface ThreadRowProjector {
  messageView(message: Message, members: Member[]): Pick<BotGroupMessageView, 'authorName' | 'authorBotId' | 'createdAt'>;
  memberName: MemberName;
  localBotId(actorId: string): string | undefined;
  mediaNames(message: Message): string;
}

export function projectThreadRows(rows: readonly ServerThreadRow[], members: Member[], p: ThreadRowProjector): BotGroupThreadSummary[] {
  const projected: BotGroupThreadSummary[] = [];
  for (const row of rows) {
    const root = row.root;
    if (!root || root.deleted) continue;
    const rootView = p.messageView(root, members);
    const rootPlainText = root.title?.trim() || threadPreviewText(root);
    const rootFallback = !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
    const rootCreatedAt = Date.parse(root.createdAt);
    const latestReply = row.latestReply;
    const latestView = latestReply ? p.messageView(latestReply, members) : null;
    const lastReply = latestReply && latestView
      ? { authorName: latestView.authorName, text: threadPreviewText(latestReply) || p.mediaNames(latestReply), createdAt: latestView.createdAt }
      : null;
    const mention = row.lastMention;
    const mentionView = mention ? p.messageView(mention, members) : null;
    const lastMention = mention && mentionView
      ? { messageId: mention.id, authorName: mentionView.authorName, text: threadPreviewText(mention) || p.mediaNames(mention), createdAt: mentionView.createdAt }
      : null;
    const unreadCount = Math.max(0, Number(row.unread?.count ?? 0));
    const unreadLatest = unreadCount > 0 && row.unread?.latestSeq ? Number(row.unread.latestSeq) : undefined;
    const unread: BotGroupThreadUnread = {
      count: unreadCount,
      mentioned: row.unread?.mentioned === true,
      ...(unreadLatest !== undefined && Number.isFinite(unreadLatest) ? { latest: unreadLatest } : {}),
    };
    const responders = row.recentResponders?.length
      ? row.recentResponders.map(r => {
          const member = members.find(m => m.id === r.authorId);
          return {
            id: r.id,
            authorBotId: p.localBotId(r.authorId) ?? r.authorId,
            authorName: member ? p.memberName(member, members) : r.authorName,
          };
        })
      : latestReply && latestView
        ? [{ id: latestReply.id, authorBotId: latestView.authorBotId, authorName: latestView.authorName }]
        : [];
    const refs = extractBotGroupThreadCodeRefsFromMessages([
      ...(latestReply ? [latestReply] : []),
      ...(row.codeRefUrls ?? []).map(url => ({ content: [{ type: 'text', text: url }] })),
      ...(root.origin !== 'system' ? [root] : []),
    ]);
    projected.push({
      rootId: root.id,
      ...(root.locked ? { locked: true } : {}),
      rootAuthorName: rootView.authorName,
      rootAuthorBotId: rootView.authorBotId,
      rootText: rootPlainText || rootFallback?.text || '',
      ...(rootFallback?.kind ? { rootKind: rootFallback.kind } : {}),
      ...(Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
      replyCount: Math.max(0, Number(row.replyCount ?? 0)),
      unread,
      following: row.following === true,
      ...(row.participated ? { participated: true } : {}),
      ...(row.mentionedMe ? { mentionedMe: true } : {}),
      ...(lastMention ? { lastMention } : {}),
      ...(responders.length ? { responders } : {}),
      ...(refs.length ? { refs } : {}),
      ...(row.lastReplySeq ? { lastReplySeq: String(row.lastReplySeq) } : {}),
      lastReply,
    });
  }
  return projected;
}

export interface ThreadListPorts extends ThreadRowProjector {
  room(groupId: string): Promise<string>;
  supported(): boolean;
  knownMembers(room: string): Member[] | undefined;
  api<T>(route: string): Promise<T>;
  deferred(retryAt: number): Error;
  now?(): number;
}

export function createThreadList(ports: ThreadListPorts) {
  const now = ports.now ?? Date.now;
  let retryAt = 0;
  return async (input: unknown): Promise<Reply<'listThreads'>> => {
    const i = listThreadsInput.parse(input);
    const room = await ports.room(i.groupId);
    if (!ports.supported()) throw new Error('UNSUPPORTED_OPERATION');
    if (now() < retryAt) throw ports.deferred(retryAt);
    const params = new URLSearchParams({
      limit: String(i.limit ?? 20),
      scope: i.scope ?? 'all',
      ...(i.before ? { before: i.before } : {}),
      ...(i.query ? { q: i.query } : {}),
    });
    const knownMembers = ports.knownMembers(room);
    let page: { threads: ServerThreadRow[]; hasMore: boolean; nextBefore: string | null };
    let members: Member[];
    try {
      [page, members] = await Promise.all([
        ports.api<typeof page>(`/conversations/${room}/threads?${params}`),
        knownMembers ? Promise.resolve(knownMembers) : ports.api<Member[]>(`/conversations/${room}/members`),
      ]);
    } catch (error) {
      const deadline = rateLimitDeadline(error, THREAD_LIST_RATE_LIMIT_FALLBACK_MS);
      if (deadline !== undefined) {
        retryAt = Math.max(retryAt, deadline);
        throw ports.deferred(retryAt);
      }
      throw error;
    }
    return {
      threads: projectThreadRows(page.threads ?? [], members, ports),
      hasMore: page.hasMore === true,
      nextBefore: typeof page.nextBefore === 'string' && page.nextBefore.length > 0 ? page.nextBefore : null,
    };
  };
}

export interface ReactorPorts {
  api<T>(route: string): Promise<T>;
  selfId(): string | undefined;
  memberName: MemberName;
  isGroupRoom(room: unknown): boolean;
}

export function createReactorReads(ports: ReactorPorts) {
  async function members(input: unknown): Promise<(actorId: string) => Reactor> {
    const i = reactorsInput.parse(input);
    const s = await ports.api<{ room: unknown }>(`/conversations/${i.groupId}/snapshot`);
    if (!ports.isGroupRoom(s.room)) throw new Error('NOT_A_GROUP');
    const self = ports.selfId() || (await ports.api<{ actor: { id: string } }>('/me')).actor.id;
    const roster = await ports.api<Member[]>(`/conversations/${i.groupId}/members`);
    return projectMembers(roster, self);
  }
  function projectMembers(roster: Member[], self: string): (actorId: string) => Reactor {
    const byId = new Map(roster.map(member => [member.id, member]));
    return actorId => {
      const member = byId.get(actorId);
      return { actorId, name: member ? ports.memberName(member, roster) : null, isSelf: actorId === self, formerMember: !!member && member.state !== 'joined' };
    };
  }
  async function page(input: unknown, after: string | undefined): Promise<string[]> {
    const i = reactorsInput.parse(input);
    const query = new URLSearchParams({ emoji: i.emoji, limit: String(REACTOR_PAGE_SIZE), ...(after ? { after } : {}) });
    return reactorRows.parse(await ports.api(`/conversations/${i.groupId}/messages/${i.messageId}/reactions?${query}`)).map(row => row.actor_id);
  }
  async function collect(input: unknown, check: Check = () => {}): Promise<Reply<'reactors'>> {
    const project = await members(input);
    const actorIds = new Set<string>();
    for (let after: string | undefined; ;) {
      check();
      const rows = await page(input, after);
      const known = actorIds.size;
      for (const row of rows) actorIds.add(row);
      if (rows.length < REACTOR_PAGE_SIZE) break;
      if (actorIds.size === known) throw new Error('CHAT_RESPONSE_INVALID');
      after = rows[rows.length - 1];
    }
    check();
    return { reactors: [...actorIds].map(project) };
  }
  async function collectPage(input: unknown, options: {
    check(room: string): void;
    snapshot(room: string): ReactorSnapshot | undefined;
    readMembers(room: string): Promise<Member[]>;
  }): Promise<Reply<'reactorsPage'>> {
    const i = reactorsInput.parse(input);
    const room = i.groupId;
    options.check(room);
    const known = options.snapshot(room);
    const snapshot = known ?? await ports.api<ReactorSnapshot>(`/conversations/${room}/snapshot`);
    options.check(room);
    if (!snapshot?.room || !ports.isGroupRoom(snapshot.room)) throw new Error('NOT_A_GROUP');
    if ((snapshot.room as { id?: unknown }).id !== room) throw new Error('CHAT_RESPONSE_INVALID');
    const self = ports.selfId() || (await ports.api<{ actor: { id: string } }>('/me')).actor.id;
    options.check(room);
    const actors = new Set(await page(i, undefined));
    options.check(room);
    const cached = snapshot.members;
    const covered = cached ? new Set(cached.map(member => member.id)) : undefined;
    const roster = cached && [...actors].every(actorId => covered?.has(actorId)) ? cached
      : actors.size ? await options.readMembers(room) : [];
    options.check(room);
    const project = projectMembers(roster, self);
    return { reactors: [...actors].map(project) };
  }
  return { members, page, collect, collectPage };
}

export interface MessageReadersPorts {
  supported(): boolean;
  room(groupId: string): Promise<string>;
  refresh(room: string): Promise<unknown>;
  api<T>(route: string): Promise<T>;
  memberName: MemberName;
  checkAccess(room: string): void;
  canCache(room: string): boolean;
  now?(): number;
}

export function createMessageReaders(ports: MessageReadersPorts) {
  const now = ports.now ?? Date.now;
  const cache = new Map<string, { at: number; value: BotGroupMessageReaders }>();
  let epoch = 0;
  async function read(input: unknown): Promise<Reply<'readers'>> {
    const i = readersInput.parse(input);
    if (!ports.supported()) throw new Error('CHAT_UNAVAILABLE');
    const room = await ports.room(i.groupId);
    const key = `${room}:${i.messageId}`;
    const known = cache.get(key);
    if (known && now() - known.at < MESSAGE_READERS_TTL_MS) return { readers: known.value };
    const refreshed = await ports.refresh(room) as { members?: Member[] } | null | undefined;
    const started = epoch;
    const reply = inviteResponse(readersReply, await ports.api(`/conversations/${room}/messages/${i.messageId}/readers`));
    const neededActorIds = reply.listed !== false
      ? reply.readers.map(entry => entry.actorId)
      : reply.relevant
        ? [...reply.relevant.readers.map(entry => entry.actorId), ...reply.relevant.unread.map(entry => entry.actorId)]
        : [];
    const cachedMembers = refreshed?.members;
    const covered = cachedMembers ? new Set(cachedMembers.map(member => member.id)) : undefined;
    const members = neededActorIds.length === 0
      ? []
      : cachedMembers && neededActorIds.every(actorId => covered!.has(actorId))
        ? cachedMembers
        : await ports.api<Member[]>(`/conversations/${room}/members`);
    const memberById = new Map(members.map(member => [member.id, member]));
    const nameOf = (actorId: string) => { const member = memberById.get(actorId); return member ? ports.memberName(member, members) : null; };
    const value = projectMessageReaders(reply, members, nameOf);
    ports.checkAccess(room);
    if (ports.canCache(room)) {
      if (started === epoch) cache.set(key, { at: now(), value });
      while (cache.size > MESSAGE_READERS_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    return { readers: value };
  }
  return {
    read,
    forget(room: string) { epoch++; for (const key of cache.keys()) if (key.startsWith(`${room}:`)) cache.delete(key); },
    reset() { cache.clear(); epoch++; },
    clear() { cache.clear(); },
  };
}

const THREAD_FAILURE_SOURCE_CACHE_LIMIT = 2048;

export function createThreadFailureCache(now: () => number = Date.now) {
  const settledBySource = new Map<string, { room: string; at: number; value: BotGroupExecutionFailureView[] }>();
  const inFlightBySource = new Map<string, Promise<BotGroupExecutionFailureView[]>>();
  const roomEpochs = new Map<string, number>();
  let globalEpoch = 0;
  const sourceKey = (room: string, revision: string, sourceId: string) => `${room}\0${revision}\0${sourceId}`;
  const isFresh = (entry: { at: number } | undefined) => Boolean(entry && now() - entry.at < THREAD_FAILURES_TTL_MS);
  function read(
    room: string,
    revision: string | undefined,
    sourceIds: readonly string[],
    fetch: (missingIds: readonly string[]) => Promise<BotGroupExecutionFailureView[]>,
  ): Promise<BotGroupExecutionFailureView[]> {
    const unique = [...new Set(sourceIds)];
    if (!unique.length) return Promise.resolve([]);
    if (!revision) return fetch(unique);
    const cached: BotGroupExecutionFailureView[] = [];
    const waiting = new Map<Promise<BotGroupExecutionFailureView[]>, string[]>();
    const missing: string[] = [];
    for (const id of unique) {
      const key = sourceKey(room, revision, id);
      const known = settledBySource.get(key);
      if (isFresh(known)) {
        settledBySource.delete(key);
        settledBySource.set(key, known!);
        cached.push(...known!.value);
        continue;
      }
      const existing = inFlightBySource.get(key);
      if (existing) {
        const list = waiting.get(existing) ?? [];
        list.push(id);
        waiting.set(existing, list);
        continue;
      }
      missing.push(id);
    }
    if (!missing.length && !waiting.size) return Promise.resolve(cached);
    let pending: Promise<BotGroupExecutionFailureView[]> | undefined;
    if (missing.length) {
      const startedGlobal = globalEpoch;
      const startedRoom = roomEpochs.get(room) ?? 0;
      const missingSet = new Set(missing);
      pending = fetch(missing).then(value => {
        const grouped = new Map<string, BotGroupExecutionFailureView[]>();
        for (const id of missing) grouped.set(id, []);
        for (const failure of value) {
          if (!missingSet.has(failure.sourceMessageId)) continue;
          const bucket = grouped.get(failure.sourceMessageId);
          if (bucket) bucket.push(failure);
        }
        const at = now();
        const stillCurrent = startedGlobal === globalEpoch && startedRoom === (roomEpochs.get(room) ?? 0);
        for (const id of missing) {
          const key = sourceKey(room, revision, id);
          if (inFlightBySource.get(key) === pending) inFlightBySource.delete(key);
          if (stillCurrent) {
            settledBySource.delete(key);
            settledBySource.set(key, { room, at, value: grouped.get(id) ?? [] });
          }
        }
        while (settledBySource.size > THREAD_FAILURE_SOURCE_CACHE_LIMIT) {
          settledBySource.delete(settledBySource.keys().next().value!);
        }
        return value;
      }, error => {
        for (const id of missing) {
          const key = sourceKey(room, revision, id);
          if (inFlightBySource.get(key) === pending) inFlightBySource.delete(key);
        }
        throw error;
      });
      for (const id of missing) inFlightBySource.set(sourceKey(room, revision, id), pending);
    }
    const promises = [...waiting.keys(), ...(pending ? [pending] : [])];
    return Promise.all(promises).then(results => {
      const collected = [...cached];
      for (const [index, ids] of [...waiting.values()].entries()) {
        const allowed = new Set(ids);
        for (const failure of results[index]!) {
          if (allowed.has(failure.sourceMessageId)) collected.push(failure);
        }
      }
      if (pending) collected.push(...results[results.length - 1]!);
      return collected;
    });
  }
  function peek(room: string, revision: string | undefined, sourceIds: readonly string[]): BotGroupExecutionFailureView[] | undefined {
    if (!revision) return undefined;
    const unique = [...new Set(sourceIds)];
    if (!unique.length) return [];
    const collected: BotGroupExecutionFailureView[] = [];
    for (const id of unique) {
      const known = settledBySource.get(sourceKey(room, revision, id));
      if (!isFresh(known)) return undefined;
      collected.push(...known!.value);
    }
    return collected;
  }
  function forget(room: string) {
    roomEpochs.set(room, (roomEpochs.get(room) ?? 0) + 1);
    for (const [key, entry] of settledBySource) if (entry.room === room) settledBySource.delete(key);
    const prefix = `${room}\0`;
    for (const key of inFlightBySource.keys()) if (key.startsWith(prefix)) inFlightBySource.delete(key);
  }
  const reset = () => { globalEpoch++; roomEpochs.clear(); settledBySource.clear(); inFlightBySource.clear(); };
  return {
    read,
    peek,
    forget,
    reset,
    clear: reset,
  };
}

export type InviteTarget = { address: string } | { token: string };

export interface InvitePreviewPorts {
  resolveShare(shareId: string, check: Check): Promise<string>;
  post(route: string, body: Record<string, unknown>, check: Check): Promise<unknown>;
}

export function createInvitePreview(ports: InvitePreviewPorts) {
  async function token(link: string, check: Check): Promise<string> {
    const shareId = parseChatInvitationShareId(link);
    return inviteTokenValue.parse(shareId ? await ports.resolveShare(shareId, check) : parseChatInvitationToken(link) ?? '');
  }
  async function target(link: string, check: Check): Promise<InviteTarget> {
    const address = parseGroupPublicAddress(link);
    return address ? { address } : { token: await token(link, check) };
  }
  async function preview(invite: InviteTarget, check: Check): Promise<Reply<'previewInvite'>> {
    check();
    if ('token' in invite) {
      const value = inviteResponse(tokenPreview, await ports.post('/invite-links/preview', { token: inviteTokenValue.parse(invite.token) }, check));
      check();
      return value;
    }
    const value = inviteResponse(addressPreview, await ports.post('/public-addresses/preview', { address: invite.address }, check));
    check();
    return { ...value, expiresAt: null, reusable: true, publicAddress: invite.address };
  }
  return { token, target, preview, previewLink: async (link: string, check: Check) => preview(await target(link, check), check) };
}
