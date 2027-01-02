import { readBotGroupThreadShareCard, type BotGroupMessageView, type BotGroupThreadSummary, type BotGroupThreadUnread } from '@cindy/maker-shared/botGroupChat';
import { describeBotGroupThreadRootFallback, extractBotGroupThreadCodeRefsFromMessages } from '@cindy/maker-shared/botGroupPresentation';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { chatMediaNames, type Member, type Message, type Snapshot } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { threadPreviewText, type createThreadProjection } from '../../../desktop/src/main/maker-ipc/chatServerThreads.js';
import {
  THREAD_INDEX_CACHE_MAX_DELETED_ROOTS, THREAD_INDEX_CACHE_MAX_ENTRIES, THREAD_INDEX_CACHE_VERSION,
  type CachedRoomThreadIndex, type CachedThreadIndexEntry, type createChatThreadIndexCache,
} from '../../../desktop/src/main/maker-ipc/chatThreadIndexCache.js';

export const THREAD_LIST_LIMIT = 100;
export const THREAD_RELEVANT_LIMIT = 200;
export const THREAD_BACKFILL_PAGE_SIZE = 100;
export const THREAD_BACKFILL_MAX_PAGES = 10;
export const THREAD_HYDRATE_MAX_THREADS = 40;
export const THREAD_BACKFILL_MAX_ROOMS = 6;
export const THREAD_BACKFILL_MAX_MESSAGES_PER_ROOM = 400;
export const THREAD_BACKFILL_RETRY_COOLDOWN_MS = 60_000;

type Projection = Pick<ReturnType<typeof createThreadProjection<Message>>, 'sources' | 'summaryReplies' | 'hasPending'>;
type IndexCache = ReturnType<typeof createChatThreadIndexCache>;
type BackfillState = { status: 'running' | 'done' | 'failed'; retryAt?: number; coveredCursor?: string };
type Change = { type: string; entityId?: unknown; data?: unknown };

interface Holder {
  key: string;
  self: string;
  current: () => boolean;
  cache: IndexCache | null;
  backfilled: Map<string, Map<string, Message>>;
  backfill: Map<string, BackfillState>;
  revisions: Map<string, string>;
  epochs: Map<string, number>;
}

export interface HostThreadSummaryInput {
  s: Snapshot;
  page: Message[];
  rawSnapshot: readonly Message[];
  rawPage: readonly Message[];
  reads: ReadonlyMap<string, bigint>;
  hydrate: boolean;
  writable: boolean;
  canCommit?: () => boolean;
  latestPage: boolean;
  historyRevision?: string;
  cachedMessages: readonly Message[];
  shown(messages: Message[]): Message[];
  view(message: Message, ownerMembers?: readonly Member[]): BotGroupMessageView;
  memberName(member: Member, members: readonly Member[]): string;
  isAssistant(member: Member): boolean;
  botId(actorId: string): string | undefined;
  unread(rootId: string): BotGroupThreadUnread;
  attachmentName(block: Message['content'][number]): string;
}

export interface HostThreadListState {
  threads: BotGroupThreadSummary[];
  threadsSyncing?: true;
  threadsReady?: true;
}

const minSeqOf = (list: readonly Message[]) => list.reduce<bigint | null>((min, m) => {
  const seq = BigInt(m.seq); return min === null || seq < min ? seq : min;
}, null);

export function threadBackfillPlan(coveredSeq: bigint, rawSnapshotMessages: readonly Message[], rawPageMessages: readonly Message[]) {
  if (coveredSeq > 0n) {
    if (rawSnapshotMessages.length < THREAD_BACKFILL_PAGE_SIZE) return { needed: false, stopAtSeq: coveredSeq, initialMinSeq: null as bigint | null };
    const snapshotMinSeq = minSeqOf(rawSnapshotMessages.filter(m => !m.threadRootId)) ?? minSeqOf(rawSnapshotMessages);
    if (snapshotMinSeq === null || snapshotMinSeq <= 1n || snapshotMinSeq <= coveredSeq) {
      return { needed: false, stopAtSeq: coveredSeq, initialMinSeq: snapshotMinSeq };
    }
    return { needed: true, stopAtSeq: coveredSeq, initialMinSeq: snapshotMinSeq };
  }
  if (rawPageMessages.length < THREAD_BACKFILL_PAGE_SIZE && rawSnapshotMessages.length < THREAD_BACKFILL_PAGE_SIZE) {
    return { needed: false, stopAtSeq: 0n, initialMinSeq: null as bigint | null };
  }
  const initialMinSeq = minSeqOf([...rawPageMessages, ...rawSnapshotMessages].filter(m => !m.threadRootId)) ?? minSeqOf(rawSnapshotMessages);
  if (initialMinSeq === null || initialMinSeq <= 1n) return { needed: false, stopAtSeq: 0n, initialMinSeq };
  return { needed: true, stopAtSeq: 0n, initialMinSeq };
}

