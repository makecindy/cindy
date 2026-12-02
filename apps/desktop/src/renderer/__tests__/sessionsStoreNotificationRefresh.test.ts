// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '../../preload/preload';
import { setDataOwnerGeneration, __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';
import { useCCSessions } from '@/hooks/useCCSessions';
import type { Session } from '@/lib/ccAgent.types';
import { emitRefresh } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';
import type { ListStatusFilter } from '@/lib/sessionService';

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) => Object.assign(window, { [name]: value }),
  },
  ipcRenderer: {
    invoke: ipc.invoke,
    sendSync: (channel: string) => channel === 'get-app-display-version-info' ? { display: 'test', detail: 'test' } : null,
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      ipc.listeners.set(channel, listener);
    },
    removeListener: (channel: string) => ipc.listeners.delete(channel),
  },
}));

const owner = { dataOwnerId: 'synthetic-owner', ownerGeneration: 1 };

function announce(index: number): void {
  const sessionId = `created-${index}`;
  if (index % 3 === 2) emitRefresh();
  else if (index % 3 === 1) {
    ipc.listeners.get('local-db:sessions:created')!({}, { sessionId }, owner);
  } else {
    ipc.listeners.get('maker:schedule:event')!({}, { type: 'session-bound', sessionId }, owner);
  }
}

async function loadOpenTask() {
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  const rows = Array.from({ length: 1000 }, (_, index) => ({
    id: `initial-${index}`, status: 'active',
  }) as Session);
  ipc.invoke.mockResolvedValueOnce(rows);
  await sessionsStore.ensureByFilter('active');

  const reads: {
    finish: (error?: Error) => void;
  }[] = [];
  let snapshot = rows;
  let pending = 0;
  let peak = 0;
  ipc.invoke.mockImplementation((channel, limit, filter, options) => {
    expect([channel, limit, filter, options]).toEqual([
      'local-db:sessions:list', 1000, 'active', { fresh: true },
    ]);
    const captured = snapshot;
    peak = Math.max(peak, ++pending);
    return new Promise<Session[]>((resolve, reject) => {
      reads.push({ finish: (error) => {
        pending--;
        if (error) reject(error);
        else resolve(captured);
      } });
    });
  });

  return {
    reads,
    get peak() { return peak; },
    get pending() { return pending; },
    create(index: number) {
      snapshot = [{ id: `created-${index}`, status: 'active' } as Session, ...snapshot.slice(0, -1)];
      announce(index);
    },
  };
}

afterEach(() => {
  cleanup();
  sessionsStore.reset();
  dataOwnerTesting.reset();
  ipc.invoke.mockReset();
});

// Unit, #12460: real bus and preload push -> store -> IPC invoke. Existing
// single-notification tests miss concurrent full reads. Two notifications during
// one slow read suffice to reproduce the overlap. Repeat through all three inputs.
it('bounds warm-list IPC while retaining the open task and the last creation', async () => {
  const fixture = await loadOpenTask();
  const visible = sessionsStore.getByFilter('active');
  for (let index = 0; index < 9; index++) fixture.create(index);
  expect(sessionsStore.getByFilter('active')).toBe(visible);
  expect(sessionsStore.findById('initial-0')).toBe(visible?.[0]);

  const firstWave = [...fixture.reads];
  await act(async () => {
    for (const read of firstWave.reverse()) read.finish();
  });
  // A schedule push during the tail read must schedule another tail on its own.
  fixture.create(9);
  await act(async () => {
    for (const read of fixture.reads.slice(firstWave.length)) read.finish();
  });
  await act(async () => {
    if (fixture.pending) fixture.reads.at(-1)!.finish();
  });

  expect(sessionsStore.getByFilter('active')?.slice(0, 10).map(row => row.id)).toEqual(
    Array.from({ length: 10 }, (_, index) => `created-${9 - index}`),
  );
  expect(fixture.pending).toBe(0);
  expect({ peak: fixture.peak, requests: fixture.reads.length }).toEqual({ peak: 1, requests: 3 });
});

