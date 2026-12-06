import { mergeBotGroupMessages } from '@cindy/maker-shared/botGroupPresentation';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
  type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { patchBotGroupMessageAttachments, type BotGroupChangedPayload, type BotGroupDetail, type BotGroupGetResult } from '../../../shared/botGroupChat';

/** Pointer-down live prefetch stays reusable for this window unless invalidated by a push or owner switch. */
const LIVE_PREFETCH_TTL_MS = 5_000;

type LivePrefetch = {
  owner: DataOwnerGeneration;
  startedAt: number;
  settled: boolean;
  promise: Promise<BotGroupGetResult>;
};

type Entry = {
  groupId: string;
  group?: BotGroupDetail;
  latestRead?: symbol;
  pending?: Promise<BotGroupDetail | undefined>;
  cacheMissAt?: number;
  livePrefetch?: LivePrefetch;
};
const entries = new Map<string, Entry>();
let stopOwner: (() => void) | undefined;
let stopListening: (() => void) | undefined;
const cacheKey = (owner: DataOwnerGeneration, groupId: string, direct: boolean) =>
  JSON.stringify([owner.dataOwnerId, owner.generation, groupId, direct]);

export function clearBotGroupDetails() {
  entries.clear();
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

function applyChange(payload: BotGroupChangedPayload) {
  for (const [key, entry] of entries) {
    const group = entry.group;
    if (payload.groupId && entry.groupId !== payload.groupId && group?.id !== payload.groupId) continue;
    // Any room change (including attachment updates) invalidates an unconsumed live prefetch so
    // the mounted view fetches fresh state instead of adopting a pre-push snapshot.
    entry.livePrefetch = undefined;
    entry.cacheMissAt = undefined;
    if (payload.change === 'deleted' || payload.listState?.hidden || (payload.historyRevision && group?.historyRevision !== payload.historyRevision)) {
      entries.delete(key);
    } else if (payload.change === 'attachments' && group && payload.attachments) {
      const updates = new Map(payload.attachments.map(item => [item.id, item]));
      const messages = patchBotGroupMessageAttachments(group.messages, updates);
      if (messages !== group.messages) entry.group = { ...group, messages };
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
      // An isolated delta proves no coverage of the gap before it. Reopen from main in that case.
      if (added.some((item, index) => item.sequence !== ceiling + index + 1)) {
        entries.delete(key);
      } else {
        const page = messages.slice(-100);
        entry.group = { ...group, messages: page, hasMoreBefore: group.hasMoreBefore || messages.length > page.length,
          pageOldestSequence: messages.length > page.length ? page[0]?.sequence : group.pageOldestSequence,
          pageNewestSequence: added.at(-1)?.sequence ?? group.pageNewestSequence };
      }
    } else {
      // An unversioned notification may represent removal or a narrower history.
      // Discard in-flight previews as well, including in windows with no mounted group.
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
  // Keep observing revocations after leaving the room, including in secondary windows.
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

/** The returned writer belongs to this read. Revocation/eviction invalidates its entry identity. */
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
    // A resolved alias cannot safely match a canonical room revocation before its first reply.
    if (group.id === groupId) {
      entry.group = group;
      entry.cacheMissAt = undefined;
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
  if (entry.cacheMissAt !== undefined && Date.now() - entry.cacheMissAt < LIVE_PREFETCH_TTL_MS) {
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

/**
 * 在侧栏主按键按下（pointerDown）时提前发起一次实时 `getBotGroup` 读取，
 * 覆盖本地群聊与服务端群聊（包括首次进入尚无本地磁盘缓存的群聊）；
 * `BotGroupChatView` 挂载后的首轮读取通过 `consumeBotGroupLiveDetail` 直接复用该 Promise，
 * 不产生重复 IPC。任何账号切换、撤销或房间推送都会立即作废未消费的预取。
 */
export function prefetchBotGroupLiveDetail(groupId: string, direct: boolean): void {
  const api = window.electronAPI?.maker;
  if (!api?.getBotGroup) return;
  const owner = getDataOwnerGeneration();
  const key = cacheKey(owner, groupId, direct);
  const entry = entryFor(owner, groupId, direct);
  // 仅对仍在途的预取去重；若上次 pointerDown 已落地但用户取消了点击，新的 pointerDown 应发起最新读取。
  if (
    entry.livePrefetch &&
    !entry.livePrefetch.settled &&
    isDataOwnerGenerationCurrent(entry.livePrefetch.owner) &&
    Date.now() - entry.livePrefetch.startedAt < LIVE_PREFETCH_TTL_MS
  ) {
    return;
  }
  const seenRead = entry.latestRead;
  const promise = api.getBotGroup(groupId, direct ? { conversationKind: 'direct' } : undefined);
  const live: LivePrefetch = { owner, startedAt: Date.now(), settled: false, promise };
  entry.livePrefetch = live;
  void promise.then(
    (result) => {
      live.settled = true;
      if (!isDataOwnerGenerationCurrent(owner) || entries.get(key) !== entry || entry.livePrefetch !== live) {
        return;
      }
      if (!result.ok) {
        entry.livePrefetch = undefined;
        if (result.errorCode === 'NOT_FOUND' || result.errorCode === 'PERMISSION_DENIED') {
          forgetBotGroupDetail(groupId);
        }
        return;
      }
      if (owner.dataOwnerId && result.group.id === groupId && entry.latestRead === seenRead) {
        entry.group = result.group;
        entry.cacheMissAt = undefined;
      }
    },
    () => {
      live.settled = true;
      if (entries.get(key) === entry && entry.livePrefetch === live) {
        entry.livePrefetch = undefined;
      }
    },
  );
}

/** 消费与当前账号代次匹配且未过期／未失效的 pointerDown 实时预取 Promise。 */
export function consumeBotGroupLiveDetail(
  owner: DataOwnerGeneration,
  groupId: string,
  direct: boolean,
): Promise<BotGroupGetResult> | undefined {
  const key = cacheKey(owner, groupId, direct);
  const entry = entries.get(key);
  const live = entry?.livePrefetch;
  if (!entry || !live) return undefined;
  entry.livePrefetch = undefined;
  if (
    !isDataOwnerGenerationCurrent(owner) ||
    live.owner.dataOwnerId !== owner.dataOwnerId ||
    live.owner.generation !== owner.generation ||
    Date.now() - live.startedAt >= LIVE_PREFETCH_TTL_MS
  ) {
    return undefined;
  }
  return live.promise;
}
