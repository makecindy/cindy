import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  emptyBuddySets,
  normalizeBuddySets,
  parseBuddySets,
  serializeBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';

/**
 * 「伙伴集」是纯本机展示偏好:按账号存在这台手机上,不跨电脑同步、不进伙伴资料。
 * 只持久化用户 override(稀疏记录):空状态删 key,不把默认配置复制进用户配置
 * (docs/dev-rules/configuration-and-overrides.md §2)。
 */
const BUDDY_SETS_PREFIX = 'cindy.mobile.home.buddySets.v1.';

interface PendingWrite {
  owner: string;
  state: BuddySetsState;
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

/**
 * One serialized write reservation per owner, with one mutable latest snapshot.
 * A burst of collapse/expand saves replaces that snapshot instead of appending
 * stale whole-state writes; every caller of the reservation shares one bounded
 * promise. Reads join the same short operation tail, so cold start sees every
 * write accepted before it without starting a write from the read path.
 */
let operationTail: Promise<void> = Promise.resolve();
const pendingByOwner = new Map<string, PendingWrite>();

function deferredWrite(owner: string, state: BuddySetsState): PendingWrite {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { owner, state, promise, resolve, reject };
}

async function writeRecord(owner: string, state: BuddySetsState): Promise<void> {
  const key = BUDDY_SETS_PREFIX + encodeURIComponent(owner);
  const serialized = serializeBuddySets(normalizeBuddySets(state));
  // 空状态 = 没有 override:删 key,而不是落一份默认配置。
  if (!serialized) await AsyncStorage.removeItem(key);
  else await AsyncStorage.setItem(key, serialized);
}

function reserveWrite(entry: PendingWrite): void {
  const previous = operationTail;
  const run = previous.then(() => {
    // A save arriving from here on reserves the next write; until this callback
    // runs, callers keep replacing this reservation's latest snapshot.
    if (pendingByOwner.get(entry.owner) === entry) pendingByOwner.delete(entry.owner);
    return writeRecord(entry.owner, entry.state);
  });
  const tracked = run.then(
    () => { entry.resolve(); },
    (error: unknown) => { entry.reject(error); },
  ).then(() => undefined, () => undefined);
  operationTail = tracked;
}

export function readBuddySets(owner: string): Promise<BuddySetsState> {
  if (!owner) return Promise.resolve(emptyBuddySets());
  const previous = operationTail;
  const run = previous.then(async () => {
    // 读失败必须 reject,不能当成空记录回头覆盖仍然有效的 blob。
    const raw = await AsyncStorage.getItem(BUDDY_SETS_PREFIX + encodeURIComponent(owner));
    return parseBuddySets(raw);
  });
  // Later writes stay behind this read, but a failed read must not poison them.
  operationTail = run.then(() => undefined, () => undefined);
  return run;
}

export function saveBuddySets(owner: string, state: BuddySetsState): Promise<void> {
  if (!owner) return Promise.resolve();
  const next = normalizeBuddySets(state);
  let pending = pendingByOwner.get(owner);
  if (pending) {
    pending.state = next;
  } else {
    pending = deferredWrite(owner, next);
    pendingByOwner.set(owner, pending);
    reserveWrite(pending);
  }
  return pending.promise;
}

export const __testing = { prefix: BUDDY_SETS_PREFIX };
