// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, (payload: unknown, owner: unknown) => void>();
  const subscribe = (name: string) => (listener: (payload: unknown, owner: unknown) => void) => {
    listeners.set(name, listener);
    return () => { listeners.delete(name); };
  };
  const discard = vi.fn();
  Object.assign(window, {
    electronAPI: {
      localDb: {
        sessionsPush: { onPatched: subscribe('patched'), onCreated: subscribe('created') },
        taskTags: { onChanged: subscribe('tags') },
      },
      maker: { discardProvisionalSession: discard },
    },
  });
  return { list: vi.fn(), create: vi.fn(), discard, listeners };
});
vi.mock('@/lib/sessionService', () => ({ list: mocks.list, create: mocks.create }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { purgeSession: vi.fn() } }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  ensureProvisionalDraftTask,
  resetProvisionalDraftTaskForTest,
  type ProvisionalDraftCreateArgs,
} from '@/features/cc-agent/provisionalDraftTask';
import { emitAutoTitlePreview, emitAutoTitlePreviewCleared } from '@/lib/sessionsBus';
import type { ListStatusFilter } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import type { TaskTag } from '@cindy/maker-shared';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';

const owner = { dataOwnerId: 'synthetic-owner', ownerGeneration: 1 };
const push = (name: 'created' | 'patched' | 'tags', payload: unknown) => mocks.listeners.get(name)!(payload, owner);
const task = (id: string, patch: Partial<Session> = {}): Session => ({
  id, title: id, status: 'active', updatedAt: '2026-12-20T00:00:00.000Z', ...patch,
} as Session);
const ids = (filter: ListStatusFilter = 'active') => sessionsStore.getByFilter(filter)?.map(({ id }) => id);

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function startRead(filter: ListStatusFilter, loaded: Session[]) {
  mocks.list.mockResolvedValueOnce(loaded);
  await sessionsStore.ensureByFilter(filter);
  const response = Promise.withResolvers<Session[]>();
  mocks.list.mockReturnValueOnce(response.promise);
  const refresh = sessionsStore.forceRefresh(filter, () => true);
  return async (rows: Session[]) => {
    response.resolve(rows);
    await refresh;
  };
}

describe('sessionsStore tasks created during a list refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockReset();
    mocks.create.mockReset();
    mocks.discard.mockReset();
    sessionsStore.reset();
    resetProvisionalDraftTaskForTest();
    setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  });

  it('keeps new tasks through older lists until a later list decides', async () => {
    const finishActive = await startRead('active', [task('old')]);
    const finishAll = await startRead('all', [task('old')]);
    const finishArchived = await startRead('archived', []);
    sessionsStore.prependCreated(task('first'));
    sessionsStore.prependCreated(task('second'));
    sessionsStore.patchLocal('first', { title: 'Renamed' });

    await finishActive([task('old')]);
    await finishAll([task('second', { title: 'Listed' }), task('old')]);
    await finishArchived([]);

    expect(ids('active')).toEqual(['second', 'first', 'old']);
    expect(ids('all')).toEqual(['first', 'second', 'old']);
    expect(ids('archived')).toEqual([]);
    expect(sessionsStore.findById('first')?.title).toBe('Renamed');
    expect(sessionsStore.getByFilter('all')?.[1].title).toBe('Listed');

    mocks.list.mockResolvedValueOnce([task('old')]);
    await sessionsStore.forceRefresh('active', () => true);
    expect(ids('active')).toEqual(['old']);
  });

  it('keeps a new task when the follow-up read fails after an older list', async () => {
    const finish = await startRead('active', [task('old')]);
    sessionsStore.prependCreated(task('new'));
    push('created', { sessionId: 'new' });
    mocks.list.mockRejectedValueOnce(new Error('follow-up failed'));

    await finish([task('old')]);
    await settle();

    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(ids()).toEqual(['new', 'old']);
  });

  it('keeps the unsent task when changing its settings reopens it during a refresh', async () => {
    mocks.list.mockResolvedValueOnce([task('old')]);
    await sessionsStore.ensureByFilter('active');
    mocks.create.mockImplementation(async ({ id, model }: ProvisionalDraftCreateArgs) => task(id, { model }));
    const settings: ProvisionalDraftCreateArgs = {
      id: 'draft', agentKind: 'cc', model: 'model-a', effort: 'high', permissionMode: 'auto',
      workingDir: '/projects/example', workspaceKind: 'project',
    };
    await ensureProvisionalDraftTask(settings);

    const response = Promise.withResolvers<Session[]>();
    mocks.list.mockReturnValueOnce(response.promise);
    mocks.discard.mockImplementation(async (sessionId: string) => {
      push('created', { sessionId });
      return { discarded: true };
    });
    await ensureProvisionalDraftTask({ ...settings, model: 'model-b' });
    const refresh = sessionsStore.ensureByFilter('active', { fresh: true });
    response.resolve([task('old')]);
    await refresh;

    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(ids()).toEqual(['draft', 'old']);
    expect(sessionsStore.findById('draft')?.model).toBe('model-b');
  });

  it.each([
    ['removed', () => sessionsStore.removeLocal('new')],
    ['deleted', () => push('patched', { sessionId: 'new', patch: { status: 'deleted' } })],
    ['archived', () => push('patched', {
      sessionId: 'new', patch: { status: 'archived', updatedAt: '2026-12-20T00:01:00.000Z' },
    })],
  ])('does not bring back a new task that was %s before the older list arrived', async (_action, remove) => {
    const finish = await startRead('active', [task('old')]);
    sessionsStore.prependCreated(task('new'));
    remove();
    await finish([task('old')]);
    expect(ids()).toEqual(['old']);
  });

  async function keepPreviewedTask() {
    const finish = await startRead('active', [task('old')]);
    emitAutoTitlePreview('new', 'Fix the login bug');
    sessionsStore.prependCreated(task('new', { title: DEFAULT_DRAFT_SESSION_TITLE }));
    await finish([task('old')]);
    expect(sessionsStore.findById('new')?.title).toBe('Fix the login bug');
  }

  it('keeps the title preview when the next list still has the default title', async () => {
    await keepPreviewedTask();
    mocks.list.mockResolvedValueOnce([task('new', { title: DEFAULT_DRAFT_SESSION_TITLE }), task('old')]);
    await sessionsStore.forceRefresh('active', () => true);
    expect(sessionsStore.findById('new')?.title).toBe('Fix the login bug');
  });

  it('returns to the default title when the preview is cleared', async () => {
    await keepPreviewedTask();
    emitAutoTitlePreviewCleared('new');
    expect(sessionsStore.findById('new')?.title).toBe(DEFAULT_DRAFT_SESSION_TITLE);
  });

  it('shows a task created and edited before the first list arrived', async () => {
    const response = Promise.withResolvers<Session[]>();
    mocks.list.mockReturnValueOnce(response.promise);
    const loading = sessionsStore.ensureByFilter('active');
    emitAutoTitlePreview('new', 'Fix the login bug');
    sessionsStore.prependCreated(task('new', { title: DEFAULT_DRAFT_SESSION_TITLE }));
    sessionsStore.patchLocal('new', { userSendAt: '2026-12-20T00:01:00.000Z' });
    response.resolve([task('old')]);
    await loading;
    expect(ids()).toEqual(['new', 'old']);
    expect(sessionsStore.findById('new')).toMatchObject({
      title: 'Fix the login bug', userSendAt: '2026-12-20T00:01:00.000Z',
    });
  });
});