// Unit: a failed refresh must still drain a queued notification, but reset
// must discard both the old response and its queued read.
it.each(['failure', 'account switch'])('handles a queued creation after %s', async (boundary) => {
  const fixture = await loadOpenTask();
  fixture.create(0);
  fixture.create(1);
  if (boundary === 'account switch') {
    setDataOwnerGeneration('other-owner', 2);
    sessionsStore.reset();
    ipc.invoke.mockResolvedValueOnce([{ id: 'other-task' }]);
    await sessionsStore.ensureByFilter('active');
    await act(async () => { fixture.reads[0]!.finish(); });
    expect(sessionsStore.getByFilter('active')?.map(row => row.id)).toEqual(['other-task']);
    expect(fixture.reads).toHaveLength(1);
  } else {
    await act(async () => { fixture.reads[0]!.finish(new Error('list failed')); });
    expect(sessionsStore.getByFilter('active')?.[0]?.id).toBe('initial-0');
    await act(async () => { fixture.reads[1]!.finish(); });
    expect(sessionsStore.getByFilter('active')?.[0]?.id).toBe('created-1');
    expect(fixture.reads).toHaveLength(2);
  }
  expect(fixture.peak).toBe(1);
  expect(fixture.pending).toBe(0);
});

it('lets an explicit refresh supersede a pending notification and consume its queued read', async () => {
  const fixture = await loadOpenTask();
  fixture.create(0);
  fixture.create(1);
  const explicit = sessionsStore.forceRefresh('active');
  expect(fixture.reads).toHaveLength(2);
  await act(async () => { fixture.reads[1]!.finish(); });
  expect((await explicit)[0]?.id).toBe('created-1');
  await act(async () => { fixture.reads[0]!.finish(); });
  expect(sessionsStore.getByFilter('active')?.[0]?.id).toBe('created-1');
  expect(fixture.reads).toHaveLength(2);
  expect(fixture.pending).toBe(0);
});

// Unit, #12471 filter-switch acceptance: existing warm-list tests keep one
// filter mounted. A failed read from an abandoned filter must not set the
// visible list's error after clearing the filter, even after a queued tail.
it('keeps the current list and open task when clearing an in-flight filter', async () => {
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  const open = { id: 'open', status: 'active' } as Session;
  ipc.invoke.mockResolvedValueOnce([open]);
  await sessionsStore.ensureByFilter('active');

  const reads: Record<ListStatusFilter, ReturnType<typeof Promise.withResolvers<Session[]>>[]> = {
    active: [],
    archived: [],
    all: [],
  };
  ipc.invoke.mockImplementation((_channel, _limit, filter: ListStatusFilter) => {
    const read = Promise.withResolvers<Session[]>();
    reads[filter].push(read);
    return read.promise;
  });
  const view = renderHook(({ filter }: { filter?: ListStatusFilter }) =>
    useCCSessions({ includeArchived: filter }), { initialProps: { filter: 'active' } });
  expect(view.result.current.sessions).toEqual([open]);
  view.rerender({ filter: 'all' });
  expect(view.result.current.effectiveIncludeArchived).toBe('active');
  expect(view.result.current.sessions).toEqual([open]);

  act(() => {
    announce(0);
    announce(1);
    announce(2);
  });
  expect(reads.active).toHaveLength(1);
  expect(reads.all).toHaveLength(2);
  expect(view.result.current.effectiveIncludeArchived).toBe('active');
  expect(view.result.current.sessions).toEqual([open]);
  view.rerender({});

  const created = { id: 'created-1', status: 'active' } as Session;
  await act(async () => { reads.active[0].resolve([open]); });
  expect(reads.active).toHaveLength(2);
  await act(async () => { reads.active[1].resolve([created, open]); });
  await act(async () => { reads.all[1].reject(new Error('filtered read failed')); });
  expect(reads.all).toHaveLength(3);
  await act(async () => {
    reads.all[2].reject(new Error('filtered tail failed'));
    reads.all[0].resolve([]);
  });

  expect(view.result.current).toMatchObject({
    sessions: [created, open], effectiveIncludeArchived: 'active', isLoading: false, error: null,
  });
  expect(sessionsStore.findById(open.id)).toBe(open);
  expect(reads.active).toHaveLength(2);
  expect(reads.archived).toHaveLength(0);
});

// Unit, #12471 review: an old snapshot captured before prependCreated must
// preserve the visible row through a failed tail. A later snapshot still owns it.
it('keeps a locally opened creation through stale reads and a failed tail', async () => {
  const fixture = await loadOpenTask();
  const task = { id: 'local-new', status: 'active', title: 'Local' } as Session;
  const view = renderHook(() => useCCSessions());
  const visibleTask = () => view.result.current.sessions.find(row => row.id === task.id);
  emitRefresh();
  act(() => sessionsStore.prependCreated(task));
  expect(visibleTask()).toEqual(task);
  announce(1);

  await act(async () => { fixture.reads[0]!.finish(); });
  const duringTail = visibleTask();
  await act(async () => { fixture.reads[1]!.finish(new Error('tail failed')); });
  const afterFailure = visibleTask();

  ipc.invoke.mockResolvedValueOnce([{ ...task, title: 'Authoritative' }]);
  await act(async () => { await sessionsStore.forceRefresh('active'); });
  expect(visibleTask()?.title).toBe('Authoritative');
  announce(3);
  await act(async () => { fixture.reads[2]!.finish(); });
  expect(visibleTask()).toBeUndefined();
  expect({ duringTail, afterFailure }).toEqual({ duringTail: task, afterFailure: task });
  expect(fixture.peak).toBe(1);
});

