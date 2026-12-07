import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  emptyBuddySets,
  normalizeBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';
import { getHomeViewSession, useRetainedHomeState, type HomeViewSession } from './homeViewSession';
import { readBuddySets, saveBuddySets } from './buddySetsStore';

export type BuddySetsStatus = 'loading' | 'ready' | 'error';

interface Load {
  promise: Promise<BuddySetsState>;
  value?: BuddySetsState;
  applied: boolean;
}

const loads = new WeakMap<HomeViewSession, Map<string, Load>>();

const STATUS_PREFIX = 'buddySetsStatus:';
const SAVE_FAILED_PREFIX = 'buddySetsSaveFailed:';
const GENERATION_PREFIX = 'buddySetsGeneration:';
const keyFor = (prefix: string, owner: string): string => prefix + encodeURIComponent(owner);

function loadFor(session: HomeViewSession, owner: string): Load {
  let byOwner = loads.get(session);
  if (!byOwner) {
    byOwner = new Map();
    loads.set(session, byOwner);
  }
  let load = byOwner.get(owner);
  if (!load) {
    load = { promise: readBuddySets(owner), applied: false };
    byOwner.set(owner, load);
  }
  return load;
}

function persist(session: HomeViewSession, owner: string, state: BuddySetsState): void {
  void saveBuddySets(owner, state).then(
    () => { session.write(keyFor(SAVE_FAILED_PREFIX, owner), false); },
    () => { session.write(keyFor(SAVE_FAILED_PREFIX, owner), true); },
  );
}

export function useBuddySets(owner: string): [
  BuddySetsState,
  (next: BuddySetsState | ((current: BuddySetsState) => BuddySetsState)) => BuddySetsState | null,
  BuddySetsStatus,
  () => void,
  boolean,
  () => void,
] {
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const session = getHomeViewSession();
  const statusKey = keyFor(STATUS_PREFIX, owner);
  const saveFailedKey = keyFor(SAVE_FAILED_PREFIX, owner);
  const generationKey = keyFor(GENERATION_PREFIX, owner);

  const subscribeStatus = useCallback((listener: () => void) => session.subscribe(statusKey, listener), [session, statusKey]);
  const readStatus = useCallback(() => session.read(statusKey, owner ? 'loading' : 'ready') as BuddySetsStatus, [session, statusKey, owner]);
  const status = useSyncExternalStore(subscribeStatus, readStatus, readStatus);
  const statusRef = useRef(status);
  statusRef.current = status;

  const subscribeSaveFailed = useCallback((listener: () => void) => session.subscribe(saveFailedKey, listener), [session, saveFailedKey]);
  const readSaveFailed = useCallback(() => session.read(saveFailedKey, false) as boolean, [session, saveFailedKey]);
  const saveFailed = useSyncExternalStore(subscribeSaveFailed, readSaveFailed, readSaveFailed);

  const subscribeGeneration = useCallback((listener: () => void) => session.subscribe(generationKey, listener), [session, generationKey]);
  const readGeneration = useCallback(() => session.read(generationKey, 0) as number, [session, generationKey]);
  const generation = useSyncExternalStore(subscribeGeneration, readGeneration, readGeneration);

  const [state, setState] = useRetainedHomeState<BuddySetsState>(
    session,
    'buddySets',
    emptyBuddySets(),
    (next) => {
      const activeOwner = ownerRef.current;
      if (activeOwner && statusRef.current === 'ready') {
        persist(getHomeViewSession(), activeOwner, next);
      }
    },
  );

  useEffect(() => {
    const active = getHomeViewSession();
    if (!owner) {
      active.write(statusKey, 'ready');
      return undefined;
    }
    const load = loadFor(active, owner);
    const applyIfReady = (stored: BuddySetsState) => {
      if (load.applied) return;
      load.applied = true;
      active.write('buddySets', stored);
    };
    const settled = active.read(statusKey, 'loading') as BuddySetsStatus;
    if (settled === 'ready' && load.value !== undefined) {
      applyIfReady(load.value);
      return undefined;
    }
    if (settled === 'error') return undefined;
    active.write(statusKey, 'loading');
    void load.promise.then((stored) => {
      load.value = stored;
      if (getHomeViewSession() !== active) return;
      applyIfReady(stored);
      active.write(statusKey, 'ready');
    }).catch(() => {
      if (getHomeViewSession() !== active) return;
      active.write(statusKey, 'error');
    });
    return undefined;
  }, [owner, generation, statusKey]);

  const update = useCallback((input: BuddySetsState | ((current: BuddySetsState) => BuddySetsState)) => {
    if (getHomeViewSession() !== session || statusRef.current !== 'ready') return null;
    const current = session.read('buddySets', emptyBuddySets);
    const changed = typeof input === 'function' ? input(current) : input;
    if (changed === current) return current;
    const next = normalizeBuddySets(changed);
    setState(next);
    return next;
  }, [session, setState]);

  const retry = useCallback(() => {
    const active = getHomeViewSession();
    const activeOwner = ownerRef.current;
    if (!activeOwner) return;
    loads.get(active)?.delete(activeOwner);
    active.write(keyFor(SAVE_FAILED_PREFIX, activeOwner), false);
    active.write(keyFor(GENERATION_PREFIX, activeOwner), active.read(keyFor(GENERATION_PREFIX, activeOwner), 0) + 1);
    active.write(keyFor(STATUS_PREFIX, activeOwner), 'loading');
  }, []);

  const retrySave = useCallback(() => {
    const active = getHomeViewSession();
    const activeOwner = ownerRef.current;
    if (!activeOwner || statusRef.current !== 'ready') return;
    persist(active, activeOwner, active.read('buddySets', emptyBuddySets()) as BuddySetsState);
  }, []);

  return [owner ? state : emptyBuddySets(), update, status, retry, saveFailed, retrySave];
}
