/**
 * Shared local-optimistic read state and reconnect replay primitives for both
 * Desktop and Mobile (zero React/Electron/Expo dependencies).
 *
 * Covers three domains with the same account-fenced, monotonic semantics:
 *  1. Chat Server main & thread read cursors (`createChatOptimisticReadStore`)
 *  2. Chat Server personal-mask @mention reads (`createOptimisticMentionReadStore`)
 *  3. Device-Link remote session attention & automation run reads
 *     (`createRemoteAttentionSuppression`, `isRemoteActivitySuppressed`,
 *      `createPendingRemoteReadQueue`)
 */

const CURSOR_RE = /^\d{1,30}$/;
const MAX_CHAT_READ_ENTRIES = 512;
const MAX_MENTION_GROUPS = 128;
const MAX_MENTION_IDS_PER_GROUP = 1000;
const MENTION_BATCH_SIZE = 100;
const MAX_REMOTE_READ_ENTRIES = 512;
const MAX_REMOTE_RUN_IDS_PER_DEVICE = 1024;

function isValidReadCursor(value: unknown): value is string {
  return typeof value === 'string' && CURSOR_RE.test(value);
}

function maxCursor(a: string, b: string): string {
  return BigInt(a) >= BigInt(b) ? a : b;
}

export interface ChatOptimisticReadItem {
  roomId: string;
  threadRootId: string | null;
  readSeq: string;
  operationId: string;
}

export type ChatOptimisticReadSendResult =
  | { status: 'ok'; confirmedSeq?: string }
  | { status: 'retry'; retryAfterMs?: number }
  | { status: 'drop' };

export type ChatOptimisticReadSend = (
  item: ChatOptimisticReadItem,
) => Promise<ChatOptimisticReadSendResult>;

export interface ChatReadLike {
  thread_key: string;
  read_seq: string;
  marked_unread?: boolean;
}

export interface ChatOptimisticReadStore {
  /** Monotonically advances the local optimistic read cursor and marks it pending sync. */
  advance(roomId: string, threadRootId: string | null | undefined, readSeq: string): boolean;
  /** Reconciles an authoritative server read position for one thread or main timeline. */
  reconcile(roomId: string, threadRootId: string | null | undefined, serverReadSeq: string): void;
  /** Reconciles an entire snapshot `reads` array from the server. */
  reconcileReads(roomId: string, reads: readonly ChatReadLike[] | undefined): void;
  /** Returns max(serverReadSeq, optimisticReadSeq) for the current owner. */
  effectiveReadSeq(roomId: string, threadRootId: string | null | undefined, serverReadSeq?: string): string;
  /**
   * Overlays higher local optimistic read cursors onto a snapshot's `reads` array.
   * Preserves `undefined` for legacy servers that omit read state, and returns the
   * same array reference when nothing changes.
   */
  overlayReads<T extends ChatReadLike>(roomId: string, reads: readonly T[] | undefined): T[] | undefined;
  /** Whether any pending unsynced read exists (optionally scoped to one room). */
  hasPending(roomId?: string): boolean;
  /** Flushes pending reads (optionally for one room); transient failures stay queued. */
  flush(send: ChatOptimisticReadSend, options?: { roomId?: string; ignoreBackoff?: boolean; now?: number }): Promise<void>;
  /** Drops all optimistic and pending entries for a room (leave / hide / access lost). */
  forgetRoom(roomId: string): void;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  reset(): void;
}

interface ChatReadEntry<Owner> {
  owner: Owner;
  roomId: string;
  threadRootId: string | null;
  threadKey: string;
  readSeq: string;
  pending: boolean;
  inFlight: boolean;
  settledByServer?: boolean;
  retryAt: number;
  touchedAt: number;
}

export function chatReadOperationId(roomId: string, threadRootId: string | null, readSeq: string): string {
  return threadRootId ? `read-${threadRootId}:${readSeq}` : `read-main:${roomId}:${readSeq}`;
}