function dedupTake<T>(items: readonly T[], keyOf: (item: T) => string, limit: number): T[] {
  const seen = new Set<string>(), out: T[] = [];
  for (const item of items) {
    const k = keyOf(item);
    if (!k || seen.has(k)) continue;
    seen.add(k); out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function createHostThreadIndex(ports: {
  scope(self: string): { key: string; current(): boolean };
  cache(self: string, current: () => boolean): IndexCache | null;
  mainPage(room: string, before: string, limit: number): Promise<Message[]>;
  threads(self: string, room: string): Projection;
  forgetThreads(room: string): void;
  changed(room: string): void;
  now?(): number;
}) {
  const now = () => ports.now?.() ?? Date.now();
  let active: Holder | undefined;
  const settling = new Set<Promise<void>>();
  const live = (holder: Holder) => active === holder && holder.current() && ports.scope(holder.self).key === holder.key;
  const retire = () => {
    active?.cache?.dispose();
    active = undefined;
  };
  function holderFor(self: string): Holder {
    const scope = ports.scope(self);
    if (active && active.key === scope.key && active.self === self && active.current()) return active;
    retire();
    const holder: Holder = { key: scope.key, self, current: scope.current, cache: null,
      backfilled: new Map(), backfill: new Map(), revisions: new Map(), epochs: new Map() };
    active = holder;
    holder.cache = ports.cache(self, () => live(holder));
    return holder;
  }
  const forgetMemory = (holder: Holder, room: string) => {
    holder.epochs.set(room, (holder.epochs.get(room) ?? 0) + 1);
    holder.revisions.delete(room);
    holder.backfilled.delete(room);
    holder.backfill.delete(room);
  };
  const forgetRoom = (holder: Holder, room: string) => {
    ports.forgetThreads(room);
    holder.cache?.forget(room);
    forgetMemory(holder, room);
  };
  const coveredThreadSeq = (holder: Holder, room: string, cachedIndex: CachedRoomThreadIndex | null): bigint => {
    const cached = cachedIndex?.backfillComplete ? BigInt(cachedIndex.cursor) : 0n;
    const done = holder.backfill.get(room);
    const mem = done?.status === 'done' && done.coveredCursor ? BigInt(done.coveredCursor) : 0n;
    return mem > cached ? mem : cached;
  };
  function remember(holder: Holder, room: string, messages: readonly Message[]): number {
    const store = holder.backfilled;
    let added = 0;
    let bucket = store.get(room);
    for (const m of messages) {
      const relevant = !!m.threadRootId || (!m.deleted && (m.replyCount ?? 0) > 0);
      if (!relevant) continue;
      if (!bucket) { bucket = new Map<string, Message>(); store.set(room, bucket); }
      const existing = bucket.get(m.id);
      if (!existing || (m.revision ?? 0) > (existing.revision ?? 0)) {
        bucket.delete(m.id);
        bucket.set(m.id, m);
        added += 1;
      }
    }
    if (bucket) {
      store.delete(room);
      store.set(room, bucket);
      while (bucket.size > THREAD_BACKFILL_MAX_MESSAGES_PER_ROOM) {
        const oldest = bucket.keys().next().value;
        if (oldest === undefined) break;
        bucket.delete(oldest);
      }
      while (store.size > THREAD_BACKFILL_MAX_ROOMS) {
        const oldestRoom = store.keys().next().value;
        if (oldestRoom === undefined) break;
        store.delete(oldestRoom);
        holder.backfill.delete(oldestRoom);
      }
    }
    return added;
  }
  function startBackfill(holder: Holder, room: string, s: Snapshot, rawSnapshot: readonly Message[], rawPage: readonly Message[],
    cachedIndex: CachedRoomThreadIndex | null) {
    const covered = coveredThreadSeq(holder, room, cachedIndex);
    const plan = threadBackfillPlan(covered, rawSnapshot, rawPage);
    const existing = holder.backfill.get(room);
    const snapshotCursor = /^\d{1,30}$/.test(s.cursor) ? BigInt(s.cursor) : 0n;
    if (!plan.needed || plan.initialMinSeq === null) {
      if (existing?.status !== 'running') {
        const next = snapshotCursor > covered ? snapshotCursor : covered;
        holder.backfill.set(room, { status: 'done', ...(next > 0n ? { coveredCursor: String(next) } : {}) });
      }
      return;
    }
    if (existing?.status === 'running') return;
    if (existing?.status === 'failed' && now() < (existing.retryAt ?? 0)) return;
    const scannedTo = snapshotCursor > plan.initialMinSeq ? snapshotCursor : plan.initialMinSeq;
    const state: BackfillState = { status: 'running' };
    holder.backfill.set(room, state);
    const epoch = holder.epochs.get(room) ?? 0;
    const alive = () => live(holder) && (holder.epochs.get(room) ?? 0) === epoch && holder.backfill.get(room) === state;
    const task = (async () => {
      try {
        let minSeq = plan.initialMinSeq!;
        let notified = false;
        for (let step = 0; step < THREAD_BACKFILL_MAX_PAGES && minSeq > 1n && minSeq > plan.stopAtSeq; step += 1) {
          if (!alive()) return;
          const batch = await ports.mainPage(room, String(minSeq), THREAD_BACKFILL_PAGE_SIZE);
          if (!alive()) return;
          if (!batch.length) break;
          const added = remember(holder, room, batch);
          const nextMin = batch.reduce((min, m) => { const seq = BigInt(m.seq); return seq < min ? seq : min; }, minSeq);
          const advanced = nextMin < minSeq;
          const doneAfterPage = batch.length < THREAD_BACKFILL_PAGE_SIZE || !advanced || nextMin <= 1n || nextMin <= plan.stopAtSeq
            || step === THREAD_BACKFILL_MAX_PAGES - 1;
          if (added > 0 && !notified && !doneAfterPage) { notified = true; ports.changed(room); }
          minSeq = nextMin;
          if (batch.length < THREAD_BACKFILL_PAGE_SIZE || !advanced) break;
        }
        if (!alive()) return;
        holder.backfill.set(room, { status: 'done', coveredCursor: String(scannedTo) });
        ports.changed(room);
      } catch (error) {
        if (!alive()) return;
        const serverRetryAt = error instanceof ChatResponseError && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt) ? error.retryAt : 0;
        holder.backfill.set(room, { status: 'failed', retryAt: Math.max(serverRetryAt, now() + THREAD_BACKFILL_RETRY_COOLDOWN_MS) });
        ports.changed(room);
      }
    })();
    settling.add(task);
    void task.finally(() => settling.delete(task));
  }

  function threadSummaries(holder: Holder, room: string, threads: Projection, input: HostThreadSummaryInput,
    cachedIndex: CachedRoomThreadIndex | null, persistable: boolean): { summaries: BotGroupThreadSummary[]; ready: boolean } {
    const { s, page, reads, hydrate: hydrateHistorical } = input;
    const selfId = holder.self;
    const rawSnapshotMessages = input.rawSnapshot;
    const cachedEntries = cachedIndex?.entries ?? {};
    const deletedRoots = new Set<string>(cachedIndex?.deletedRootIds ?? []);
    const knownById = new Map<string, Message>();
    for (const m of [...input.cachedMessages, ...(holder.backfilled.get(room)?.values() ?? []), ...page, ...s.messages]) {
      const existing = knownById.get(m.id);
      if (!existing || (m.revision ?? 0) >= (existing.revision ?? 0)) knownById.set(m.id, m);
    }
    const known = input.shown([...knownById.values()]);
    const rootIds = new Set<string>(Object.keys(cachedEntries));
    const priorityRootIds = new Set<string>();
    const followed = new Set<string>();
    const readSeqByRoot = new Map<string, bigint>();
    const repliesByRoot = new Map<string, Map<string, Message>>();
    const deletedReplyTimes = new Map<string, Set<number>>();
    const addReply = (m: Message) => {
      if (!m.threadRootId || m.deleted || m.origin === 'system') return;
      const map = repliesByRoot.get(m.threadRootId) ?? new Map<string, Message>();
      repliesByRoot.set(m.threadRootId, map);
      const existing = map.get(m.id);
      if (!existing || (m.revision ?? 0) >= (existing.revision ?? 0)) map.set(m.id, m);
    };
    const isTopicMode = s.room.chat_mode === 'topic';
    const isStandaloneTopicRoot = (m: Message) =>
      !m.threadRootId && !m.deleted && m.origin !== 'system' && m.origin !== 'integration'
      && !readBotGroupThreadShareCard(m)
      && !m.content.some(block =>
        block.type === 'card'
        && (block.namespace === 'cindy.plan' || block.namespace === 'cindy.group-notice' || block.namespace === 'cindy.local-history'),
      );
    for (const m of known) {
      if (m.threadRootId) {
        if (m.deleted) {
          const ts = Date.parse(m.createdAt);
          if (Number.isFinite(ts)) {
            let set = deletedReplyTimes.get(m.threadRootId);
            if (!set) { set = new Set<number>(); deletedReplyTimes.set(m.threadRootId, set); }
            set.add(ts);
          }
        } else { rootIds.add(m.threadRootId); addReply(m); }
      } else if (!m.deleted && ((m.replyCount ?? 0) > 0 || (isTopicMode && isStandaloneTopicRoot(m)))) rootIds.add(m.id);
    }
    for (const read of s.reads ?? []) {
      if (read.thread_key === 'main') continue;
      if (read.following) followed.add(read.thread_key);
      if (/^\d{1,30}$/.test(read.read_seq)) {
        const seq = BigInt(read.read_seq);
        const prev = readSeqByRoot.get(read.thread_key);
        if (prev === undefined || seq > prev) readSeqByRoot.set(read.thread_key, seq);
      }
      if (deletedRoots.has(read.thread_key) && !knownById.has(read.thread_key)) continue;
      if (hydrateHistorical || knownById.has(read.thread_key) || !!cachedEntries[read.thread_key]) {
        rootIds.add(read.thread_key); priorityRootIds.add(read.thread_key);
      }
    }
    const latestSeqForRoot = (rootId: string): bigint => {
      let max = knownById.has(rootId) ? BigInt(knownById.get(rootId)!.seq) : 0n;
      const cachedSeq = cachedEntries[rootId]?.latestSeq;
      if (cachedSeq && BigInt(cachedSeq) > max) max = BigInt(cachedSeq);
      const readSeq = readSeqByRoot.get(rootId);
      if (readSeq !== undefined && readSeq > max) max = readSeq;
      for (const reply of repliesByRoot.get(rootId)?.values() ?? []) if (BigInt(reply.seq) > max) max = BigInt(reply.seq);
      return max;
    };
    const orderedRootIds = [...rootIds].sort((a, b) => {
      const followDiff = Number(followed.has(b)) - Number(followed.has(a));
      if (followDiff !== 0) return followDiff;
      const prioDiff = Number(priorityRootIds.has(b)) - Number(priorityRootIds.has(a));
      if (prioDiff !== 0) return prioDiff;
      const seqDiff = latestSeqForRoot(b) - latestSeqForRoot(a);
      return seqDiff > 0n ? 1 : seqDiff < 0n ? -1 : 0;
    });
    const isKnownDeletedRoot = (id: string) => deletedRoots.has(id) || knownById.get(id)?.deleted === true;
    const liveOrderedRootIds = orderedRootIds.filter(id => !isKnownDeletedRoot(id));
    const needsRemoteRoot = (id: string) =>
      !knownById.has(id) && !deletedRoots.has(id) && (!cachedEntries[id]?.rootResolved || !!cachedEntries[id]?.dirty);
    const remoteRootIds = (hydrateHistorical ? liveOrderedRootIds.slice(0, THREAD_HYDRATE_MAX_THREADS) : liveOrderedRootIds).filter(needsRemoteRoot);
    const rootLookupIds = [...orderedRootIds.filter(id => knownById.has(id)), ...remoteRootIds];
    const roots = threads.sources(room, rootLookupIds, known, hydrateHistorical ? { notifyOnFail: true, progressiveFlush: true } : undefined);
    const resolveRoot = (rootId: string) => roots.has(rootId) ? roots.get(rootId) : knownById.get(rootId);
    for (const rootId of rootIds) {
      const resolved = resolveRoot(rootId);
      if (resolved === null || resolved?.deleted) deletedRoots.add(rootId);
      else if (resolved && !resolved.deleted) deletedRoots.delete(rootId);
    }
    const minSnapshotSeq = minSeqOf(rawSnapshotMessages);
    const shortSnapshot = rawSnapshotMessages.length < THREAD_BACKFILL_PAGE_SIZE;
    const freshlyHydratedRoots = new Set<string>();
    const needsSummaryHydration = (rootId: string): boolean => {
      if (shortSnapshot || deletedRoots.has(rootId)) return false;
      const root = resolveRoot(rootId);
      if (root === null || root?.deleted) return false;
      const liveReplies = repliesByRoot.get(rootId);
      const liveCount = liveReplies?.size ?? 0;
      const cached = cachedEntries[rootId];
      const hasReplyHint = followed.has(rootId)
        || (root ? (readSeqByRoot.get(rootId) ?? 0n) > BigInt(root.seq) : priorityRootIds.has(rootId));
      if (root && (root.replyCount ?? 0) === 0 && liveCount === 0 && !hasReplyHint && (!cached || (!cached.dirty && cached.summary.replyCount === 0))) return false;
      if (cached?.dirty) return true;
      if (cached && cached.summary.replyCount > 0 && !cached.summary.lastReply) return true;
      const target = Math.min(Math.max(root?.replyCount ?? 0, cached?.summary.replyCount ?? 0), THREAD_BACKFILL_PAGE_SIZE);
      if (target > 0 && liveCount >= target) return false;
      if (cached?.summary.lastReply && deletedReplyTimes.get(rootId)?.has(cached.summary.lastReply.createdAt)) return true;
      if (cached && cached.hydratedReplyCount > 0) {
        const cachedSeq = BigInt(cached.latestSeq);
        if (minSnapshotSeq !== null && minSnapshotSeq <= cachedSeq) return false;
        let unseenNewCount = 0;
        for (const reply of liveReplies?.values() ?? []) if (BigInt(reply.seq) > cachedSeq) unseenNewCount += 1;
        if (cached.hydratedReplyCount + unseenNewCount >= Math.max(target, 1)) return false;
      }
      return true;
    };
    const summaryCandidates = orderedRootIds
      .filter(id => {
        if (deletedRoots.has(id)) return false;
        const r = resolveRoot(id);
        return r !== null && !r?.deleted;
      })
      .slice(0, THREAD_HYDRATE_MAX_THREADS)
      .filter(needsSummaryHydration);
    if (hydrateHistorical && summaryCandidates.length) {
      const entries = summaryCandidates.map(rootId => {
        const expected = Math.max(resolveRoot(rootId)?.replyCount ?? 0, cachedEntries[rootId]?.summary.replyCount ?? 0);
        return { rootId, expectedReplyCount: expected > 0 ? expected : undefined, knownReplies: [...(repliesByRoot.get(rootId)?.values() ?? [])] };
      });
      for (const [rootId, list] of threads.summaryReplies(room, entries, shortSnapshot)) {
        freshlyHydratedRoots.add(rootId);
        for (const reply of list) addReply(reply);
        if (list.length) remember(holder, room, list);
        const root = roots.get(rootId);
        if (root && !root.deleted && ((root.replyCount ?? 0) > 0 || list.length > 0)) {
          remember(holder, room, [(root.replyCount ?? 0) >= list.length ? root : { ...root, replyCount: list.length }]);
        }
      }
    }
    const mediaNames = (m: Message) => chatMediaNames(m, input.attachmentName);
    const isSelfActivity = (m: Message) => !m.deleted && m.origin !== 'system' && (m.authorId === selfId || m.maskAttribution?.self.id === selfId);
    const compareSeqDesc = (a: Message, b: Message) => { const d = BigInt(b.seq) - BigInt(a.seq); return d > 0n ? 1 : d < 0n ? -1 : 0; };
    const summaries: BotGroupThreadSummary[] = [];
    const nextEntryCandidates: Array<{ entry: CachedThreadIndexEntry; summary: BotGroupThreadSummary }> = [];
    const pendingInRoom = threads.hasPending(room);
    for (const rootId of rootIds) {
      if (deletedRoots.has(rootId)) continue;
      const resolvedRoot = resolveRoot(rootId);
      if (resolvedRoot === null || resolvedRoot?.deleted) continue;
      const root = resolvedRoot ?? undefined;
      const cached = cachedEntries[rootId];
      const replies = [...(repliesByRoot.get(rootId)?.values() ?? [])].sort(compareSeqDesc);
      if (root && (root.replyCount ?? 0) === 0 && replies.length === 0 && !(isTopicMode && isStandaloneTopicRoot(root))) continue;
      if (!root && cached && cached.summary.replyCount === 0 && replies.length === 0 && !isTopicMode) continue;
      const unread = input.unread(rootId);
      const canMerge = !!cached && !cached.dirty && !freshlyHydratedRoots.has(rootId);
      const ownerMembers = s.room.assistant === false ? s.members.filter(m => !input.isAssistant(m)) : s.members;
      const rootView = root ? input.view(root, ownerMembers) : null;
      const rootPlainText = root ? (root.title?.trim() || threadPreviewText(root)) : '';
      const rootFallback = root && !rootPlainText ? describeBotGroupThreadRootFallback(root) : null;
      const rootResolved = !!root || (!!cached?.rootResolved && !cached.dirty);
      const rootAuthorBotId = rootView ? rootView.authorBotId : (cached?.summary.rootAuthorBotId ?? null);
      const liveRootMember = !rootView && rootAuthorBotId ? s.members.find(m => (input.botId(m.id) ?? m.id) === rootAuthorBotId) : undefined;
      const rootAuthorName = rootView?.authorName ?? (liveRootMember ? input.memberName(liveRootMember, ownerMembers) : cached?.summary.rootAuthorName ?? '');
      const rootCreatedAt = root ? Date.parse(root.createdAt) : cached?.summary.rootCreatedAt;
      const rootKind = root ? rootFallback?.kind : cached?.summary.rootKind;
      const last = replies[0], lastView = last ? input.view(last, ownerMembers) : null;
      const liveLastReply = last && lastView ? { authorName: lastView.authorName, text: threadPreviewText(last) || mediaNames(last), createdAt: lastView.createdAt } : null;
      const cachedLastReplyStale = !!cached?.summary.lastReply && !!deletedReplyTimes.get(rootId)?.has(cached.summary.lastReply.createdAt);
      const lastReply = canMerge && cached.summary.lastReply && !cachedLastReplyStale && (!liveLastReply || cached.summary.lastReply.createdAt > liveLastReply.createdAt)
        ? cached.summary.lastReply : liveLastReply;
      const participated = (root ? isSelfActivity(root) : false) || replies.some(isSelfActivity) || (canMerge && cached.summary.participated === true);
      const mentions = [...(root && root.origin !== 'system' ? [root] : []), ...replies]
        .filter(m => m.authorId !== selfId && m.mentions?.includes(selfId) && m.mentionAudience !== 'humans' && m.mentionAudience !== 'everyone')
        .sort(compareSeqDesc);
      const unreadMention = unread.mentioned && s.mentionReadIds?.length
        ? mentions.find(m => m.threadRootId === rootId && BigInt(m.seq) > (reads.get(rootId) ?? 0n) && !s.mentionReadIds?.includes(m.id))
        : undefined;
      const m0 = unreadMention ?? mentions[0], m0View = m0 ? input.view(m0, ownerMembers) : null;
      const liveMention = m0 && m0View ? { messageId: m0.id, authorName: m0View.authorName, text: threadPreviewText(m0) || mediaNames(m0), createdAt: m0View.createdAt } : null;
      const cachedMentionStale = !!cached?.summary.lastMention && (knownById.has(cached.summary.lastMention.messageId)
        || (unread.mentioned && s.mentionReadIds?.includes(cached.summary.lastMention.messageId)));
      const lastMention = canMerge && cached.summary.lastMention && !cachedMentionStale && (!liveMention || cached.summary.lastMention.createdAt > liveMention.createdAt)
        ? cached.summary.lastMention : liveMention;
      const liveResponders = dedupTake(replies, r => r.authorId, 3).map(r => { const v = input.view(r, ownerMembers); return { id: r.id, authorBotId: v.authorBotId, authorName: v.authorName }; });
      const responders = canMerge && cached.summary.responders?.length
        ? dedupTake([...liveResponders, ...[...cached.summary.responders].reverse()], r => r.authorBotId ?? r.authorName, 3).reverse()
        : [...liveResponders].reverse();
      const liveRefs = extractBotGroupThreadCodeRefsFromMessages([...replies, ...(root && root.origin !== 'system' ? [root] : [])]);
      const refs = canMerge && cached.summary.refs?.length
        ? dedupTake([...liveRefs, ...cached.summary.refs], r => `${r.provider}:${r.host ?? ''}:${r.owner}/${r.repo}:${r.kind}#${r.number}`, 8)
        : liveRefs;
      const cachedSeq = cached ? BigInt(cached.latestSeq) : 0n;
      const unseenCount = canMerge ? replies.filter(r => BigInt(r.seq) > cachedSeq).length : 0;
      const replyCount = Math.max(root?.replyCount ?? 0, replies.length, canMerge && !cachedLastReplyStale ? cached.summary.replyCount + unseenCount : 0);
      const hydratedReplyCount = (freshlyHydratedRoots.has(rootId) || shortSnapshot || (root && replies.length >= Math.min(root.replyCount ?? 0, THREAD_BACKFILL_PAGE_SIZE)))
        ? Math.max(root?.replyCount ?? 0, replies.length)
        : canMerge
          ? (minSnapshotSeq !== null && minSnapshotSeq <= cachedSeq ? Math.max(cached.hydratedReplyCount + unseenCount, root?.replyCount ?? 0, replies.length) : cached.hydratedReplyCount + unseenCount)
          : replies.length;
      const summary: BotGroupThreadSummary = {
        rootId, rootAuthorName, rootAuthorBotId,
        ...(root ? { locked: Boolean(root.locked) } : cached?.summary.locked !== undefined ? { locked: cached.summary.locked } : {}),
        rootText: root ? (rootPlainText || rootFallback?.text || '') : (cached?.summary.rootText ?? ''),
        ...(rootKind ? { rootKind } : {}),
        ...(rootCreatedAt !== undefined && Number.isFinite(rootCreatedAt) ? { rootCreatedAt } : {}),
        replyCount, unread, following: followed.has(rootId),
        ...(participated ? { participated: true } : {}),
        ...(mentions.length > 0 || (canMerge && cached.summary.mentionedMe && !cachedMentionStale) ? { mentionedMe: true } : {}),
        ...(lastMention ? { lastMention } : {}),
        ...(responders.length ? { responders } : {}),
        ...(refs.length ? { refs } : {}),
        lastReply,
      };
      if (rootResolved || unread.count > 0 || !hydrateHistorical || !pendingInRoom) summaries.push(summary);
      nextEntryCandidates.push({
        summary,
        entry: {
          summary: { ...summary, unread: { count: 0, mentioned: false } },
          hydratedReplyCount, rootResolved, latestSeq: String(latestSeqForRoot(rootId)),
          ...(cached?.dirty && !freshlyHydratedRoots.has(rootId) && !(shortSnapshot && rootResolved) ? { dirty: true } : {}),
        },
      });
    }
    const isRelevant = (t: BotGroupThreadSummary) => !!(t.participated || t.mentionedMe || t.following || t.unread.mentioned);
    const sortSummaries = (a: BotGroupThreadSummary, b: BotGroupThreadSummary) =>
      Number(b.unread.count > 0) - Number(a.unread.count > 0)
      || (b.lastReply?.createdAt ?? b.rootCreatedAt ?? 0) - (a.lastReply?.createdAt ?? a.rootCreatedAt ?? 0);
    summaries.sort(sortSummaries);
    const backfillStatus = holder.backfill.get(room)?.status;
    const covered = coveredThreadSeq(holder, room, cachedIndex);
    const plan = threadBackfillPlan(covered, rawSnapshotMessages, input.rawPage);
    const backfillComplete = !plan.needed;
    const persistedDeletedRoots = deletedRoots.size > 0 ? [...deletedRoots].slice(-THREAD_INDEX_CACHE_MAX_DELETED_ROOTS) : undefined;
    if (persistable && holder.cache && /^\d{1,30}$/.test(s.cursor) && (backfillComplete || nextEntryCandidates.length > 0 || !!persistedDeletedRoots)) {
      nextEntryCandidates.sort((a, b) => sortSummaries(a.summary, b.summary));
      const kept = nextEntryCandidates.length <= THREAD_INDEX_CACHE_MAX_ENTRIES
        ? nextEntryCandidates
        : [...nextEntryCandidates.filter(c => isRelevant(c.summary)).slice(0, THREAD_RELEVANT_LIMIT), ...nextEntryCandidates.filter(c => !isRelevant(c.summary))]
          .slice(0, THREAD_INDEX_CACHE_MAX_ENTRIES);
      const entries: Record<string, CachedThreadIndexEntry> = {};
      for (const item of kept) entries[item.summary.rootId] = item.entry;
      const persistedCursor = backfillComplete
        ? (covered > BigInt(s.cursor) ? String(covered) : s.cursor)
        : (covered > 0n ? String(covered) : '0');
      holder.cache.save(room, {
        version: THREAD_INDEX_CACHE_VERSION, roomId: room,
        ...(input.historyRevision ? { historyRevision: input.historyRevision } : {}),
        cursor: persistedCursor,
        backfillComplete: backfillComplete || covered > 0n,
        ...(persistedDeletedRoots ? { deletedRootIds: persistedDeletedRoots } : {}),
        entries,
      }, input.canCommit);
    }
    const anyMissingRoot = remoteRootIds.some(id => !roots.has(id));
    const anyMissingReplies = !shortSnapshot && summaryCandidates.some(id => !freshlyHydratedRoots.has(id));
    const topReads = (s.reads ?? [])
      .filter(read => read.thread_key !== 'main' && !deletedRoots.has(read.thread_key))
      .sort((a, b) => {
        const followDiff = Number(b.following === true) - Number(a.following === true);
        if (followDiff !== 0) return followDiff;
        const seqA = readSeqByRoot.get(a.thread_key) ?? 0n;
        const seqB = readSeqByRoot.get(b.thread_key) ?? 0n;
        return seqB > seqA ? 1 : seqB < seqA ? -1 : 0;
      })
      .slice(0, THREAD_INDEX_CACHE_MAX_ENTRIES);
    const hasUntrackedReadThread = !hydrateHistorical && topReads.some(read => !knownById.has(read.thread_key) && !cachedEntries[read.thread_key]);
    const ready = backfillComplete && !hasUntrackedReadThread && !anyMissingRoot && !anyMissingReplies && !pendingInRoom && backfillStatus !== 'running';
    if (summaries.length <= THREAD_LIST_LIMIT) return { summaries, ready };
    const relevant = summaries.filter(isRelevant).slice(0, THREAD_RELEVANT_LIMIT);
    const relevantIds = new Set(relevant.map(t => t.rootId));
    const remainingBudget = Math.max(0, THREAD_LIST_LIMIT - relevant.length);
    const others = remainingBudget > 0 ? summaries.filter(t => !relevantIds.has(t.rootId)).slice(0, remainingBudget) : [];
    return { summaries: [...relevant, ...others].sort(sortSummaries), ready };
  }

  return {
    async load(self: string, room: string): Promise<{ key: string; index: CachedRoomThreadIndex | null }> {
      const holder = holderFor(self);
      const index = holder.cache ? await holder.cache.load(room) : null;
      return { key: holder.key, index: live(holder) ? index : null };
    },
    summaries(self: string, room: string, input: HostThreadSummaryInput, loaded: { key: string; index: CachedRoomThreadIndex | null } | null): HostThreadListState {
      const holder = holderFor(self);
      const loadedIndex = loaded?.key === holder.key ? loaded.index : null;
      const prev = holder.revisions.get(room);
      const revisionChanged = !!input.historyRevision && !!prev && prev !== input.historyRevision;
      const mismatch = !!loadedIndex && (loadedIndex.historyRevision ?? undefined) !== input.historyRevision;
      if (input.writable && (revisionChanged || mismatch)) forgetRoom(holder, room);
      if (input.historyRevision && input.writable) holder.revisions.set(room, input.historyRevision);
      const cachedIndex = revisionChanged || mismatch ? null : loadedIndex;
      if (input.hydrate && input.latestPage && input.writable) startBackfill(holder, room, input.s, input.rawSnapshot, input.rawPage, cachedIndex);
      const threads = ports.threads(self, room);
      const result = threadSummaries(holder, room, threads, input, cachedIndex, input.writable && input.latestPage);
      const syncing = input.hydrate && (holder.backfill.get(room)?.status === 'running' || threads.hasPending(room));
      const ready = result.ready && !syncing && input.latestPage;
      return { threads: result.summaries, ...(syncing ? { threadsSyncing: true as const } : {}), ...(ready ? { threadsReady: true as const } : {}) };
    },
    invalidate(self: string, room: string, changes: readonly Change[], cachedMessages: () => readonly Message[]) {
      const holder = active;
      if (!holder) return;
      if (!live(holder)) { retire(); return; }
      if (holder.self !== self) return;
      for (const change of changes) {
        if ((change.type !== 'message.updated' && change.type !== 'message.deleted') || typeof change.entityId !== 'string') continue;
        const entityId = change.entityId;
        const data = change.data as { threadRootId?: string | null; message?: { threadRootId?: string | null } } | undefined;
        const targetRootId = (typeof data?.threadRootId === 'string' && data.threadRootId)
          || (typeof data?.message?.threadRootId === 'string' && data.message.threadRootId)
          || (holder.backfilled.get(room)?.get(entityId) ?? cachedMessages().find(m => m.id === entityId))?.threadRootId
          || null;
        holder.backfilled.get(room)?.delete(entityId);
        const index = holder.cache?.peek(room);
        if (index && (entityId in index.entries || (targetRootId && targetRootId in index.entries))) {
          const nextEntries = { ...index.entries };
          if (entityId in nextEntries) {
            if (change.type === 'message.deleted') delete nextEntries[entityId];
            else nextEntries[entityId] = { ...nextEntries[entityId]!, dirty: true, rootResolved: false };
          } else if (targetRootId) {
            nextEntries[targetRootId] = { ...nextEntries[targetRootId]!, dirty: true };
          }
          holder.cache!.save(room, { ...index, entries: nextEntries });
        }
      }
    },
    forget(self: string, room: string, durable: boolean) {
      const holder = active;
      if (holder && !live(holder)) retire();
      if (active && active.self === self) {
        if (durable) forgetRoom(active, room);
        else { ports.forgetThreads(room); forgetMemory(active, room); }
        return;
      }
      if (!durable) { ports.forgetThreads(room); return; }
      forgetRoom(holderFor(self), room);
    },
    discard(self: string, room: string) {
      forgetRoom(holderFor(self), room);
    },
    reconnected: retire,
    clear: retire,
    async settled() { while (settling.size) await Promise.all([...settling]); },
    async flush() { await active?.cache?.flush(); },
  };
}
