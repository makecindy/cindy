import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { invalidateMobileAuthOwnerForSwitch, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  __testing,
  clearMessageReadingPositions,
  clearPersistedMessageReadingPositions,
  flushMessageReadingPositions,
  hydrateMessageReadingPositions,
  installMessageReadingPositionStorage,
  messageReadingPosition,
  observeMessageReadingPosition,
  shouldRestoreMobileReadingPosition,
} from '../session/messageReadingPosition';

const position = { anchor: { key: 'message-4', viewportOffset: -32 }, atEnd: false };
describe('recent message reading positions', () => {
  beforeEach(() => {
    installMessageReadingPositionStorage(undefined);
    setMobileAuthOwner('reader');
    clearMessageReadingPositions();
  });
  afterEach(() => {
    installMessageReadingPositionStorage(undefined);
  });
  it('restores synchronously without sharing between devices or tasks', () => {
    messageReadingPosition('a', 'task').write(position);
    expect(messageReadingPosition('a', 'task').read()).toEqual(position);
    expect(messageReadingPosition('b', 'task').read()).toBeUndefined();
    expect(messageReadingPosition('a', 'other').read()).toBeUndefined();
  });
  it('drops bookmarks on account changes and rejects writes from the old page', () => {
    const old = messageReadingPosition('a', 'task'); old.write(position);
    setMobileAuthOwner('other'); old.write(position);
    expect(old.read()).toBeUndefined();
    expect(messageReadingPosition('a', 'task').read()).toBeUndefined();
  });
  it('does not resurrect a bookmark after task invalidation', () => {
    const old = messageReadingPosition('a', 'task'); old.write(position);
    clearMessageReadingPositions('a', 'task'); old.write(position);
    expect(messageReadingPosition('a', 'task').read()).toBeUndefined();
  });
  it('renews only the observed task on history reset and rejects late callbacks across resets and accounts', async () => {
    const observer = observeMessageReadingPosition('a', 'task');
    const previous = observer.getSnapshot();
    previous.write(position);
    const reset = (device: string, session: string) =>
      clearMessageReadingPositions(device, session, { keepObservers: true });
    reset('a', 'task');
    const active = observer.getSnapshot();
    expect(active).not.toBe(previous);
    expect(active.read()).toBeUndefined();
    let notifications = 0;
    const release = observer.subscribe(() => { notifications++; });
    try {
      reset('b', 'task');
      reset('a', 'other');
      expect(observer.getSnapshot()).toBe(active);
      const next = { anchor: { key: 'after', viewportOffset: -12 }, atEnd: false };
      const late = Promise.resolve().then(() => previous.write(position));
      active.write(next);
      expect(messageReadingPosition('a', 'task').read()).toBe(next);
      await late;
      expect(messageReadingPosition('a', 'task').read()).toBe(next);
      reset('a', 'task');
      expect(notifications).toBe(1);
      const last = observer.getSnapshot();
      setMobileAuthOwner('next-reader');
      reset('a', 'task');
      last.write(position);
      observer.getSnapshot().write(next);
      expect(messageReadingPosition('a', 'task').read()).toBeUndefined();
      expect(notifications).toBe(1);
    } finally {
      release();
    }
  });
  it('bounds retention to eight recent tasks and preserves explicit follow-latest', () => {
    const old = messageReadingPosition('a', 'old'); old.write(position);
    for (let i = 0; i < 8; i++) messageReadingPosition('a', String(i)).write(position);
    expect(old.read()).toBeUndefined();
    messageReadingPosition('a', '7').write({ anchor: null, atEnd: true });
    expect(messageReadingPosition('a', '7').read()).toEqual({ anchor: null, atEnd: true });
  });
  it('invalidates saved reading bookmarks when newer tail messages arrived', () => {
    const withTail = { ...position, readingTail: { clientId: 'message-9' } };
    const bookmark = messageReadingPosition('a', 'task');
    bookmark.write({ ...withTail, readingTail: { ...withTail.readingTail, hasEarlier: () => true } });
    expect(bookmark.read()).toEqual(withTail);
    expect(shouldRestoreMobileReadingPosition(withTail, { clientId: 'message-9' })).toBe(true);
    expect(shouldRestoreMobileReadingPosition(withTail, undefined)).toBe(true);
    expect(shouldRestoreMobileReadingPosition(withTail, { clientId: 'message-10' })).toBe(false);
    expect(shouldRestoreMobileReadingPosition({ anchor: null, atEnd: true }, { clientId: 'message-9' })).toBe(false);
    expect(shouldRestoreMobileReadingPosition(position, { clientId: 'message-10' })).toBe(true);
  });
  it('drops a saved place before syncing only when the cached history proves a newer reply', () => {
    const saved = { ...position, readingTail: { clientId: 'message-9', precedingClientId: 'message-8' } };
    const restores = (tail?: Parameters<typeof shouldRestoreMobileReadingPosition>[1]) =>
      shouldRestoreMobileReadingPosition(saved, tail, false);
    expect(restores({ clientId: 'message-10', precedingClientId: 'message-9' })).toBe(false);
    expect(restores({ clientId: 'message-12', hasEarlier: earlier => earlier.clientId === 'message-9' })).toBe(false);
    expect(restores({ clientId: 'message-12', hasEarlier: () => false })).toBe(true);
    expect(restores({ clientId: 'message-8' })).toBe(true);
    expect(restores({ clientId: 'message-9' })).toBe(true);
    expect(restores(undefined)).toBe(true);
  });
  it('persists bookmarks across restarts, preserves reading tail metadata, and clears on logout/switch', async () => {
    const store = new Map<string, string>();
    const port = {
      getItem: async (k: string) => store.get(k) ?? null,
      setItem: async (k: string, v: string) => { store.set(k, v); },
      removeItem: async (k: string) => { store.delete(k); },
      getAllKeys: async () => [...store.keys()],
    };
    installMessageReadingPositionStorage(port);
    setMobileAuthOwner('account-a');
    const saved = {
      anchor: {
        key: 'message-12',
        identityKey: 'msg:c-12',
        viewportOffset: -48,
        fallbacks: [
          { key: 'work-11', identityKey: 'work:11', viewportOffset: -120 },
          { key: 'message-10', viewportOffset: -200 },
        ],
      },
      atEnd: false,
      readingTail: {
        clientId: 'c-20',
        storedId: 's-20',
        precedingClientId: 'c-19',
        range: { key: 'work-1', firstId: 'm-1', count: 4 },
      },
    };
    messageReadingPosition('dev-1', 'task-1').write(saved);
    await flushMessageReadingPositions();
    expect(store.size).toBe(1);

    setMobileAuthOwner(null);
    setMobileAuthOwner('account-a');
    const preHydratedHandle = messageReadingPosition('dev-1', 'task-1');
    expect(preHydratedHandle.read()).toBeUndefined();
    const live = { anchor: { key: 'live-1', viewportOffset: 0 }, atEnd: false };
    messageReadingPosition('dev-1', 'task-live').write(live);
    await hydrateMessageReadingPositions();
    expect(preHydratedHandle.read()).toEqual(saved);
    expect(messageReadingPosition('dev-1', 'task-1').read()).toEqual(saved);
    expect(messageReadingPosition('dev-1', 'task-live').read()).toEqual(live);

    setMobileAuthOwner('account-a', 'cn');
    await hydrateMessageReadingPositions();
    expect(messageReadingPosition('dev-1', 'task-1').read()).toBeUndefined();

    setMobileAuthOwner('account-b');
    await hydrateMessageReadingPositions();
    expect(messageReadingPosition('dev-1', 'task-1').read()).toBeUndefined();

    await clearPersistedMessageReadingPositions();
    expect(store.size).toBe(0);
  });

  it.each([false, true])('persists untouched bookmarks and honors live changes when a flush overlaps hydration (with writes=%s)', async (withWrites) => {
    let persisted: string | null = null;
    let finishRead!: (value: string | null) => void;
    const pendingRead = new Promise<string | null>((resolve) => { finishRead = resolve; });
    const storage = {
      getItem: async () => persisted,
      setItem: async (_key: string, value: string) => { persisted = value; },
      removeItem: async () => { persisted = null; },
      getAllKeys: async () => [],
    };
    installMessageReadingPositionStorage(storage);
    for (const task of ['untouched', 'updated', 'cleared']) messageReadingPosition('dev', task).write(position);
    await flushMessageReadingPositions();

    setMobileAuthOwner(null);
    setMobileAuthOwner('reader');
    installMessageReadingPositionStorage({ ...storage, getItem: () => pendingRead });
    const hydration = hydrateMessageReadingPositions();
    const latest = { anchor: null, atEnd: true };
    if (withWrites) {
      messageReadingPosition('dev', 'updated').write(latest);
      messageReadingPosition('dev', 'new').write(latest);
    }
    clearMessageReadingPositions('dev', 'cleared');
    const flush = flushMessageReadingPositions();
    finishRead(persisted);
    await Promise.all([hydration, flush]);

    setMobileAuthOwner(null);
    setMobileAuthOwner('reader');
    installMessageReadingPositionStorage(storage);
    await hydrateMessageReadingPositions();
    expect(messageReadingPosition('dev', 'untouched').read()).toEqual(position);
    expect(messageReadingPosition('dev', 'updated').read()).toEqual(withWrites ? latest : position);
    expect(messageReadingPosition('dev', 'new').read()).toEqual(withWrites ? latest : undefined);
    expect(messageReadingPosition('dev', 'cleared').read()).toBeUndefined();
  });

  it.each(['device', 'session', 'all'] as const)('keeps a wildcard clear across delayed hydration and restart (%s)', async (scope) => {
    let persisted: string | null = null;
    let finishRead!: (value: string | null) => void;
    const pendingRead = new Promise<string | null>((resolve) => { finishRead = resolve; });
    const storage = {
      getItem: async () => persisted,
      setItem: async (_key: string, value: string) => { persisted = value; },
      removeItem: async () => { persisted = null; },
      getAllKeys: async () => [],
    };
    installMessageReadingPositionStorage(storage);
    for (const device of ['dev', 'other-dev']) {
      for (const session of ['task', 'other-task']) messageReadingPosition(device, session).write(position);
    }
    await flushMessageReadingPositions();

    setMobileAuthOwner(null);
    setMobileAuthOwner('reader');
    installMessageReadingPositionStorage({ ...storage, getItem: () => pendingRead });
    const hydration = hydrateMessageReadingPositions();
    clearMessageReadingPositions(scope === 'device' ? 'dev' : undefined, scope === 'session' ? 'task' : undefined);
    const flush = flushMessageReadingPositions();
    finishRead(persisted);
    await Promise.all([hydration, flush]);

    const verify = () => {
      for (const device of ['dev', 'other-dev']) {
        for (const session of ['task', 'other-task']) {
          const cleared = scope === 'all' || (scope === 'device' ? device === 'dev' : session === 'task');
          expect(messageReadingPosition(device, session).read()).toEqual(cleared ? undefined : position);
        }
      }
    };
    verify();
    setMobileAuthOwner(null);
    setMobileAuthOwner('reader');
    installMessageReadingPositionStorage(storage);
    await hydrateMessageReadingPositions();
    verify();
  });

  it('stops tracking changed scopes after an empty read and does not reopen the same snapshot', async () => {
    setMobileAuthOwner('empty-reader');
    let reads = 0;
    let saved = '';
    installMessageReadingPositionStorage({
      getItem: async () => { reads++; return null; },
      setItem: async (_, value) => { saved = value; },
      removeItem: async () => {},
      getAllKeys: async () => [],
    });
    const first = hydrateMessageReadingPositions();
    expect(hydrateMessageReadingPositions()).toBe(first);
    await first;
    for (let i = 0; i < 17; i++) {
      messageReadingPosition('dev', String(i)).write(position);
      clearMessageReadingPositions('dev', 'missing-' + i);
    }
    expect(__testing.pendingScopeCount()).toBe(0);
    await flushMessageReadingPositions();
    expect(JSON.parse(saved).entries).toHaveLength(8);
    clearMessageReadingPositions('dev');
    await hydrateMessageReadingPositions();
    expect(reads).toBe(1);
    expect(messageReadingPosition('dev', '16').read()).toBeUndefined();
    expect(__testing.pendingScopeCount()).toBe(0);
    await flushMessageReadingPositions();
  });

  it('protects changes across a failed read, eviction and retry until the snapshot is merged', async () => {
    setMobileAuthOwner('retry-reader');
    let saved: string | null = null;
    let fail = true;
    installMessageReadingPositionStorage({
      getItem: async () => {
        if (fail) throw new Error('unavailable');
        return saved;
      },
      setItem: async (_, value) => { saved = value; },
      removeItem: async () => { saved = null; },
      getAllKeys: async () => [],
    });
    for (const task of ['old', 'cleared', 'untouched']) messageReadingPosition('dev', task).write(position);
    await flushMessageReadingPositions();
    expect(__testing.pendingScopeCount()).toBe(0);
    setMobileAuthOwner(null);
    setMobileAuthOwner('retry-reader');
    const latest = { anchor: null, atEnd: true };
    messageReadingPosition('dev', 'old').write(latest);
    clearMessageReadingPositions('dev', 'cleared');
    await hydrateMessageReadingPositions();
    expect(__testing.pendingScopeCount()).toBe(2);
    fail = false;
    const retry = hydrateMessageReadingPositions();
    for (let i = 0; i < 9; i++) messageReadingPosition('other', String(i)).write(position);
    clearMessageReadingPositions('other');
    expect(__testing.pendingScopeCount()).toBeGreaterThan(8);
    await retry;
    expect(messageReadingPosition('dev', 'old').read()).toBeUndefined();
    expect(messageReadingPosition('dev', 'cleared').read()).toBeUndefined();
    expect(messageReadingPosition('dev', 'untouched').read()).toEqual(position);
    expect(__testing.pendingScopeCount()).toBe(0);
    await flushMessageReadingPositions();
  });

  it.each(['queued', 'failed', 'unavailable'] as const)('merges unseen bookmarks before flushing a failed restore (%s)', async (stage) => {
    setMobileAuthOwner('flush-retry');
    let saved: string | null = null;
    let failures = 0;
    installMessageReadingPositionStorage({
      getItem: async () => {
        if (failures > 0) {
          failures--;
          throw new Error('storage unavailable');
        }
        return saved;
      },
      setItem: async (_, value) => { saved = value; },
      removeItem: async () => { saved = null; },
      getAllKeys: async () => [],
    });
    for (const task of ['untouched', 'updated']) messageReadingPosition('dev', task).write(position);
    messageReadingPosition('removed', 'untouched').write(position);
    await flushMessageReadingPositions();
    const original = saved;

    setMobileAuthOwner(null);
    setMobileAuthOwner('flush-retry');
    failures = stage === 'unavailable' ? 2 : 1;
    const restore = hydrateMessageReadingPositions();
    if (stage !== 'queued') await restore;
    clearMessageReadingPositions('removed');
    const latest = { anchor: null, atEnd: true };
    messageReadingPosition('dev', 'updated').write(latest);
    await flushMessageReadingPositions();
    if (stage === 'unavailable') {
      expect(saved).toBe(original);
      await flushMessageReadingPositions();
    }

    setMobileAuthOwner(null);
    setMobileAuthOwner('flush-retry');
    await hydrateMessageReadingPositions();
    expect(messageReadingPosition('dev', 'untouched').read()).toEqual(position);
    expect(messageReadingPosition('dev', 'updated').read()).toEqual(latest);
    expect(messageReadingPosition('removed', 'untouched').read()).toBeUndefined();
  });

  it.each(['read', 'write'] as const)('keeps new account changes protected after a late %s', async (stage) => {
    setMobileAuthOwner('late-reader');
    const started = Promise.withResolvers<void>();
    const previousIO = Promise.withResolvers<void>();
    const currentRead = Promise.withResolvers<string | null>();
    let previousAccount = true;
    installMessageReadingPositionStorage({
      getItem: async () => {
        if (!previousAccount) return currentRead.promise;
        started.resolve();
        await previousIO.promise;
        return null;
      },
      setItem: async () => {
        started.resolve();
        await previousIO.promise;
      },
      removeItem: async () => {},
      getAllKeys: async () => [],
    });
    for (let i = 0; i < 9; i++) messageReadingPosition('dev', String(i)).write(position);
    const old = messageReadingPosition('dev', 'task');
    const previous = stage === 'read' ? hydrateMessageReadingPositions() : flushMessageReadingPositions();
    await started.promise;
    expect(__testing.pendingScopeCount()).toBe(9);
    previousAccount = false;
    setMobileAuthOwner('current-reader');
    const current = hydrateMessageReadingPositions();
    const handle = messageReadingPosition('dev', 'task');
    handle.write({ anchor: null, atEnd: true });
    previousIO.resolve();
    await previous;
    expect(__testing.pendingScopeCount()).toBe(1);
    currentRead.resolve(null);
    await current;
    old.write(position);
    expect(handle.read()).toEqual({ anchor: null, atEnd: true });
    expect(__testing.pendingScopeCount()).toBe(0);
    await flushMessageReadingPositions();
  });

  it.each(['queued', 'writing'] as const)('does not keep an old account bookmark after a switch during flush (%s)', async (stage) => {
    const files = new Map<string, string>();
    let releaseStorage!: () => void;
    let storageStarted!: () => void;
    const paused = new Promise<void>((resolve) => { releaseStorage = resolve; });
    const started = new Promise<void>((resolve) => { storageStarted = resolve; });
    let writeCount = 0;
    installMessageReadingPositionStorage({
      getItem: async (key) => {
        if (stage === 'queued') {
          storageStarted();
          await paused;
        }
        return files.get(key) ?? null;
      },
      setItem: async (key, value) => {
        writeCount += 1;
        if (stage === 'writing') {
          storageStarted();
          await paused;
        }
        files.set(key, value);
      },
      removeItem: async (key) => { files.delete(key); },
      getAllKeys: async () => [...files.keys()],
    });
    const hydration = stage === 'queued' ? hydrateMessageReadingPositions() : Promise.resolve();
    const old = messageReadingPosition('dev', 'task');
    old.write(position);
    const flush = flushMessageReadingPositions();
    await started;
    invalidateMobileAuthOwnerForSwitch();
    const purge = clearPersistedMessageReadingPositions();
    setMobileAuthOwner('next-reader');
    const current = messageReadingPosition('dev', 'task');
    releaseStorage();
    await Promise.all([hydration, flush, purge]);
    expect(writeCount).toBe(stage === 'queued' ? 0 : 1);
    expect(files.size).toBe(0);
    expect(old.read()).toBeUndefined();
    expect(current.read()).toBeUndefined();
  });
});
