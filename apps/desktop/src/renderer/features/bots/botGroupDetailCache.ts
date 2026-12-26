import { mergeBotGroupMessages } from '@cindy/maker-shared/botGroupPresentation';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
  type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { patchBotGroupMessageAttachments, type BotGroupChangedPayload, type BotGroupDetail } from '../../../shared/botGroupChat';

const CACHE_MISS_TTL_MS = 5_000;

type ReadLedger = { floor?: string; pending: Set<{ seq: string }> };

const raiseRead = (read: string | undefined, seq: string) =>
  BigInt(seq) > BigInt(read && /^\d+$/.test(read) ? read : '0') ? seq : read;
const ledgerRead = (ledger: ReadLedger) =>
  [...ledger.pending].reduce((read, request) => raiseRead(read, request.seq), ledger.floor);

type Entry = {
  groupId: string;
  group?: BotGroupDetail;
  stale?: boolean;
  latestRead?: symbol;
  pending?: Promise<BotGroupDetail | undefined>;
  cacheMissAt?: number;
  read?: ReadLedger;
};
const entries = new Map<string, Entry>();
const subscribers = new Map<string, Set<(group: BotGroupDetail) => void>>();
const changeListeners = new Set<(payload: BotGroupChangedPayload) => void>();
let stopOwner: (() => void) | undefined;
let stopListening: (() => void) | undefined;
const cacheKey = (owner: DataOwnerGeneration, groupId: string, direct: boolean) =>
  JSON.stringify([owner.dataOwnerId, owner.generation, groupId, direct]);

function notifyDetail(key: string, group: BotGroupDetail) {
  const bucket = subscribers.get(key);
  if (!bucket) return;
  for (const listener of [...bucket]) listener(group);
}

export function clearBotGroupDetails() {
  entries.clear();
  subscribers.clear();
  changeListeners.clear();
  stopListening?.();
  stopListening = undefined;
  stopOwner?.();
  stopOwner = undefined;
}

export function forgetBotGroupDetail(groupId: string) {
  for (const [key, entry] of entries) {
    if (entry.groupId === groupId || entry.group?.id === groupId) entries.delete(key);
  }
}

export function patchBotGroupDetailRead(
  groupId: string,
  patch: {
    readSeq?: string;
    clearedThreadRootId?: string;
  },
): (ok: boolean) => void {
  const owner = getDataOwnerGeneration();
  const settles: Array<(ok: boolean) => void> = [];
  const ownerPrefix = JSON.stringify([owner.dataOwnerId, owner.generation]).slice(0, -1) + ',';
  for (const [key, entry] of entries) {
    if (!key.startsWith(ownerPrefix)) continue;
    if (entry.groupId !== groupId && entry.group?.id !== groupId) continue;
    const group = entry.group;
    if (!group) continue;
    let next = group;
    if (patch.readSeq && /^\d+$/.test(patch.readSeq)) {
      const ledger: ReadLedger = entry.read && ledgerRead(entry.read) === group.readSequence
        ? entry.read : { floor: group.readSequence, pending: new Set() };
      const request = { seq: patch.readSeq };
      ledger.pending.add(request);
      entry.read = ledger;
      const readSequence = raiseRead(group.readSequence, request.seq);
      if (readSequence !== group.readSequence) next = { ...next, readSequence };
      settles.push(ok => {
        const current = entry.group;
        if (entries.get(key) !== entry || entry.read !== ledger || !current || !ledger.pending.has(request)) return;
        if (current.readSequence !== ledgerRead(ledger)) {
          entry.read = undefined;
          return;
        }
        ledger.pending.delete(request);
        if (ok) ledger.floor = raiseRead(ledger.floor, request.seq);
        const settled = ledgerRead(ledger);
        if (settled !== current.readSequence) entry.group = { ...current, readSequence: settled };
        if (!ledger.pending.size) entry.read = undefined;
      });
    }
    if (patch.clearedThreadRootId) {
      const rootId = patch.clearedThreadRootId;
      if (next.threads?.some(thread => thread.rootId === rootId && (thread.unread.count > 0 || thread.unread.mentioned))) {
        next = {
          ...next,
          threads: next.threads.map(thread =>
            thread.rootId === rootId
              ? { ...thread, unread: { count: 0, mentioned: false } }
              : thread,
          ),
        };
      }
      if (next.messages.some(message => message.id === rootId && message.threadUnread && (message.threadUnread.count > 0 || message.threadUnread.mentioned))) {
        next = {
          ...next,
          messages: next.messages.map(message =>
            message.id === rootId && message.threadUnread
              ? { ...message, threadUnread: { count: 0, mentioned: false } }
              : message,
          ),
        };
      }
    }
    if (next !== group) entry.group = next;
  }
  return ok => {
    if (isDataOwnerGenerationCurrent(owner)) for (const settle of settles) settle(ok);
  };
}