it.each<Partial<Session>>([{ status: 'deleted' }, { status: 'archived' }, { hiddenAt: 'hidden' }])(
  'does not restore a prepended row removed from the active bucket by %j',
  async (patch) => {
    const fixture = await loadOpenTask();
    const task = { id: 'local-new', status: 'active' } as Session;
    emitRefresh();
    sessionsStore.prependCreated(task);
    ipc.listeners.get('local-db:sessions:patched')!({}, { sessionId: task.id, patch }, owner);
    expect(sessionsStore.findById(task.id)).toBeNull();

    const firstWave = [...fixture.reads];
    await act(async () => {
      for (const read of firstWave.reverse()) read.finish();
    });
    await act(async () => {
      for (const read of fixture.reads.slice(firstWave.length)) read.finish();
    });
    expect(sessionsStore.getByFilter('active')?.some(row => row.id === task.id)).toBe(false);
    expect(fixture.pending).toBe(0);
  },
);

// Unit, #12471 review: two failed notification reads with another queued
// invalidate must keep both initial waiters pending for the fourth read.
it.each(['success', 'failure'])('keeps cold waiters on the final read (%s)', async (outcome) => {
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  const reads: { resolve: (rows: Session[]) => void; reject: (error: Error) => void }[] = [];
  ipc.invoke.mockImplementation(() => new Promise<Session[]>((resolve, reject) => {
    reads.push({ resolve, reject });
  }));
  const observe = vi.fn();
  const load = () => sessionsStore.ensureByFilter('active').then(() => observe('success'), observe);
  const first = load();
  announce(1);
  const second = load();
  announce(2);
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.reject(new Error('first fresh read failed')); });
  expect(reads).toHaveLength(3);
  announce(3);
  await act(async () => { reads[2]!.reject(new Error('second fresh read failed')); });
  expect(reads).toHaveLength(4);
  const whileFinalPending = observe.mock.calls.length;

  const failure = new Error('final read failed');
  const task = { id: 'final', status: 'active' } as Session;
  if (outcome === 'success') reads[3]!.resolve([task]);
  else reads[3]!.reject(failure);
  await Promise.all([first, second]);
  expect(reads).toHaveLength(4);

  await act(async () => { reads[0]!.resolve([{ ...task, id: 'superseded' }]); });
  expect(sessionsStore.findById('superseded')).toBeNull();
  expect(whileFinalPending).toBe(0);
  expect(observe.mock.calls).toEqual(Array.from({ length: 2 }, () => [
    outcome === 'success' ? 'success' : expect.objectContaining({ message: failure.message }),
  ]));
  expect(sessionsStore.findById(task.id)).toEqual(outcome === 'success' ? task : null);
});

// Unit, #12471 review: a directory push reconciles visible tags immediately.
// A list started before the push must preserve that correction even if its tail fails.
it.each(['delete', 'rename'])('keeps the published tag %s through a stale list and failed tail', async (change) => {
  const tag = { id: 'tag', name: 'Old', color: 'none', revision: 1, favoriteOrder: null } as const;
  const stale = { id: 'tagged-task', status: 'active', tags: [tag] } satisfies Partial<Session>;
  const catalog = change === 'delete' ? [] : [{ ...tag, name: 'Renamed', revision: 2 }];
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  ipc.invoke.mockResolvedValueOnce([stale]);
  await sessionsStore.ensureByFilter('active');
  const view = renderHook(() => useCCSessions());
  const tags = () => view.result.current.sessions[0]?.tags;
  const reads: ReturnType<typeof Promise.withResolvers<Partial<Session>[]>>[] = [];
  ipc.invoke.mockImplementation(() => {
    const read = Promise.withResolvers<Partial<Session>[]>();
    reads.push(read);
    return read.promise;
  });

  emitRefresh();
  const pushCatalog = ipc.listeners.get('local-db:task-tags:changed')!;
  act(() => pushCatalog({}, { tags: catalog }, { ...owner, ownerGeneration: 0 }));
  expect(tags()).toEqual([tag]);
  act(() => pushCatalog({}, { tags: catalog }, owner));
  expect(tags()).toEqual(catalog);
  expect(reads).toHaveLength(1);
  await act(async () => { reads[0]!.resolve([stale]); });
  expect(reads).toHaveLength(2);
  const duringTail = tags();
  await act(async () => { reads[1]!.reject(new Error('tail failed')); });
  const afterFailure = tags();

  emitRefresh();
  const later = { ...tag, id: 'later', name: 'Later' };
  await act(async () => { reads[2]!.resolve([{ ...stale, tags: [later] }]); });
  expect(tags()).toEqual([later]);
  expect({ duringTail, afterFailure }).toEqual({ duringTail: catalog, afterFailure: catalog });
  expect(reads).toHaveLength(3);
});