export function createChatOptimisticReadStore<Owner>(owners: {
  current(): Owner;
  isCurrent(owner: Owner): boolean;
}): ChatOptimisticReadStore {
  const entries = new Map<string, ChatReadEntry<Owner>>();
  const overlaidArrays = new WeakSet<readonly ChatReadLike[]>();
  const listeners = new Set<() => void>();
  let version = 0;
  let touchCounter = 0;

  const entryKey = (roomId: string, threadKey: string) => `${roomId}\u0000${threadKey}`;

  function emit(): void {
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  function pruneStaleOwners(): boolean {
    let removed = false;
    for (const [key, entry] of entries) {
      if (!owners.isCurrent(entry.owner)) {
        entries.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  function evictIfNeeded(): void {
    if (entries.size <= MAX_CHAT_READ_ENTRIES) return;
    const settled = [...entries.entries()]
      .filter(([, e]) => !e.pending && !e.inFlight)
      .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
    for (const [key] of settled) {
      if (entries.size <= MAX_CHAT_READ_ENTRIES) return;
      entries.delete(key);
    }
    if (entries.size <= MAX_CHAT_READ_ENTRIES) return;
    const oldest = [...entries.entries()]
      .filter(([, e]) => !e.inFlight)
      .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
    for (const [key] of oldest) {
      if (entries.size <= MAX_CHAT_READ_ENTRIES) return;
      entries.delete(key);
    }
  }

  function advance(roomId: string, threadRootId: string | null | undefined, readSeq: string): boolean {
    if (!roomId || !isValidReadCursor(readSeq) || BigInt(readSeq) <= 0n) return false;
    pruneStaleOwners();
    const normalizedRoot = threadRootId || null;
    const threadKey = normalizedRoot ?? 'main';
    const key = entryKey(roomId, threadKey);
    const existing = entries.get(key);
    if (existing && BigInt(existing.readSeq) >= BigInt(readSeq)) {
      return false;
    }
    if (existing) {
      existing.readSeq = readSeq;
      existing.pending = true;
      existing.settledByServer = false;
      existing.retryAt = 0;
      existing.touchedAt = ++touchCounter;
    } else {
      entries.set(key, {
        owner: owners.current(),
        roomId,
        threadRootId: normalizedRoot,
        threadKey,
        readSeq,
        pending: true,
        inFlight: false,
        retryAt: 0,
        touchedAt: ++touchCounter,
      });
      evictIfNeeded();
    }
    emit();
    return true;
  }

  function reconcile(roomId: string, threadRootId: string | null | undefined, serverReadSeq: string): void {
    if (!roomId || !isValidReadCursor(serverReadSeq)) return;
    const threadKey = threadRootId || 'main';
    const key = entryKey(roomId, threadKey);
    const existing = entries.get(key);
    if (!existing) return;
    if (!owners.isCurrent(existing.owner)) {
      entries.delete(key);
      return;
    }
    if (BigInt(serverReadSeq) >= BigInt(existing.readSeq)) {
      existing.readSeq = serverReadSeq;
      existing.pending = false;
      existing.settledByServer = true;
      existing.retryAt = 0;
      existing.touchedAt = ++touchCounter;
      if (!existing.inFlight) {
        entries.delete(key);
      }
    }
  }

  function reconcileReads(roomId: string, reads: readonly ChatReadLike[] | undefined): void {
    if (!roomId || !reads || overlaidArrays.has(reads)) return;
    for (const read of reads) {
      if (!read || typeof read.thread_key !== 'string' || !isValidReadCursor(read.read_seq)) continue;
      reconcile(roomId, read.thread_key === 'main' ? null : read.thread_key, read.read_seq);
    }
  }

  function effectiveReadSeq(roomId: string, threadRootId: string | null | undefined, serverReadSeq = '0'): string {
    const base = isValidReadCursor(serverReadSeq) ? serverReadSeq : '0';
    if (!roomId) return base;
    const threadKey = threadRootId || 'main';
    const existing = entries.get(entryKey(roomId, threadKey));
    if (!existing || !owners.isCurrent(existing.owner)) return base;
    return maxCursor(base, existing.readSeq);
  }

  function overlayReads<T extends ChatReadLike>(
    roomId: string,
    reads: readonly T[] | undefined,
  ): T[] | undefined {
    if (reads === undefined) return undefined;
    if (!roomId) return reads as T[];
    const roomEntries: ChatReadEntry<Owner>[] = [];
    for (const entry of entries.values()) {
      if (entry.roomId === roomId && owners.isCurrent(entry.owner)) {
        roomEntries.push(entry);
      }
    }
    if (roomEntries.length === 0) return reads as T[];
    let next: T[] | null = null;
    for (const entry of roomEntries) {
      const source = next ?? reads;
      const idx = source.findIndex(item => item.thread_key === entry.threadKey);
      if (idx >= 0) {
        const current = source[idx]!;
        const currentSeq = isValidReadCursor(current.read_seq) ? current.read_seq : '0';
        if (BigInt(entry.readSeq) > BigInt(currentSeq)) {
          next ??= [...reads];
          const updated: T = {
            ...current,
            read_seq: entry.readSeq,
            ...(current.marked_unread ? { marked_unread: false } : {}),
          };
          next[idx] = updated;
        }
      } else {
        next ??= [...reads];
        next.push({ thread_key: entry.threadKey, read_seq: entry.readSeq } as T);
      }
    }
    if (next) overlaidArrays.add(next);
    return next ?? (reads as T[]);
  }

  function hasPending(roomId?: string): boolean {
    for (const entry of entries.values()) {
      if (!owners.isCurrent(entry.owner)) continue;
      if (roomId !== undefined && entry.roomId !== roomId) continue;
      if (entry.pending) return true;
    }
    return false;
  }

  async function flushEntry(
    key: string,
    entry: ChatReadEntry<Owner>,
    send: ChatOptimisticReadSend,
    getNow: () => number,
  ): Promise<void> {
    if (entry.inFlight) return;
    entry.inFlight = true;
    try {
      while (entry.pending) {
        if (!owners.isCurrent(entry.owner) || entries.get(key) !== entry) return;
        const sentSeq = entry.readSeq;
        const operationId = chatReadOperationId(entry.roomId, entry.threadRootId, sentSeq);
        let result: ChatOptimisticReadSendResult;
        try {
          result = await send({
            roomId: entry.roomId,
            threadRootId: entry.threadRootId,
            readSeq: sentSeq,
            operationId,
          });
        } catch {
          result = { status: 'retry' };
        }
        if (!owners.isCurrent(entry.owner) || entries.get(key) !== entry) return;
        if (result.status === 'drop') {
          entries.delete(key);
          emit();
          return;
        }
        if (result.status === 'retry') {
          const delay = result.retryAfterMs !== undefined && Number.isFinite(result.retryAfterMs)
            ? Math.max(0, result.retryAfterMs)
            : 0;
          entry.retryAt = delay > 0 ? getNow() + delay : 0;
          return;
        }
        const confirmed = result.confirmedSeq && isValidReadCursor(result.confirmedSeq)
          ? maxCursor(sentSeq, result.confirmedSeq)
          : sentSeq;
        if (BigInt(confirmed) >= BigInt(entry.readSeq)) {
          entry.readSeq = confirmed;
          entry.pending = false;
          entry.retryAt = 0;
          entry.touchedAt = ++touchCounter;
          return;
        }
        // A newer readSeq arrived while this request was in flight; loop and send the latest.
      }
    } finally {
      entry.inFlight = false;
      if ((!owners.isCurrent(entry.owner) || (entry.settledByServer && !entry.pending)) && entries.get(key) === entry) {
        entries.delete(key);
      }
    }
  }

  async function flush(
    send: ChatOptimisticReadSend,
    options: { roomId?: string; ignoreBackoff?: boolean; now?: number } = {},
  ): Promise<void> {
    pruneStaleOwners();
    const getNow = () => options.now ?? Date.now();
    const now = getNow();
    const tasks: Promise<void>[] = [];
    for (const [key, entry] of [...entries.entries()]) {
      if (!owners.isCurrent(entry.owner)) continue;
      if (options.roomId !== undefined && entry.roomId !== options.roomId) continue;
      if (!entry.pending || entry.inFlight) continue;
      if (!options.ignoreBackoff && entry.retryAt > now) continue;
      tasks.push(flushEntry(key, entry, send, getNow));
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  function forgetRoom(roomId: string): void {
    if (!roomId) return;
    let removed = false;
    for (const [key, entry] of entries) {
      if (entry.roomId === roomId) {
        entries.delete(key);
        removed = true;
      }
    }
    if (removed) emit();
  }

  function reset(): void {
    if (entries.size === 0) return;
    entries.clear();
    emit();
  }

  return {
    advance,
    reconcile,
    reconcileReads,
    effectiveReadSeq,
    overlayReads,
    hasPending,
    flush,
    forgetRoom,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getVersion: () => version,
    reset,
  };
}

// ---------------------------------------------------------------------------
// Personal-mask @mention optimistic read queue
// ---------------------------------------------------------------------------

export interface MentionReadBatch {
  readIds: string[];
  operationId: string;
}

export type MentionReadSendResult = 'ok' | 'retry' | 'permanent' | 'drop';

export interface OptimisticMentionReadStore {
  /** Immediately marks `messageIds` as locally read and queues chunked batches with stable operation IDs. */
  acknowledge(groupId: string, messageIds: readonly string[], makeOperationId: () => string): boolean;
  /** Filters out mentions already acknowledged locally for the current owner. */
  filterUnread<T extends { messageId: string }>(groupId: string, mentions: readonly T[]): T[];
  /** Prunes locally acknowledged IDs that are no longer pending and either absent from the authoritative list or confirmed before `snapshotVersion`. */
  reconcile(groupId: string, serverMentions: readonly { messageId: string }[], snapshotVersion?: number): void;
  /** Replays pending batches for a group (in order, preserving operation IDs across retries). */
  flush(
    groupId: string,
    sendBatch: (batch: MentionReadBatch) => Promise<MentionReadSendResult>,
    options?: { includeFailed?: boolean; retryInFlight?: boolean },
  ): Promise<{ progressed: boolean; permanentFailure: boolean }>;
  /** Whether the group has pending batches awaiting network recovery (or manual retry). */
  hasPending(groupId: string): boolean;
  /** Whether a permanent (non-transient) failure needs explicit user retry. */
  hasPermanentFailure(groupId: string): boolean;
  forgetGroup(groupId: string): void;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  reset(): void;
}

interface MentionGroupState<Owner> {
  owner: Owner;
  /** IDs hidden from unread mentions locally (pending + recently confirmed until reload drops them). */
  acknowledgedIds: Set<string>;
  /** Store version at which each non-pending ID was confirmed by the server. */
  confirmedAtVersion: Map<string, number>;
  /** Ordered batches awaiting delivery; each keeps its original operationId for idempotency. */
  pendingBatches: MentionReadBatch[];
  /** Batches that failed permanently and were reverted to visible until explicit retry. */
  permanentFailedBatches: MentionReadBatch[];
  inFlight: boolean;
  retryInFlight?: boolean;
  touchedAt: number;
}

export function createOptimisticMentionReadStore<Owner>(owners: {
  current(): Owner;
  isCurrent(owner: Owner): boolean;
}): OptimisticMentionReadStore {
  const groups = new Map<string, MentionGroupState<Owner>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let touchCounter = 0;

  function emit(): void {
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  function stateFor(groupId: string): MentionGroupState<Owner> | undefined {
    const existing = groups.get(groupId);
    if (!existing) return undefined;
    if (!owners.isCurrent(existing.owner)) {
      groups.delete(groupId);
      return undefined;
    }
    return existing;
  }

  function ensureState(groupId: string): MentionGroupState<Owner> {
    const existing = stateFor(groupId);
    if (existing) {
      existing.touchedAt = ++touchCounter;
      return existing;
    }
    const created: MentionGroupState<Owner> = {
      owner: owners.current(),
      acknowledgedIds: new Set(),
      confirmedAtVersion: new Map(),
      pendingBatches: [],
      permanentFailedBatches: [],
      inFlight: false,
      touchedAt: ++touchCounter,
    };
    groups.set(groupId, created);
    if (groups.size > MAX_MENTION_GROUPS) {
      const oldest = [...groups.entries()]
        .filter(([, g]) => !g.inFlight && g.pendingBatches.length === 0 && g.permanentFailedBatches.length === 0)
        .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
      for (const [id] of oldest) {
        if (groups.size <= MAX_MENTION_GROUPS) break;
        groups.delete(id);
      }
    }
    return created;
  }

  function acknowledge(groupId: string, messageIds: readonly string[], makeOperationId: () => string): boolean {
    if (!groupId || messageIds.length === 0) return false;
    const state = ensureState(groupId);
    const fresh: string[] = [];
    const seen = new Set<string>();
    for (const id of messageIds) {
      if (!id || seen.has(id) || state.acknowledgedIds.has(id)) continue;
      seen.add(id);
      fresh.push(id);
    }
    if (fresh.length === 0) return false;
    // Prune re-acknowledged IDs from prior permanent failures so fresh retries supersede stale errors.
    if (state.permanentFailedBatches.length > 0) {
      const freshSet = new Set(fresh);
      const remaining: MentionReadBatch[] = [];
      for (const batch of state.permanentFailedBatches) {
        const readIds = batch.readIds.filter(id => !freshSet.has(id));
        if (readIds.length > 0) {
          remaining.push(readIds.length === batch.readIds.length ? batch : { ...batch, readIds });
        }
      }
      state.permanentFailedBatches = remaining;
    }
    for (const id of fresh) {
      state.acknowledgedIds.add(id);
    }
    for (let index = 0; index < fresh.length; index += MENTION_BATCH_SIZE) {
      state.pendingBatches.push({
        readIds: fresh.slice(index, index + MENTION_BATCH_SIZE),
        operationId: makeOperationId(),
      });
    }
    // Bound settled history per group in one pass without ever evicting pending or newly added IDs.
    if (state.acknowledgedIds.size > MAX_MENTION_IDS_PER_GROUP) {
      const protectedIds = new Set<string>(fresh);
      for (const batch of state.pendingBatches) {
        for (const id of batch.readIds) protectedIds.add(id);
      }
      for (const oldId of state.acknowledgedIds) {
        if (state.acknowledgedIds.size <= MAX_MENTION_IDS_PER_GROUP) break;
        if (!protectedIds.has(oldId)) {
          state.acknowledgedIds.delete(oldId);
          state.confirmedAtVersion.delete(oldId);
        }
      }
    }
    emit();
    return true;
  }

  function filterUnread<T extends { messageId: string }>(groupId: string, mentions: readonly T[]): T[] {
    const state = stateFor(groupId);
    if (!state || state.acknowledgedIds.size === 0) return mentions as T[];
    let filtered: T[] | null = null;
    for (let i = 0; i < mentions.length; i += 1) {
      const mention = mentions[i]!;
      if (state.acknowledgedIds.has(mention.messageId)) {
        filtered ??= mentions.slice(0, i);
      } else if (filtered) {
        filtered.push(mention);
      }
    }
    return filtered ?? (mentions as T[]);
  }

  function reconcile(
    groupId: string,
    serverMentions: readonly { messageId: string }[],
    snapshotVersion?: number,
  ): void {
    const state = stateFor(groupId);
    if (!state) return;
    const serverIds = new Set(serverMentions.map(m => m.messageId));
    const pendingIds = new Set(state.pendingBatches.flatMap(b => b.readIds));
    let changed = false;
    for (const id of [...state.acknowledgedIds]) {
      if (pendingIds.has(id)) continue;
      const confirmedAt = state.confirmedAtVersion.get(id);
      const supersededByFreshFetch = snapshotVersion !== undefined
        && confirmedAt !== undefined
        && confirmedAt <= snapshotVersion;
      if (!serverIds.has(id) || supersededByFreshFetch) {
        state.acknowledgedIds.delete(id);
        state.confirmedAtVersion.delete(id);
        changed = true;
      }
    }
    if (state.permanentFailedBatches.length > 0) {
      const remaining: MentionReadBatch[] = [];
      for (const batch of state.permanentFailedBatches) {
        const readIds = batch.readIds.filter(id => serverIds.has(id));
        if (readIds.length !== batch.readIds.length) changed = true;
        if (readIds.length > 0) {
          remaining.push(readIds.length === batch.readIds.length ? batch : { ...batch, readIds });
        }
      }
      state.permanentFailedBatches = remaining;
    }
    if (state.acknowledgedIds.size === 0 && state.pendingBatches.length === 0
      && state.permanentFailedBatches.length === 0 && !state.inFlight) {
      groups.delete(groupId);
    }
    if (changed) emit();
  }

  async function flush(
    groupId: string,
    sendBatch: (batch: MentionReadBatch) => Promise<MentionReadSendResult>,
    options: { includeFailed?: boolean; retryInFlight?: boolean } = {},
  ): Promise<{ progressed: boolean; permanentFailure: boolean }> {
    const state = stateFor(groupId);
    if (!state) return { progressed: false, permanentFailure: false };
    if (options.includeFailed && state.permanentFailedBatches.length > 0) {
      const restored = state.permanentFailedBatches.splice(0);
      for (const batch of restored) {
        for (const id of batch.readIds) state.acknowledgedIds.add(id);
      }
      // Preserve any currently in-flight batch at index 0 while queueing restored batches right behind it.
      state.pendingBatches.splice(state.inFlight ? 1 : 0, 0, ...restored);
      emit();
    }
    if (state.inFlight && options.retryInFlight) state.retryInFlight = true;
    if (state.inFlight || state.pendingBatches.length === 0) {
      return { progressed: false, permanentFailure: state.permanentFailedBatches.length > 0 };
    }
    state.inFlight = true;
    let progressed = false;
    try {
      while (state.pendingBatches.length > 0) {
        if (!owners.isCurrent(state.owner) || groups.get(groupId) !== state) {
          return { progressed, permanentFailure: false };
        }
        const batch = state.pendingBatches[0]!;
        state.retryInFlight = false;
        let result: MentionReadSendResult;
        try {
          result = await sendBatch(batch);
        } catch {
          result = 'retry';
        }
        if (!owners.isCurrent(state.owner) || groups.get(groupId) !== state) {
          return { progressed, permanentFailure: false };
        }
        if (result === 'ok') {
          const idx = state.pendingBatches.indexOf(batch);
          if (idx >= 0) state.pendingBatches.splice(idx, 1);
          progressed = true;
          emit();
          for (const id of batch.readIds) state.confirmedAtVersion.set(id, version);
          continue;
        }
        if (result === 'drop') {
          groups.delete(groupId);
          emit();
          return { progressed, permanentFailure: false };
        }
        if (result === 'permanent') {
          const idx = state.pendingBatches.indexOf(batch);
          if (idx >= 0) state.pendingBatches.splice(idx, 1);
          for (const id of batch.readIds) {
            state.acknowledgedIds.delete(id);
            state.confirmedAtVersion.delete(id);
          }
          state.permanentFailedBatches.push(batch);
          emit();
          return { progressed, permanentFailure: true };
        }
        if (state.retryInFlight) continue;
        // 'retry': keep batch with its original operationId and keep mentions hidden locally.
        return { progressed, permanentFailure: state.permanentFailedBatches.length > 0 };
      }
      return { progressed, permanentFailure: state.permanentFailedBatches.length > 0 };
    } finally {
      state.inFlight = false;
      state.retryInFlight = false;
    }
  }

  function hasPending(groupId: string): boolean {
    const state = stateFor(groupId);
    return !!state && state.pendingBatches.length > 0;
  }

  function hasPermanentFailure(groupId: string): boolean {
    const state = stateFor(groupId);
    return !!state && state.permanentFailedBatches.length > 0;
  }

  function forgetGroup(groupId: string): void {
    if (groups.delete(groupId)) emit();
  }

  function reset(): void {
    if (groups.size === 0) return;
    groups.clear();
    emit();
  }

  return {
    acknowledge,
    filterUnread,
    reconcile,
    flush,
    hasPending,
    hasPermanentFailure,
    forgetGroup,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getVersion: () => version,
    reset,
  };
}

// ---------------------------------------------------------------------------
// Device-Link remote session attention & automation run read helpers
// ---------------------------------------------------------------------------

export type RemoteAttentionReadIntent = 'passive' | 'explicit';

export interface RemoteTerminalActivityLike {
  phase: 'running' | 'needs-interaction' | 'completed' | 'error';
  attention: boolean;
  completionToken?: string;
  compactDetail: string;
}

export interface OptimisticRemoteAttentionSuppression {
  phase: 'completed' | 'error';
  completionToken?: string;
  compactDetail: string;
  intent: RemoteAttentionReadIntent;
}

/**
 * Whether `activity` may be optimistically cleared locally under `intent`.
 * Active turns and waiting interactions are never cleared; `error` requires `explicit`.
 */
export function canOptimisticallyClearRemoteActivity(
  activity: RemoteTerminalActivityLike | null | undefined,
  intent: RemoteAttentionReadIntent,
): boolean {
  if (!activity || !activity.attention) return false;
  if (activity.phase === 'completed') return true;
  if (activity.phase === 'error') return intent === 'explicit';
  return false;
}

export function createRemoteAttentionSuppression(
  activity: RemoteTerminalActivityLike | null | undefined,
  intent: RemoteAttentionReadIntent,
): OptimisticRemoteAttentionSuppression | null {
  if (!canOptimisticallyClearRemoteActivity(activity, intent) || !activity) return null;
  if (activity.phase !== 'completed' && activity.phase !== 'error') return null;
  return {
    phase: activity.phase,
    ...(activity.completionToken ? { completionToken: activity.completionToken } : {}),
    compactDetail: activity.compactDetail,
    intent,
  };
}

/**
 * Whether an incoming remote activity payload represents the same terminal unread state
 * that was already acknowledged optimistically locally (so a stale relay replay must not
 * resurrect the dot). Any active phase, cleared attention, phase change, or new turn token
 * returns `false` so the caller drops the suppression and shows the new activity at once.
 */
export function isRemoteActivitySuppressed(
  incoming: RemoteTerminalActivityLike,
  suppression: OptimisticRemoteAttentionSuppression,
): boolean {
  if (!incoming.attention) return false;
  if (incoming.phase !== suppression.phase) return false;
  if (suppression.completionToken || incoming.completionToken) {
    return suppression.completionToken !== undefined
      && suppression.completionToken === incoming.completionToken;
  }
  return incoming.compactDetail === suppression.compactDetail;
}

export interface PendingRemoteAttentionReplay {
  readonly receiptId: number;
  deviceId: string;
  sessionId: string;
  intent: RemoteAttentionReadIntent;
  /** Incoming-activity epoch captured when the user marked read; changes supersede replay. */
  incomingEpoch?: number;
  receiptVersion?: number;
}

export interface PendingRemoteScheduleReadReplay {
  deviceId: string;
  sessionId: string;
  runIds: string[];
  /** True when an automation task was marked read offline before its unread run IDs were loaded. */
  needsIndexScan: boolean;
  incomingEpoch?: number;
}

export interface PendingRemoteReadQueue {
  /** Queues a remote session attention clear for replay on reconnect; merges strongest intent. */
  enqueueAttention(deviceId: string, sessionId: string, intent: RemoteAttentionReadIntent, incomingEpoch?: number, receiptVersion?: number): void;
  /** Removes a queued attention clear (e.g., settled, superseded by newer turn, or session deleted). */
  clearAttention(deviceId: string, sessionId: string, receiptId?: number): boolean;
  isCurrentAttention(deviceId: string, sessionId: string, receiptId: number): boolean;
  /** Marks specific automation run IDs optimistically read and optionally queues them for replay. */
  markScheduleRunsRead(
    deviceId: string,
    sessionId: string,
    runIds: readonly string[],
    options?: { pendingReplay?: boolean; needsIndexScan?: boolean; incomingEpoch?: number },
  ): boolean;
  /** Drops a specific pending run ID after host confirmation (keeps local read until index omits it). */
  confirmScheduleRunRead(deviceId: string, runId: string): void;
  /** Removes a run ID from both pending and optimistic sets (on permanent non-transient rejection). */
  revertScheduleRunRead(deviceId: string, runId: string): void;
  /** Returns locally read/pending run IDs for a device so schedule indices hide them immediately. */
  getOptimisticallyReadRunIds(deviceId: string): ReadonlySet<string>;
  /** Prunes settled run IDs no longer present in the host's authoritative unread set. */
  reconcileDeviceUnreadRuns(deviceId: string, authoritativeUnreadRunIds: ReadonlySet<string>): void;
  /** Cancels pending attention/index-scan replays when a newer turn/activity arrives for the session. */
  noteSessionSuperseded(deviceId: string, sessionId: string): void;
  getPendingAttention(deviceId: string): PendingRemoteAttentionReplay[];
  getPendingScheduleReads(deviceId: string): PendingRemoteScheduleReadReplay[];
  clearPendingIndexScan(deviceId: string, sessionId: string): void;
  hasPendingForDevice(deviceId: string): boolean;
  clearDevice(deviceId: string): void;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  reset(): void;
}

interface RemoteAttentionQueueItem<Owner> {
  owner: Owner;
  deviceId: string;
  sessionId: string;
  intent: RemoteAttentionReadIntent;
  incomingEpoch?: number;
  receiptVersion?: number;
  touchedAt: number;
}

interface RemoteScheduleDeviceState<Owner> {
  owner: Owner;
  /** All run IDs suppressed locally (pending + settled awaiting host index refresh). */
  optimisticRunIds: Set<string>;
  /** Run IDs still awaiting network `markRunRead` delivery. */
  pendingRunIdsBySession: Map<string, Set<string>>;
  /** Sessions marked read offline before their schedule index was fetched. */
  pendingIndexScanBySession: Map<string, number | undefined>;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export function createPendingRemoteReadQueue<Owner>(owners: {
  current(): Owner;
  isCurrent(owner: Owner): boolean;
}): PendingRemoteReadQueue {
  const attentionQueue = new Map<string, RemoteAttentionQueueItem<Owner>>();
  const scheduleByDevice = new Map<string, RemoteScheduleDeviceState<Owner>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let touchCounter = 0;

  const sessionKey = (deviceId: string, sessionId: string) => `${deviceId}\u0000${sessionId}`;

  function emit(): void {
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  function pruneOwners(): void {
    for (const [key, item] of attentionQueue) {
      if (!owners.isCurrent(item.owner)) attentionQueue.delete(key);
    }
    for (const [deviceId, state] of scheduleByDevice) {
      if (!owners.isCurrent(state.owner)) scheduleByDevice.delete(deviceId);
    }
  }

  function ensureScheduleDevice(deviceId: string): RemoteScheduleDeviceState<Owner> {
    const existing = scheduleByDevice.get(deviceId);
    if (existing && owners.isCurrent(existing.owner)) return existing;
    const created: RemoteScheduleDeviceState<Owner> = {
      owner: owners.current(),
      optimisticRunIds: new Set(),
      pendingRunIdsBySession: new Map(),
      pendingIndexScanBySession: new Map(),
    };
    scheduleByDevice.set(deviceId, created);
    return created;
  }

  function enqueueAttention(
    deviceId: string,
    sessionId: string,
    intent: RemoteAttentionReadIntent,
    incomingEpoch?: number,
    receiptVersion?: number,
  ): void {
    if (!deviceId || !sessionId) return;
    pruneOwners();
    const key = sessionKey(deviceId, sessionId);
    const prev = attentionQueue.get(key);
    const sameEpoch = prev !== undefined
      && (incomingEpoch === undefined || prev.incomingEpoch === undefined || prev.incomingEpoch === incomingEpoch);
    const mergedIntent: RemoteAttentionReadIntent =
      (sameEpoch && prev?.intent === 'explicit') || intent === 'explicit' ? 'explicit' : 'passive';
    attentionQueue.set(key, {
      owner: owners.current(),
      deviceId,
      sessionId,
      intent: mergedIntent,
      incomingEpoch: incomingEpoch ?? (sameEpoch ? prev?.incomingEpoch : undefined),
      receiptVersion,
      touchedAt: ++touchCounter,
    });
    if (attentionQueue.size > MAX_REMOTE_READ_ENTRIES) {
      const oldest = [...attentionQueue.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
      for (const [k] of oldest) {
        if (attentionQueue.size <= MAX_REMOTE_READ_ENTRIES) break;
        attentionQueue.delete(k);
      }
    }
    emit();
  }

  function isCurrentAttention(deviceId: string, sessionId: string, receiptId: number): boolean {
    const current = attentionQueue.get(sessionKey(deviceId, sessionId));
    return current?.touchedAt === receiptId && owners.isCurrent(current.owner);
  }

  function clearAttention(deviceId: string, sessionId: string, receiptId?: number): boolean {
    if (receiptId !== undefined && !isCurrentAttention(deviceId, sessionId, receiptId)) return false;
    if (!attentionQueue.delete(sessionKey(deviceId, sessionId))) return false;
    emit();
    return true;
  }

  function markScheduleRunsRead(
    deviceId: string,
    sessionId: string,
    runIds: readonly string[],
    options: { pendingReplay?: boolean; needsIndexScan?: boolean; incomingEpoch?: number } = {},
  ): boolean {
    if (!deviceId || !sessionId) return false;
    pruneOwners();
    const state = ensureScheduleDevice(deviceId);
    let changed = false;
    if (runIds.length > 0) {
      let pendingSet = options.pendingReplay ? state.pendingRunIdsBySession.get(sessionId) : undefined;
      for (const runId of runIds) {
        if (!runId) continue;
        if (!state.optimisticRunIds.has(runId)) {
          state.optimisticRunIds.add(runId);
          changed = true;
        }
        if (options.pendingReplay) {
          if (!pendingSet) {
            pendingSet = new Set();
            state.pendingRunIdsBySession.set(sessionId, pendingSet);
          }
          if (!pendingSet.has(runId)) {
            pendingSet.add(runId);
            changed = true;
          }
        }
      }
      if (state.optimisticRunIds.size > MAX_REMOTE_RUN_IDS_PER_DEVICE) {
        const allPending = new Set<string>();
        for (const set of state.pendingRunIdsBySession.values()) {
          for (const id of set) allPending.add(id);
        }
        for (const oldId of state.optimisticRunIds) {
          if (state.optimisticRunIds.size <= MAX_REMOTE_RUN_IDS_PER_DEVICE) break;
          if (!allPending.has(oldId)) state.optimisticRunIds.delete(oldId);
        }
      }
    }
    if (options.needsIndexScan) {
      if (!state.pendingIndexScanBySession.has(sessionId)
        || state.pendingIndexScanBySession.get(sessionId) !== options.incomingEpoch) {
        state.pendingIndexScanBySession.set(sessionId, options.incomingEpoch);
        changed = true;
      }
    }
    if (changed) emit();
    return changed;
  }

  function confirmScheduleRunRead(deviceId: string, runId: string): void {
    const state = scheduleByDevice.get(deviceId);
    if (!state || !owners.isCurrent(state.owner)) return;
    let changed = false;
    for (const [sessionId, set] of state.pendingRunIdsBySession) {
      if (set.delete(runId)) {
        changed = true;
        if (set.size === 0) state.pendingRunIdsBySession.delete(sessionId);
      }
    }
    if (changed) emit();
  }

  function revertScheduleRunRead(deviceId: string, runId: string): void {
    const state = scheduleByDevice.get(deviceId);
    if (!state || !owners.isCurrent(state.owner)) return;
    let changed = state.optimisticRunIds.delete(runId);
    for (const [sessionId, set] of state.pendingRunIdsBySession) {
      if (set.delete(runId)) {
        changed = true;
        if (set.size === 0) state.pendingRunIdsBySession.delete(sessionId);
      }
    }
    if (changed) emit();
  }

  function getOptimisticallyReadRunIds(deviceId: string): ReadonlySet<string> {
    const state = scheduleByDevice.get(deviceId);
    if (!state || !owners.isCurrent(state.owner)) return EMPTY_STRING_SET;
    return state.optimisticRunIds;
  }

  function reconcileDeviceUnreadRuns(deviceId: string, authoritativeUnreadRunIds: ReadonlySet<string>): void {
    const state = scheduleByDevice.get(deviceId);
    if (!state || !owners.isCurrent(state.owner)) return;
    const allPending = new Set<string>();
    for (const set of state.pendingRunIdsBySession.values()) {
      for (const id of set) allPending.add(id);
    }
    let changed = false;
    for (const runId of [...state.optimisticRunIds]) {
      if (!allPending.has(runId) && !authoritativeUnreadRunIds.has(runId)) {
        state.optimisticRunIds.delete(runId);
        changed = true;
      }
    }
    if (state.optimisticRunIds.size === 0
      && state.pendingRunIdsBySession.size === 0
      && state.pendingIndexScanBySession.size === 0) {
      scheduleByDevice.delete(deviceId);
    }
    if (changed) emit();
  }

  function noteSessionSuperseded(deviceId: string, sessionId: string): void {
    let changed = attentionQueue.delete(sessionKey(deviceId, sessionId));
    const state = scheduleByDevice.get(deviceId);
    if (state && owners.isCurrent(state.owner)) {
      changed = state.pendingIndexScanBySession.delete(sessionId) || changed;
    }
    if (changed) emit();
  }

  function getPendingAttention(deviceId: string): PendingRemoteAttentionReplay[] {
    pruneOwners();
    const out: PendingRemoteAttentionReplay[] = [];
    for (const item of attentionQueue.values()) {
      if (item.deviceId === deviceId && owners.isCurrent(item.owner)) {
        out.push({
          receiptId: item.touchedAt,
          deviceId: item.deviceId,
          sessionId: item.sessionId,
          intent: item.intent,
          incomingEpoch: item.incomingEpoch,
          ...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
        });
      }
    }
    return out;
  }

  function getPendingScheduleReads(deviceId: string): PendingRemoteScheduleReadReplay[] {
    pruneOwners();
    const state = scheduleByDevice.get(deviceId);
    if (!state || !owners.isCurrent(state.owner)) return [];
    const sessionIds = new Set<string>([
      ...state.pendingRunIdsBySession.keys(),
      ...state.pendingIndexScanBySession.keys(),
    ]);
    const out: PendingRemoteScheduleReadReplay[] = [];
    for (const sessionId of sessionIds) {
      out.push({
        deviceId,
        sessionId,
        runIds: [...(state.pendingRunIdsBySession.get(sessionId) ?? [])],
        needsIndexScan: state.pendingIndexScanBySession.has(sessionId),
        incomingEpoch: state.pendingIndexScanBySession.get(sessionId),
      });
    }
    return out;
  }

  function clearPendingIndexScan(deviceId: string, sessionId: string): void {
    const state = scheduleByDevice.get(deviceId);
    if (!state || !owners.isCurrent(state.owner)) return;
    if (state.pendingIndexScanBySession.delete(sessionId)) emit();
  }

  function hasPendingForDevice(deviceId: string): boolean {
    if (getPendingAttention(deviceId).length > 0) return true;
    return getPendingScheduleReads(deviceId).length > 0;
  }

  function clearDevice(deviceId: string): void {
    let changed = scheduleByDevice.delete(deviceId);
    for (const [key, item] of attentionQueue) {
      if (item.deviceId === deviceId) {
        attentionQueue.delete(key);
        changed = true;
      }
    }
    if (changed) emit();
  }

  function reset(): void {
    const had = attentionQueue.size > 0 || scheduleByDevice.size > 0;
    attentionQueue.clear();
    scheduleByDevice.clear();
    if (had) emit();
  }

  return {
    enqueueAttention,
    clearAttention,
    isCurrentAttention,
    markScheduleRunsRead,
    confirmScheduleRunRead,
    revertScheduleRunRead,
    getOptimisticallyReadRunIds,
    reconcileDeviceUnreadRuns,
    noteSessionSuperseded,
    getPendingAttention,
    getPendingScheduleReads,
    clearPendingIndexScan,
    hasPendingForDevice,
    clearDevice,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getVersion: () => version,
    reset,
  };
}