function applyChange(payload: BotGroupChangedPayload) {
  for (const [key, entry] of entries) {
    const group = entry.group;
    if (payload.groupId && entry.groupId !== payload.groupId && group?.id !== payload.groupId) continue;
    entry.cacheMissAt = undefined;
    if (payload.change === 'deleted' || payload.listState?.hidden || (payload.historyRevision && group?.historyRevision !== payload.historyRevision)) {
      entries.delete(key);
    } else if (payload.change === 'attachments' && group && payload.attachments) {
      const updates = new Map(payload.attachments.map(item => [item.id, item]));
      const messages = patchBotGroupMessageAttachments(group.messages, updates);
      if (messages !== group.messages) {
        entry.group = { ...group, messages };
        notifyDetail(key, entry.group);
      }
    } else if (group && payload.messages?.length && payload.historyRevision && payload.historyRevision === group.historyRevision) {
      const floor = group.hasMoreBefore ? (group.pageOldestSequence ?? group.messages[0]?.sequence) : undefined;
      const existingIds = new Set(group.messages.map(item => item.id));
      const delta = payload.messages.filter(item =>
        !item.threadRootId && item.kind !== 'plan'
        && (floor === undefined || item.sequence >= floor || existingIds.has(item.id)),
      );
      if (!delta.length) continue;
      const ceiling = group.pageNewestSequence ?? group.messages.at(-1)?.sequence ?? 0;
      const messages = mergeBotGroupMessages(group.messages, delta);
      const added = messages.filter(item => item.sequence > ceiling);
      if (added.some((item, index) => item.sequence !== ceiling + index + 1)) {
        entries.delete(key);
      } else {
        const page = messages.slice(-100);
        entry.group = { ...group, messages: page, hasMoreBefore: group.hasMoreBefore || messages.length > page.length,
          pageOldestSequence: messages.length > page.length ? page[0]?.sequence : group.pageOldestSequence,
          pageNewestSequence: added.at(-1)?.sequence ?? group.pageNewestSequence };
        // An inline message cannot refresh stale group metadata.
        notifyDetail(key, entry.group);
      }
    } else if (group && (payload.change === 'messages' || payload.change === 'updated' || payload.change === 'round' || payload.change === 'plan')) {
      entry.stale = true;
    } else {
      entries.delete(key);
    }
  }
}

function listenForChanges() {
  stopOwner ??= subscribeDataOwnerGeneration(clearBotGroupDetails);
  stopListening ??= window.electronAPI?.maker?.onBotGroupChanged?.((payload, stamp) => {
    if (!isDataOwnerPushCurrent(stamp)) return;
    // Readers must see the result of applying this push, including evictions.
    applyChange(payload);
    for (const listener of [...changeListeners]) listener(payload);
  });
}

export function subscribeBotGroupDetailChanges(listener: (payload: BotGroupChangedPayload) => void) {
  listenForChanges();
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
    if (!changeListeners.size && !entries.size) {
      stopListening?.();
      stopListening = undefined;
    }
  };
}

function entryFor(owner: DataOwnerGeneration, groupId: string, direct: boolean) {
  const key = cacheKey(owner, groupId, direct);
  const entry = entries.get(key) ?? { groupId };
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > 24) entries.delete(entries.keys().next().value!);
  listenForChanges();
  return entry;
}

export function cachedBotGroupDetail(groupId: string, direct: boolean) {
  const owner = getDataOwnerGeneration();
  const key = cacheKey(owner, groupId, direct);
  const entry = entries.get(key);
  if (!entry?.group) return undefined;
  entries.delete(key);
  entries.set(key, entry);
  return entry.group;
}

export function isBotGroupDetailStale(groupId: string, direct: boolean) {
  return Boolean(entries.get(cacheKey(getDataOwnerGeneration(), groupId, direct))?.stale);
}

export function subscribeBotGroupDetail(groupId: string, direct: boolean, listener: (group: BotGroupDetail) => void): () => void {
  stopOwner ??= subscribeDataOwnerGeneration(clearBotGroupDetails);
  const owner = getDataOwnerGeneration();
  const key = cacheKey(owner, groupId, direct);
  let bucket = subscribers.get(key);
  if (!bucket) {
    bucket = new Set();
    subscribers.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = subscribers.get(key);
    if (!current) return;
    current.delete(listener);
    if (!current.size) subscribers.delete(key);
  };
}

export function beginBotGroupDetailRead(owner: DataOwnerGeneration, groupId: string, direct: boolean) {
  const entry = entryFor(owner, groupId, direct);
  const key = cacheKey(owner, groupId, direct);
  const request = Symbol();
  entry.latestRead = request;
  return (group: BotGroupDetail) => {
    if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner) || entries.get(key) !== entry || entry.latestRead !== request) return;
    for (const [otherKey, other] of entries) {
      if (other !== entry && other.groupId === groupId && other.group && group.historyRevision !== other.group.historyRevision) {
        entries.delete(otherKey);
      }
    }
    if (group.id === groupId) {
      entry.group = group;
      entry.stale = false;
      entry.read = undefined;
      entry.cacheMissAt = undefined;
      notifyDetail(key, group);
    }
  };
}

export function preloadBotGroupDetail(groupId: string, direct: boolean): Promise<BotGroupDetail | undefined> {
  const api = window.electronAPI?.maker;
  if (!api?.getBotGroup) return Promise.resolve(undefined);
  const owner = getDataOwnerGeneration();
  const key = cacheKey(owner, groupId, direct);
  const entry = entryFor(owner, groupId, direct);
  if (entry.group && !entry.stale) return Promise.resolve(entry.group);
  if (entry.pending) return entry.pending;
  if (entry.cacheMissAt !== undefined && Date.now() - entry.cacheMissAt < CACHE_MISS_TTL_MS) {
    return Promise.resolve(entry.group);
  }
  entry.pending = api.getBotGroup(groupId, { cacheOnly: true, ...(direct ? { conversationKind: 'direct' } : {}) })
    .then(result => {
      if (!isDataOwnerGenerationCurrent(owner) || entries.get(key) !== entry) return undefined;
      if (!result.ok) {
        entry.cacheMissAt = Date.now();
        return entry.group;
      }
      entry.cacheMissAt = undefined;
      if (!owner.dataOwnerId || result.group.id !== groupId) return result.group;
      if (!entry.group || entry.stale) {
        entry.group = result.group;
        entry.stale = false;
      }
      return entry.group;
    }).catch(() => entry.group).finally(() => { entry.pending = undefined; });
  return entry.pending;
}
