/**
 * Thread previews and main-chat shares for the Chat Server adapter.
 *
 * Previews: the room snapshot already carries the newest 100 messages of every thread,
 * so active threads cost no extra request. Only a root whose newest replies are older
 * than that window reads a bounded page of its own, cached until its reply count changes
 * or one of those replies is edited or deleted.
 *
 * Shares: a share card only names a reply. Its author, text and files always come from
 * the server's copy of that reply, which the server checks against this reader's access.
 */
import {
  BOT_GROUP_THREAD_PREVIEW_REPLIES,
  BOT_GROUP_THREAD_PREVIEW_RESPONDERS,
  readBotGroupLiveTaskCard,
  readBotGroupProcessCard,
  readBotGroupQuoteCard,
  readBotGroupTaskCard,
  readBotGroupThreadShareCard,
} from '../../shared/botGroupChat.js';

export interface ThreadMessage {
  id: string; seq: string; authorId: string; deleted: boolean; threadRootId: string | null;
  origin?: string; replyCount?: number; revision?: number;
  content: Array<{ type: string; text?: string; fallback?: string; namespace?: string; schemaRevision?: number; data?: Record<string, unknown>; mediaId?: string; caption?: string }>;
}

/**
 * Shared concurrent read limit across previews, share sources and 话题 summary hydration.
 * Keeps background reads polite to the Chat Server rate limiter instead of fanning out
 * parallel 6+6 bursts when opening a cold group's thread index.
 */
const READ_CONCURRENCY = 4;
/** Flush incremental progress after the first wave so newest threads appear immediately. */
const PROGRESS_FLUSH_COUNT = 4;
/** A failed read backs off from this delay, doubling, and retries on its own a few times. */
const RETRY_MS = 30_000;
const RETRY_ATTEMPTS = 5;
/** Maximum automatic post-429 cooldown wakeups per room without forward progress. */
const RATE_LIMIT_WAKEUP_ATTEMPTS = 3;
/** Deleted replies still occupy a page, so read a little more than the preview needs. */
const FALLBACK_PAGE = 6;
/** A thread whose newest replies are mostly deleted reads back at most this far. */
const FALLBACK_PAGES = 4;
const SNAPSHOT_WINDOW = 100;
const SUMMARY_PAGE_LIMIT = 100;
const SUMMARY_PAGE_CACHE_LIMIT = 120;

function rateLimitedRetryAt(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const e = error as { status?: unknown; code?: unknown; retryAt?: unknown };
  if (e.status !== 429 && e.code !== 'RATE_LIMITED') return null;
  const serverAt = typeof e.retryAt === 'number' && Number.isFinite(e.retryAt) ? e.retryAt : 0;
  return Math.max(serverAt, Date.now() + RETRY_MS);
}

/**
 * Cache lookups never wait for the network: a missing entry is filled in the background
 * and `filled(roomId)` asks for one more read once anything new is cached, so a room with
 * many quiet threads still opens at once and shows the counts first.
 */