// Unit, #12471 review: Main publishes the association patch before the
// catalog. Replaying only the catalog loses an association changed in flight.
it.each([
  { action: 'attach', attached: true, tailFails: false },
  { action: 'attach', attached: true, tailFails: true },
  { action: 'detach', attached: false, tailFails: false },
  { action: 'detach', attached: false, tailFails: true },
])('preserves $action during a stale list response (tail fails: $tailFails)', async ({ attached, tailFails }) => {
  const tag = { id: 'tag', name: 'Tag', color: 'none', revision: 1, favoriteOrder: null } as const;
  const changed = attached ? [tag] : [];
  const stale = { id: 'tagged-task', status: 'active', tags: attached ? [] : [tag] } satisfies Partial<Session>;
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  ipc.invoke.mockResolvedValueOnce([stale]);
  await sessionsStore.ensureByFilter('active');
  const view = renderHook(() => useCCSessions());
  const tags = () => view.result.current.sessions[0]?.tags;
  const reads: ReturnType<typeof Promise.withResolvers<Partial<Session>[]>>[] = [];
  ipc.invoke.mockImplementation(() => {
    const read = Promise.withResolvers<Partial<Session>[]>();
    reads.push(read);
    return read.promise;
  });

  emitRefresh();
  act(() => {
    ipc.listeners.get('local-db:sessions:patched')!({}, { sessionId: stale.id, patch: { tags: changed } }, owner);
    ipc.listeners.get('local-db:task-tags:changed')!({}, { tags: [tag] }, owner);
  });
  expect(tags()).toEqual(changed);
  expect(reads).toHaveLength(1);
  await act(async () => { reads[0]!.resolve([stale]); });
  expect(reads).toHaveLength(2);
  const duringTail = tags();
  await act(async () => {
    if (tailFails) reads[1]!.reject(new Error('tail failed'));
    else reads[1]!.resolve([{ ...stale, tags: changed }]);
  });
  const afterTail = tags();
  emitRefresh();
  await act(async () => { reads[2]!.resolve([stale]); });
  expect(tags()).toEqual(stale.tags);
  expect({ duringTail, afterTail }).toEqual({ duringTail: changed, afterTail: changed });
  expect(reads).toHaveLength(3);
});

it.each(['account switch', 'deleted', 'archived'] as const)(
  'does not replay a patched association across %s',
  async (boundary) => {
    const fixture = await loadOpenTask();
    const tag = { id: 'tag', name: 'Tag', color: 'none', revision: 1, favoriteOrder: null } as const;
    const sessionId = 'initial-0';
    const patch = (value: Partial<Session>) =>
      ipc.listeners.get('local-db:sessions:patched')!({}, { sessionId, patch: value }, owner);
    emitRefresh();
    patch({ tags: [tag] });
    expect(sessionsStore.findById(sessionId)?.tags).toEqual([tag]);

    if (boundary === 'account switch') {
      setDataOwnerGeneration('other-owner', 2);
      sessionsStore.reset();
      const otherTask = { id: sessionId, status: 'active', tags: [] };
      ipc.invoke.mockResolvedValueOnce([otherTask]);
      await sessionsStore.ensureByFilter('active');
      patch({ tags: [tag] });
      await act(async () => { fixture.reads[0]!.finish(); });
      expect(sessionsStore.findById(sessionId)).toEqual(otherTask);
    } else {
      patch({ status: boundary });
      // The tail starts after the status write, so Main no longer lists this row.
      ipc.invoke.mockResolvedValueOnce([]);
      await act(async () => { fixture.reads[0]!.finish(); });
      expect(sessionsStore.findById(sessionId)).toBeNull();
      expect(ipc.invoke).toHaveBeenCalledTimes(3);
    }
    expect(fixture.pending).toBe(0);
    expect(fixture.peak).toBe(1);
  },
);
