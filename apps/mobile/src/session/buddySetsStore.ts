import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  emptyBuddySets,
  normalizeBuddySets,
  parseBuddySets,
  serializeBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';

const BUDDY_SETS_PREFIX = 'cindy.mobile.home.buddySets.v1.';

interface PendingWrite {
  owner: string;
  state: BuddySetsState;
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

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
  if (!serialized) await AsyncStorage.removeItem(key);
  else await AsyncStorage.setItem(key, serialized);
}

function reserveWrite(entry: PendingWrite): void {
  const previous = operationTail;
  const run = previous.then(() => {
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
    const raw = await AsyncStorage.getItem(BUDDY_SETS_PREFIX + encodeURIComponent(owner));
    return parseBuddySets(raw);
  });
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