export function createThreadProjection<M extends ThreadMessage>(io: {
  /** Newest-first page of one thread, optionally before a sequence. */
  threadPage(roomId: string, rootId: string, limit: number, before?: string): Promise<M[]>;
  /**
   * Non-blocking newest-first page read for the 话题 index. Defaults to `threadPage`,
   * allowing callers to bypass serialized disk history queues so summary hydration can
   * run concurrently without blocking main-chat room mutations.
   */
  summaryThreadPage?(roomId: string, rootId: string, limit: number): Promise<M[]>;
  /** One message as this reader may see it; `null` when the server says it is not visible. */
  message(roomId: string, messageId: string): Promise<M | null>;
  filled(roomId: string): void;
}) {
  const previews = new Map<string, { replyCount: number; replies: M[] }>();
  const summaryPages = new Map<string, { replyCount: number; replies: M[] }>();
  const sources = new Map<string, M | null>();
  const retryAt = new Map<string, number>();
  const inFlight = new Set<string>();
  const settling = new Set<Promise<void>>();
  const failures = new Map<string, number>();
  const roomRateLimitWakeups = new Map<string, number>();
  // One wake-up per room, aimed at the earliest pending retry; after firing it re-arms for
  // the next one, so a quiet room still recovers every read that failed.
  const pendingRetries = new Map<string, Map<string, number>>();
  const retryTimers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  function armRetry(roomId: string) {
    const pending = pendingRetries.get(roomId);
    const armed = retryTimers.get(roomId);
    const at = pending?.size ? Math.min(...pending.values()) : undefined;
    if (armed && armed.at === at) return;
    if (armed) { clearTimeout(armed.timer); retryTimers.delete(roomId); }
    if (at === undefined) return;
    const timer = setTimeout(() => {
      retryTimers.delete(roomId);
      let due = false;
      for (const [cacheKey, deadline] of pending!) if (deadline <= Date.now()) { pending!.delete(cacheKey); due = true; }
      if (!pending!.size) pendingRetries.delete(roomId);
      if (due) io.filled(roomId);
      armRetry(roomId);
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
    retryTimers.set(roomId, { at, timer });
  }
  function scheduleRetry(roomId: string, cacheKey: string, opts?: { minAt?: number; keepCooldownAfterGiveUp?: boolean }) {
    const attempt = (failures.get(cacheKey) ?? 0) + 1;
    failures.set(cacheKey, attempt);
    // After the last automatic attempt the next push or reopening retries at once.
    // Callers that notify on batch failure keep a short cooldown so the settle refresh cannot re-enter a tight loop.
    if (attempt > RETRY_ATTEMPTS) {
      if (opts?.keepCooldownAfterGiveUp) retryAt.set(cacheKey, Math.max(opts.minAt ?? 0, Date.now() + RETRY_MS));
      else retryAt.delete(cacheKey);
      return;
    }
    const at = Math.max(opts?.minAt ?? 0, Date.now() + RETRY_MS * 2 ** (attempt - 1));
    retryAt.set(cacheKey, at);
    const pending = pendingRetries.get(roomId) ?? new Map<string, number>();
    pending.set(cacheKey, at); pendingRetries.set(roomId, pending);
    armRetry(roomId);
  }
  function scheduleCooldownWakeup(roomId: string, cacheKey: string, until: number) {
    const prev = retryAt.get(cacheKey) ?? 0;
    if (until > prev) retryAt.set(cacheKey, until);
    if ((roomRateLimitWakeups.get(roomId) ?? 0) > RATE_LIMIT_WAKEUP_ATTEMPTS) return;
    const pending = pendingRetries.get(roomId) ?? new Map<string, number>();
    if ((pending.get(cacheKey) ?? 0) < until) pending.set(cacheKey, until);
    pendingRetries.set(roomId, pending);
    armRetry(roomId);
  }
  function settledRetry(roomId: string, cacheKey: string) {
    retryAt.delete(cacheKey); failures.delete(cacheKey);
    if (pendingRetries.get(roomId)?.delete(cacheKey)) armRetry(roomId);
  }
  function cancelRetries() {
    for (const { timer } of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear(); pendingRetries.clear(); failures.clear(); roomRateLimitWakeups.clear();
  }

  // A read that was in flight across reset() may carry stale data for any item. A per-message
  // invalidate() raises the room version and records that message id so only in-flight reads
  // touching that message are discarded — unrelated threads in an active group keep committing.
  let epoch = 0;
  let rateLimitedUntil = 0;
  let activeReads = 0;
  const slotWaiters: Array<() => void> = [];
  const acquireSlot = (): Promise<void> | null => {
    if (activeReads < READ_CONCURRENCY) { activeReads += 1; return null; }
    return new Promise<void>(resolve => { slotWaiters.push(resolve); });
  };
  const releaseSlot = () => {
    const next = slotWaiters.shift();
    if (next) next();
    else activeReads = Math.max(0, activeReads - 1);
  };
  const INVALIDATED_IDS_PER_ROOM = 500;
  const roomGenerations = new Map<string, number>();
  const roomEpochs = new Map<string, number>();
  const invalidatedIds = new Map<string, Map<string, number>>();
  const generation = (roomId: string) => epoch + (roomGenerations.get(roomId) ?? 0);
  const key = (roomId: string, id: string) => `${roomId}:${id}`;
  const waiting = (roomId: string, cacheKey: string) => {
    if (inFlight.has(cacheKey) || (retryAt.get(cacheKey) ?? 0) > Date.now()) return true;
    if (rateLimitedUntil > Date.now()) {
      scheduleCooldownWakeup(roomId, cacheKey, rateLimitedUntil);
      return true;
    }
    return false;
  };
  const isStale = (roomId: string, startedEpoch: number, startedRoomEpoch: number, startedGen: number, touchedIds: readonly string[]) => {
    if (epoch !== startedEpoch || (roomEpochs.get(roomId) ?? 0) !== startedRoomEpoch) return true;
    if (generation(roomId) === startedGen) return false;
    const roomInvalidations = invalidatedIds.get(roomId);
    if (!roomInvalidations) return false;
    return touchedIds.some(id => (roomInvalidations.get(id) ?? 0) > startedGen);
  };

  function fill<T>(
    roomId: string,
    items: Array<{ cacheKey: string; item: T }>,
    read: (item: T) => Promise<{ commit: () => void; touchedIds: readonly string[] } | null>,
    options?: { notifyOnFail?: boolean; progressiveFlush?: boolean },
  ) {
    if (!items.length) return;
    for (const { cacheKey } of items) inFlight.add(cacheKey);
    const startedEpoch = epoch;
    const startedRoomEpoch = roomEpochs.get(roomId) ?? 0;
    const started = generation(roomId);
    const task = (async () => {
      let wroteSinceFlush = false;
      let committed = 0;
      let flushedProgress = false;
      let failed = false;
      let rateLimitDeadline = 0;
      let nextIndex = 0;
      const rateLimitedKeys: string[] = [];
      const skippedDueToRateLimit: string[] = [];
      const workers = Math.min(READ_CONCURRENCY, items.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        while (nextIndex < items.length) {
          if (rateLimitDeadline > 0 || rateLimitedUntil > Date.now()) break;
          const currentItem = items[nextIndex++]!;
          const { cacheKey, item } = currentItem;
          const waitSlot = acquireSlot();
          if (waitSlot) await waitSlot;
          try {
            if (rateLimitDeadline > 0 || rateLimitedUntil > Date.now()) {
              skippedDueToRateLimit.push(cacheKey);
              continue;
            }
            // A read that outlived a reset or a targeted invalidation of its own message(s) is
            // dropped, and the reader is asked to read again. Unrelated edits in the same room
            // (such as bots streaming status cards in main chat) do not discard unaffected threads.
            const outcome = await read(item);
            settledRetry(roomId, cacheKey);
            if (outcome) {
              if (!isStale(roomId, startedEpoch, startedRoomEpoch, started, outcome.touchedIds)) {
                outcome.commit();
                roomRateLimitWakeups.delete(roomId);
              }
              wroteSinceFlush = true;
              committed += 1;
              if (options?.progressiveFlush && !flushedProgress && items.length > PROGRESS_FLUSH_COUNT && committed >= PROGRESS_FLUSH_COUNT) {
                flushedProgress = true;
                wroteSinceFlush = false;
                io.filled(roomId);
              }
            }
          } catch (error) {
            const rl = rateLimitedRetryAt(error);
            if (rl !== null) {
              rateLimitDeadline = Math.max(rateLimitDeadline, rl);
              rateLimitedUntil = Math.max(rateLimitedUntil, rl);
              if (generation(roomId) === started && (roomEpochs.get(roomId) ?? 0) === startedRoomEpoch) {
                rateLimitedKeys.push(cacheKey);
                failed = true;
              } else {
                wroteSinceFlush = true;
              }
            } else if (generation(roomId) === started && (roomEpochs.get(roomId) ?? 0) === startedRoomEpoch) {
              scheduleRetry(roomId, cacheKey, { keepCooldownAfterGiveUp: options?.notifyOnFail });
              failed = true;
            } else {
              wroteSinceFlush = true;
            }
          } finally {
            releaseSlot();
            inFlight.delete(cacheKey);
          }
        }
      }));
      while (nextIndex < items.length) skippedDueToRateLimit.push(items[nextIndex++]!.cacheKey);
      if (rateLimitedKeys.length || skippedDueToRateLimit.length) {
        const until = Math.max(rateLimitDeadline, rateLimitedUntil, Date.now() + RETRY_MS);
        const stillCurrent = generation(roomId) === started && (roomEpochs.get(roomId) ?? 0) === startedRoomEpoch;
        let allowWakeup = false;
        if (stillCurrent) {
          if (rateLimitedKeys.length) {
            const attempts = (committed > 0 ? 0 : (roomRateLimitWakeups.get(roomId) ?? 0)) + 1;
            roomRateLimitWakeups.set(roomId, attempts);
            allowWakeup = attempts <= RATE_LIMIT_WAKEUP_ATTEMPTS;
          } else {
            allowWakeup = (roomRateLimitWakeups.get(roomId) ?? 0) <= RATE_LIMIT_WAKEUP_ATTEMPTS;
          }
        }
        for (const cacheKey of rateLimitedKeys) {
          if (stillCurrent) {
            const prev = retryAt.get(cacheKey) ?? 0;
            if (until > prev) retryAt.set(cacheKey, until);
            if (allowWakeup) scheduleCooldownWakeup(roomId, cacheKey, until);
          }
        }
        for (const cacheKey of skippedDueToRateLimit) {
          inFlight.delete(cacheKey);
          if (stillCurrent) {
            const prev = retryAt.get(cacheKey) ?? 0;
            if (until > prev) retryAt.set(cacheKey, until);
            if (allowWakeup) scheduleCooldownWakeup(roomId, cacheKey, until);
            failed = true;
          }
        }
      }
      if (wroteSinceFlush || (options?.notifyOnFail && failed)) io.filled(roomId);
    })();
    settling.add(task);
    void task.finally(() => settling.delete(task));
  }

  return {
    /**
     * Newest replies of every root in `page` that are known now, chronological. `snapshot`
     * is the server's newest-first window across the main chat and all threads.
     * Callers that filter hidden notices out of `snapshot` must pass `completeSnapshot`
     * derived from the raw server snapshot length so a 100-message window is not mistaken
     * for a short room.
     */
    previews(roomId: string, page: readonly M[], snapshot: readonly M[], completeSnapshot = snapshot.length < SNAPSHOT_WINDOW): Map<string, { replies: M[]; responders: M[] }> {
      const complete = completeSnapshot;
      const inWindow = new Map<string, M[]>();
      for (const message of snapshot) {
        if (!message.threadRootId || message.deleted) continue;
        const list = inWindow.get(message.threadRootId) ?? [];
        list.push(message); inWindow.set(message.threadRootId, list);
      }
      const result = new Map<string, M[]>();
      const missing: Array<{ cacheKey: string; item: M }> = [];
      const windowStart = snapshot.reduce<bigint | null>((min, message) => min === null || BigInt(message.seq) < min ? BigInt(message.seq) : min, null);
      for (const root of page) {
        const count = root.replyCount ?? 0;
        if (root.threadRootId || count <= 0) continue;
        const found = inWindow.get(root.id) ?? [];
        const cacheKey = key(roomId, root.id);
        const cached = previews.get(cacheKey);
        // The window is a suffix of the room's sequence, so what it holds is the newest.
        if (complete || found.length >= Math.min(count, BOT_GROUP_THREAD_PREVIEW_REPLIES)) result.set(root.id, found);
        // A same count can hide a new reply beside a deleted old one: what the window holds
        // comes first, and the cached page only fills in below it.
        else if (cached?.replyCount === count) result.set(root.id, [...found,
          ...cached.replies.filter(reply => windowStart === null || BigInt(reply.seq) < windowStart)]);
        else if (!waiting(roomId, cacheKey)) missing.push({ cacheKey, item: root });
      }
      fill(roomId, missing, async root => {
        const wanted = Math.min(root.replyCount ?? 0, BOT_GROUP_THREAD_PREVIEW_REPLIES);
        const replies: M[] = [];
        const touchedIds: string[] = [root.id];
        let before: string | undefined;
        for (let pages = 0; pages < FALLBACK_PAGES && replies.length < wanted; pages += 1) {
          const batch = await io.threadPage(roomId, root.id, FALLBACK_PAGE, before);
          for (const message of batch) touchedIds.push(message.id);
          replies.push(...batch.filter(message => !message.deleted));
          if (batch.length < FALLBACK_PAGE) break;
          before = batch.reduce((min, message) => BigInt(message.seq) < BigInt(min) ? message.seq : min, batch[0]!.seq);
        }
        return {
          touchedIds,
          commit: () => previews.set(key(roomId, root.id), { replyCount: root.replyCount ?? 0, replies }),
        };
      });
      // Keep the existing read budget: choose distinct authors from all rows already
      // fetched, without reading older pages just to fill the avatar slots.
      return new Map([...result].map(([rootId, replies]) => {
        const seen = new Set<string>();
        const responders = replies.filter(reply => {
          if (seen.has(reply.authorId)) return false;
          seen.add(reply.authorId);
          return true;
        }).slice(0, BOT_GROUP_THREAD_PREVIEW_RESPONDERS).reverse();
        return [rootId, { replies: replies.slice(0, BOT_GROUP_THREAD_PREVIEW_REPLIES).reverse(), responders }];
      }));
    },
    /**
     * The replies named by share cards in `page`: a message, `null` when this reader may
     * not see it, or absent while it is still being read.
     */
    shareSources(roomId: string, page: readonly M[], known: readonly M[]): Map<string, M | null> {
      return this.sources(roomId, page.flatMap(message => readBotGroupThreadShareCard(message)?.messageId ?? []), known);
    },
    /** The same lookup by reply ID, for shares the reader already has on screen. */
    sources(
      roomId: string,
      messageIds: readonly string[],
      known: readonly M[],
      options?: { notifyOnFail?: boolean; progressiveFlush?: boolean },
    ): Map<string, M | null> {
      const fresh = new Map(known.map(message => [message.id, message]));
      const result = new Map<string, M | null>();
      const missing = new Map<string, { cacheKey: string; item: string }>();
      for (const messageId of messageIds) {
        if (result.has(messageId)) continue;
        const cacheKey = key(roomId, messageId);
        if (fresh.has(messageId)) result.set(messageId, fresh.get(messageId)!);
        else if (sources.has(cacheKey)) result.set(messageId, sources.get(cacheKey)!);
        else if (!waiting(roomId, cacheKey)) missing.set(messageId, { cacheKey, item: messageId });
      }
      fill(roomId, [...missing.values()], async messageId => {
        const value = await io.message(roomId, messageId);
        return {
          touchedIds: [messageId],
          commit: () => sources.set(key(roomId, messageId), value),
        };
      }, options);
      return result;
    },
    /**
     * Replies for historical or partially windowed Threads in the in-group 话题 index.
     * Missing threads hydrate in the background (up to 100 replies each) and notify via `filled(roomId)`.
     */
    summaryReplies(
      roomId: string,
      entries: ReadonlyArray<{ rootId: string; expectedReplyCount?: number; knownReplies: readonly M[] }>,
      completeSnapshot: boolean,
    ): Map<string, M[]> {
      const summaryKey = (id: string) => `${roomId}:summary:${id}`;
      const result = new Map<string, M[]>();
      const missing: Array<{ cacheKey: string; item: { rootId: string; target: number } }> = [];
      for (const { rootId, expectedReplyCount, knownReplies } of entries) {
        const target = expectedReplyCount ?? 0;
        if (completeSnapshot || (target > 0 && knownReplies.length >= Math.min(target, SUMMARY_PAGE_LIMIT))) {
          result.set(rootId, [...knownReplies]);
          continue;
        }
        const cacheKey = summaryKey(rootId);
        const cached = summaryPages.get(cacheKey);
        if (cached && (target === 0 || cached.replyCount >= Math.min(target, SUMMARY_PAGE_LIMIT))) {
          summaryPages.delete(cacheKey);
          summaryPages.set(cacheKey, cached);
          result.set(rootId, cached.replies);
        } else if (!waiting(roomId, cacheKey)) {
          missing.push({ cacheKey, item: { rootId, target } });
        }
      }
      const readSummaryPage = io.summaryThreadPage ?? ((r: string, id: string, limit: number) => io.threadPage(r, id, limit));
      fill(roomId, missing, async ({ rootId, target }) => {
        const batch = await readSummaryPage(roomId, rootId, SUMMARY_PAGE_LIMIT);
        const visible = batch.filter(message => !message.deleted);
        const touchedIds = [rootId, ...batch.map(message => message.id)];
        return {
          touchedIds,
          commit: () => {
            const cacheKey = summaryKey(rootId);
            summaryPages.delete(cacheKey);
            summaryPages.set(cacheKey, { replyCount: Math.max(target, visible.length), replies: visible });
            while (summaryPages.size > SUMMARY_PAGE_CACHE_LIMIT) {
              const oldest = summaryPages.keys().next().value;
              if (oldest === undefined) break;
              summaryPages.delete(oldest);
            }
          },
        };
      }, { notifyOnFail: true, progressiveFlush: true });
      return result;
    },
    /** True while any background source/reply hydration for this room is still in flight. */
    hasPending(roomId: string): boolean {
      for (const cacheKey of inFlight) if (cacheKey.startsWith(`${roomId}:`)) return true;
      return false;
    },
    /** An edited or deleted message may be a cached reply or share source. */
    invalidate(roomId: string, messageId: string) {
      const nextGen = (roomGenerations.get(roomId) ?? 0) + 1;
      roomGenerations.set(roomId, nextGen);
      let roomInvalidations = invalidatedIds.get(roomId);
      if (!roomInvalidations) {
        roomInvalidations = new Map<string, number>();
        invalidatedIds.set(roomId, roomInvalidations);
      }
      roomInvalidations.delete(messageId);
      roomInvalidations.set(messageId, epoch + nextGen);
      while (roomInvalidations.size > INVALIDATED_IDS_PER_ROOM) {
        const oldest = roomInvalidations.keys().next().value;
        if (oldest === undefined) break;
        roomInvalidations.delete(oldest);
      }
      sources.delete(key(roomId, messageId));
      summaryPages.delete(`${roomId}:summary:${messageId}`);
      roomRateLimitWakeups.delete(roomId);
      // Failed preview pages have no cached replies to identify their root. Invalidate
      // their backoff with this room generation too; other rooms keep their deadlines.
      for (const cacheKey of failures.keys()) if (cacheKey.startsWith(`${roomId}:`)) settledRetry(roomId, cacheKey);
      for (const [cacheKey, entry] of previews)
        if (cacheKey.startsWith(`${roomId}:`) && entry.replies.some(reply => reply.id === messageId)) previews.delete(cacheKey);
      for (const [cacheKey, entry] of summaryPages)
        if (cacheKey.startsWith(`${roomId}:summary:`) && entry.replies.some(reply => reply.id === messageId)) summaryPages.delete(cacheKey);
    },
    /** Drop all cached sources/previews/summary pages for one room (e.g. history generation reset or access change). */
    forgetRoom(roomId: string) {
      const prefix = `${roomId}:`;
      roomEpochs.set(roomId, (roomEpochs.get(roomId) ?? 0) + 1);
      roomGenerations.set(roomId, (roomGenerations.get(roomId) ?? 0) + 1);
      invalidatedIds.delete(roomId);
      roomRateLimitWakeups.delete(roomId);
      const armed = retryTimers.get(roomId);
      if (armed) { clearTimeout(armed.timer); retryTimers.delete(roomId); }
      pendingRetries.delete(roomId);
      for (const cacheKey of previews.keys()) if (cacheKey.startsWith(prefix)) previews.delete(cacheKey);
      for (const cacheKey of summaryPages.keys()) if (cacheKey.startsWith(prefix)) summaryPages.delete(cacheKey);
      for (const cacheKey of sources.keys()) if (cacheKey.startsWith(prefix)) sources.delete(cacheKey);
      for (const cacheKey of retryAt.keys()) if (cacheKey.startsWith(prefix)) retryAt.delete(cacheKey);
      for (const cacheKey of failures.keys()) if (cacheKey.startsWith(prefix)) failures.delete(cacheKey);
    },
    /** Pushes may have been missed while disconnected. */
    reset() { epoch += 1; rateLimitedUntil = 0; previews.clear(); summaryPages.clear(); sources.clear(); invalidatedIds.clear(); roomEpochs.clear(); retryAt.clear(); cancelRetries(); },
    /** The adapter is gone (account switch or quit): no wake-up may outlive it. */
    dispose() { epoch += 1; rateLimitedUntil = 0; invalidatedIds.clear(); roomEpochs.clear(); cancelRetries(); },
    /** Raised by every reset and by invalidations in this room; views checked at an older one may be stale. */
    version(roomId: string) { return generation(roomId); },
    /** Tests: wait for background fills started so far. */
    async settled() { while (settling.size) await Promise.all([...settling]); },
  };
}

/** A reply that can stand for itself in the main chat. */
export function isShareableThreadReply(message: ThreadMessage): boolean {
  return !!message.threadRootId && !message.deleted && message.origin !== 'system'
    && !message.content.some(block => block.namespace === 'cindy.group-notice' || block.namespace === 'cindy.local-history');
}

const THREAD_PREVIEW_TEXT_MAX = 280;

/** Reply text for a one-line preview; quote/process/task/share cards and media are excluded and Markdown links become plain labels. */
export function threadPreviewText(message: ThreadMessage): string {
  if (readBotGroupThreadShareCard(message)) return '';
  const text = message.content
    .flatMap(block => {
      if (block.type === 'media') return [];
      if (readBotGroupQuoteCard(block) || readBotGroupProcessCard(block) || readBotGroupTaskCard(block) || readBotGroupLiveTaskCard(block)) return [];
      return [block.text ?? block.fallback ?? ''];
    })
    .join(' ')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)\s]+(?:\s+"[^"]*")?\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= THREAD_PREVIEW_TEXT_MAX) return text;
  // Never split a surrogate pair (emoji and other astral characters are two UTF-16 units).
  const high = text.charCodeAt(THREAD_PREVIEW_TEXT_MAX - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? THREAD_PREVIEW_TEXT_MAX - 1 : THREAD_PREVIEW_TEXT_MAX);
}

export function threadPreviewAttachments(message: ThreadMessage, attachmentName: (block: ThreadMessage['content'][number]) => string) {
  return message.content.flatMap(block => block.type === 'media' && block.mediaId ? [{
    name: attachmentName(block),
    category: /\.(png|jpe?g|gif|webp|heic|heif|bmp|svg)$/i.test(block.caption ?? '') ? 'image' as const : 'file' as const,
  }] : []);
}