describe('sessionsStore tag changes during a list refresh', () => {
  const tag = (id: string, name = id, sortOrder = 0): TaskTag => ({
    id, name, color: 'red', favoriteOrder: null, sortOrder, revision: 1,
  });
  const tagNames = () => Object.fromEntries(
    (sessionsStore.getByFilter('active') ?? []).map(({ id, tags }) => [id, tags?.map(({ name }) => name) ?? []]),
  );
  const cases: Array<{
    change: string;
    before: TaskTag[];
    after: TaskTag[];
    catalog: TaskTag[];
    patched: boolean;
  }> = [
    { change: 'renamed', before: [tag('a')], after: [tag('a', 'renamed')], catalog: [tag('a', 'renamed')], patched: false },
    { change: 'deleted', before: [tag('a'), tag('b')], after: [tag('b')], catalog: [tag('b')], patched: false },
    { change: 'reordered', before: [tag('a'), tag('b')], after: [tag('b'), tag('a', 'a', 1)], catalog: [tag('b'), tag('a', 'a', 1)], patched: false },
    { change: 'added to a task', before: [], after: [tag('a')], catalog: [tag('a')], patched: true },
    { change: 'removed from a task', before: [tag('a')], after: [], catalog: [tag('a')], patched: true },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockReset();
    sessionsStore.reset();
    setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  });

  it.each(cases.flatMap((entry) => [
    { ...entry, reread: 'succeeds' }, { ...entry, reread: 'fails' },
  ]))('keeps tags $change and new tasks when an older list arrives and the reread $reread', async ({
    before, after, catalog, patched, reread,
  }) => {
    const existing = task('existing', { tags: before });
    const finishOlder = await startRead('active', [existing]);
    const latest = Promise.withResolvers<Session[]>();
    mocks.list.mockReturnValueOnce(latest.promise);
    const expected = { created: [], existing: after.map(({ name }) => name) };

    sessionsStore.prependCreated(task('created'));
    if (patched) push('patched', { sessionId: 'existing', patch: { tags: after } });
    push('tags', { tags: catalog });
    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(tagNames()).toEqual(expected);

    const older = finishOlder([existing]);
    await settle();
    expect(tagNames()).toEqual(expected);

    if (reread === 'fails') {
      latest.reject(new Error('reread failed'));
      await expect(older).rejects.toThrow('reread failed');
    } else {
      latest.resolve([task('created'), task('existing', { tags: after })]);
      await older;
    }
    expect(tagNames()).toEqual(expected);
  });
});
