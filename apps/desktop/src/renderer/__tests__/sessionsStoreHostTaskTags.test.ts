// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { TaskTag } from '@cindy/maker-shared';
import type { Session } from '@/lib/ccAgent.types';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush';

const mocks = vi.hoisted(() => {
  let sessionPatchListener:
    | ((payload: { sessionId: string; patch: Partial<Session> }, ownerStamp?: DataOwnerPushStamp) => void)
    | undefined;
  let taskTagsChangedListener:
    | ((payload: { tags: TaskTag[] }, ownerStamp?: DataOwnerPushStamp) => void)
    | undefined;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      localDb: {
        sessionsPush: {
          onPatched: vi.fn((listener: typeof sessionPatchListener) => {
            sessionPatchListener = listener;
            return vi.fn();
          }),
          onCreated: vi.fn(() => vi.fn()),
        },
        taskTags: {
          onChanged: vi.fn((listener: typeof taskTagsChangedListener) => {
            taskTagsChangedListener = listener;
            return vi.fn();
          }),
        },
      },
    },
  });
  return {
    list: vi.fn(),
    sendToAllWindows(channel: string, payload: unknown, ownerStamp?: DataOwnerPushStamp): void {
      if (channel === 'local-db:sessions:patched') {
        sessionPatchListener?.(payload as { sessionId: string; patch: Partial<Session> }, ownerStamp);
      } else if (channel === 'local-db:task-tags:changed') {
        taskTagsChangedListener?.(payload as { tags: TaskTag[] }, ownerStamp);
      }
    },
  };
});

vi.mock('@/lib/sessionService', () => ({
  list: mocks.list,
  create: vi.fn(),
}));

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { readTaskTagCatalog, resetTaskTagCatalogCache } from '@/features/task-tags/taskTagEvents';
import { sessionsStore } from '@/lib/sessionsStore';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function session(id: string, partial: Partial<Session> = {}): Session {
  return { id, ...partial } as Session;
}

function sendStampedTaskTags(
  payload: { tags: TaskTag[] },
  stamp: unknown,
  activeOwner: DataOwnerPushStamp,
): void {
  if (!isDataOwnerPushStamp(stamp) || !stamp.dataOwnerId || !matchesHostIpcOwnerStamp(stamp, activeOwner)) return;
  mocks.sendToAllWindows('local-db:task-tags:changed', payload, stamp);
}

describe('sessionsStore Host task_tags_changed forwarding', () => {
  const activeOwner: DataOwnerPushStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

  beforeEach(() => {
    mocks.list.mockReset();
    sessionsStore.reset();
    resetTaskTagCatalogCache();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-a', 1);
  });

  afterEach(() => {
    sessionsStore.reset();
    resetTaskTagCatalogCache();
    dataOwnerTesting.reset();
  });

  it('supersedes an in-flight stale session list read and drops unstamped or malformed notifications', async () => {
    const staleList = deferred<Session[]>();
    const freshList = deferred<Session[]>();
    const newTag: TaskTag = {
      id: 'tag-review',
      name: 'Review',
      color: 'blue',
      favoriteOrder: null,
      revision: 1,
    };
    mocks.list.mockReturnValueOnce(staleList.promise).mockReturnValueOnce(freshList.promise);

    const initialLoad = sessionsStore.ensureByFilter('active');
    mocks.sendToAllWindows('local-db:sessions:patched', { sessionId: 's1', patch: { tags: [newTag] } });
    sendStampedTaskTags({ tags: [newTag] }, activeOwner, activeOwner);

    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenLastCalledWith(1000, 'active', { fresh: true });
    expect(readTaskTagCatalog(undefined)?.tags).toEqual([newTag]);

    staleList.resolve([session('s1', { status: 'active', tags: [] })]);
    await Promise.resolve();
    freshList.resolve([session('s1', { status: 'active', tags: [newTag] })]);
    await initialLoad;

    expect(sessionsStore.getByFilter('active')?.map((item) => ({ id: item.id, tags: item.tags }))).toEqual([
      { id: 's1', tags: [newTag] },
    ]);

    const foreignTag: TaskTag = {
      id: 'tag-foreign',
      name: 'Foreign',
      color: 'red',
      favoriteOrder: null,
      revision: 1,
    };
    for (const invalidStamp of [
      undefined,
      { dataOwnerId: '', ownerGeneration: 1 },
      { dataOwnerId: 'owner-a' },
      { dataOwnerId: 'owner-b', ownerGeneration: 1 },
    ]) {
      sendStampedTaskTags({ tags: [foreignTag] }, invalidStamp, activeOwner);
    }
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(readTaskTagCatalog(undefined)?.tags).toEqual([newTag]);
  });

  it('immediately reflects renamed and deleted tags in the task list when local-db:task-tags:changed arrives', async () => {
    const initialTag: TaskTag = {
      id: 'tag-review',
      name: 'Review',
      color: 'blue',
      favoriteOrder: null,
      revision: 1,
    };
    const renamedTag: TaskTag = {
      id: 'tag-review',
      name: 'Needs Review',
      color: 'purple',
      favoriteOrder: null,
      revision: 2,
    };
    mocks.list.mockResolvedValueOnce([session('s1', { status: 'active', tags: [initialTag] })]);

    await sessionsStore.ensureByFilter('active');
    expect(sessionsStore.getByFilter('active')?.[0]?.tags).toEqual([initialTag]);

    sendStampedTaskTags({ tags: [renamedTag] }, activeOwner, activeOwner);
    expect(sessionsStore.getByFilter('active')?.[0]?.tags).toEqual([renamedTag]);
    expect(readTaskTagCatalog(undefined)?.tags).toEqual([renamedTag]);

    sendStampedTaskTags({ tags: [] }, activeOwner, activeOwner);
    expect(sessionsStore.getByFilter('active')?.[0]?.tags).toEqual([]);
    expect(readTaskTagCatalog(undefined)?.tags).toEqual([]);
  });
});
