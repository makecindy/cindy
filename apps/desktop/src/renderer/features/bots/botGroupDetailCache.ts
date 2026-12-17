import { mergeBotGroupMessages, mergeBotGroupPlans } from '@cindy/maker-shared/botGroupPresentation';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
  type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { patchBotGroupMessageAttachments, type BotGroupChangedPayload, type BotGroupDetail } from '../../../shared/botGroupChat';

const CACHE_MISS_TTL_MS = 5_000;

type Entry = {
  groupId: string;
  group?: BotGroupDetail;
  latestRead?: symbol;
  pending?: Promise<BotGroupDetail | undefined>;
  cacheMissAt?: number;
};
const entries = new Map<string, Entry>();
const subscribers = new Map<string, Set<(group: BotGroupDetail) => void>>();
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
): () => void {
  const owner = getDataOwnerGeneration();
  const restore: Array<() => void> = [];
  const ownerPrefix = JSON.stringify([owner.dataOwnerId, owner.generation]).slice(0, -1) + ',';
  for (const [key, entry] of entries) {
    if (!key.startsWith(ownerPrefix)) continue;
    if (entry.groupId !== groupId && entry.group?.id !== groupId) continue;
    const group = entry.group;
    if (!group) continue;
    let next = group;
    if (patch.readSeq && /^\d+$/.test(patch.readSeq)) {
      const prevSeq = group.readSequence && /^\d+$/.test(group.readSequence) ? group.readSequence : '0';
      if (BigInt(patch.readSeq) > BigInt(prevSeq)) {
        next = { ...next, readSequence: patch.readSeq };
      }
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
    if (next !== group) {
      entry.group = next;
      restore.push(() => {
        if (entries.get(key) === entry && entry.group === next) entry.group = group;
      });
    }
  }
  return () => {
    if (isDataOwnerGenerationCurrent(owner)) for (const rollback of restore) rollback();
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
        notifyDetail(key, entry.group);
      }
    } else {
      entries.delete(key);
    }
  }
}

function entryFor(owner: DataOwnerGeneration, groupId: string, direct: boolean) {
  const key = cacheKey(owner, groupId, direct);
  const entry = entries.get(key) ?? { groupId };
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > 24) entries.delete(entries.keys().next().value!);
  stopOwner ??= subscribeDataOwnerGeneration(clearBotGroupDetails);
  stopListening ??= window.electronAPI?.maker?.onBotGroupChanged?.((payload, stamp) => {
    if (isDataOwnerPushCurrent(stamp)) applyChange(payload);
  });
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
      let cached = group;
      if (entry.group && entry.group.id === groupId
        && (!group.historyRevision || group.historyRevision === entry.group.historyRevision)) {
        const nextCeiling = group.pageNewestSequence
          ?? group.messages.reduce((max, message) => Math.max(max, message.sequence), Number.NEGATIVE_INFINITY);
        const updates = group.messageUpdates?.length
          ? new Map(group.messageUpdates.map(message => [message.id, message]))
          : null;
        const newerTail = entry.group.messages
          .filter(message => message.sequence > nextCeiling)
          .map(message => updates?.get(message.id) ?? message);
        if (newerTail.length > 0) {
          const previousFloor = entry.group.pageOldestSequence
            ?? entry.group.messages.reduce((min, message) => Math.min(min, message.sequence), Infinity);
          const disjointStalePage = (Number.isFinite(previousFloor) && Number.isFinite(nextCeiling) && nextCeiling + 1 < previousFloor)
            || (group.messages.length === 0 && group.pageNewestSequence === undefined);
          if (disjointStalePage) {
            const messages = updates?.size
              ? entry.group.messages.map(message => updates.get(message.id) ?? message)
              : entry.group.messages;
            const openPlanId = group.openPlan?.id;
            const openPlan = openPlanId && !entry.group.plans.some(plan => plan.id === openPlanId)
              ? group.plans.find(plan => plan.id === openPlanId)
              : undefined;
            cached = {
              ...group,
              messages,
              plans: openPlan ? [...entry.group.plans, openPlan] : entry.group.plans,
              hasMoreBefore: entry.group.hasMoreBefore,
              pageOldestSequence: entry.group.pageOldestSequence,
              pageNewestSequence: entry.group.pageNewestSequence,
            };
          } else {
            const merged = mergeBotGroupMessages(group.messages, newerTail);
            const page = merged.slice(-100);
            const retainedPlanIds = new Set(
              page.filter(message => message.sequence > nextCeiling)
                .map(message => message.planId)
                .filter((id): id is string => !!id),
            );
            const groupPlanIds = retainedPlanIds.size > 0 ? new Set(group.plans.map(plan => plan.id)) : null;
            const retainedPlans = retainedPlanIds.size > 0
              ? entry.group.plans.filter(plan => retainedPlanIds.has(plan.id) && !groupPlanIds!.has(plan.id))
              : [];
            cached = {
              ...group,
              messages: page,
              plans: retainedPlans.length > 0 ? mergeBotGroupPlans(group.plans, retainedPlans) : group.plans,
              hasMoreBefore: group.hasMoreBefore || merged.length > page.length,
              pageOldestSequence: merged.length > page.length ? page[0]?.sequence : group.pageOldestSequence,
              pageNewestSequence: group.pageNewestSequence !== undefined
                ? Math.max(group.pageNewestSequence, page.at(-1)?.sequence ?? group.pageNewestSequence)
                : undefined,
            };
          }
        }
      }
      entry.group = cached;
      entry.cacheMissAt = undefined;
      notifyDetail(key, cached);
    }
  };
}

export function preloadBotGroupDetail(groupId: string, direct: boolean): Promise<BotGroupDetail | undefined> {
  const api = window.electronAPI?.maker;
  if (!api?.getBotGroup) return Promise.resolve(undefined);
  const owner = getDataOwnerGeneration();
  const key = cacheKey(owner, groupId, direct);
  const entry = entryFor(owner, groupId, direct);
  if (entry.group) return Promise.resolve(entry.group);
  if (entry.pending) return entry.pending;
  if (entry.cacheMissAt !== undefined && Date.now() - entry.cacheMissAt < CACHE_MISS_TTL_MS) {
    return Promise.resolve(undefined);
  }
  entry.pending = api.getBotGroup(groupId, { cacheOnly: true, ...(direct ? { conversationKind: 'direct' } : {}) })
    .then(result => {
      if (!isDataOwnerGenerationCurrent(owner) || entries.get(key) !== entry) return undefined;
      if (!result.ok) {
        entry.cacheMissAt = Date.now();
        return undefined;
      }
      entry.cacheMissAt = undefined;
      if (!owner.dataOwnerId || result.group.id !== groupId) return result.group;
      return entry.group ??= result.group;
    }).catch(() => undefined).finally(() => { entry.pending = undefined; });
  return entry.pending;
}
