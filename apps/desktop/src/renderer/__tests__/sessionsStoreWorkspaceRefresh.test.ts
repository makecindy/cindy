// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/sessionService', () => ({ list: mocks.list }));

import { emitPatch } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';

function deferredList() {
  let resolve!: (rows: Session[]) => void;
  const promise = new Promise<Session[]>((onResolve) => { resolve = onResolve; });
  return { promise, resolve };
}

const projectTask = (id: string, directory: string, overrides?: Partial<Session>): Session => ({
  id, status: 'active', title: id, workingDir: directory, projectDir: directory, workspaceKind: 'project',
  updatedAt: '2026-12-14T04:00:00.000Z',
  ...overrides,
} as Session);

describe('sessionsStore workspace list refresh', () => {
  beforeEach(() => {
    mocks.list.mockReset();
    sessionsStore.reset();
  });

  it('keeps a confirmed local project move when older active and all lists arrive', async () => {
    const old = projectTask('moved', '/projects/old');
    const untouched = projectTask('ordinary', '/projects/unrelated');
    mocks.list.mockResolvedValueOnce([old, untouched]).mockResolvedValueOnce([old, untouched]);
    await Promise.all([sessionsStore.ensureByFilter('active'), sessionsStore.ensureByFilter('all')]);

    const active = deferredList();
    const all = deferredList();
    mocks.list.mockReturnValueOnce(active.promise).mockReturnValueOnce(all.promise);
    const activeRefresh = sessionsStore.forceRefresh('active', () => true);
    const allRefresh = sessionsStore.forceRefresh('all', () => true);

    const move = { workingDir: '/projects/new/worktree', projectDir: '/projects/new', workspaceKind: 'project' } as const;
    emitPatch(old.id, move);
    expect(sessionsStore.findById(old.id)).toMatchObject(move);
    const updatedUnrelated = { ...untouched, title: 'new title from the list' };
    active.resolve([old, updatedUnrelated]);
    all.resolve([old, updatedUnrelated]);
    await Promise.all([activeRefresh, allRefresh]);

    for (const filter of ['active', 'all'] as const) {
      expect(sessionsStore.getByFilter(filter)).toEqual([
        expect.objectContaining(move),
        expect.objectContaining(updatedUnrelated),
      ]);
    }
    const authoritative = projectTask(old.id, '/projects/later');
    mocks.list.mockResolvedValueOnce([authoritative, updatedUnrelated]);
    expect((await sessionsStore.forceRefresh('active', () => true))[0]).toEqual(authoritative);
  });

  it('composes partial updates with explicit null and never reinserts a disappeared task', async () => {
    const old = projectTask('personal', '/projects/old');
    const gone = projectTask('gone', '/projects/old');
    const stale = deferredList();
    mocks.list.mockReturnValueOnce(stale.promise);
    const pending = sessionsStore.ensureByFilter('active');

    sessionsStore.patchLocal(old.id, { projectDir: null, workspaceKind: 'dialogue' });
    sessionsStore.patchLocal(old.id, { workingDir: '/dialogue/personal' });
    sessionsStore.patchLocal(gone.id, { projectDir: '/projects/ignored' });
    stale.resolve([old]);
    await pending;

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ ...old, projectDir: null, workspaceKind: 'dialogue', workingDir: '/dialogue/personal' }),
    ]);
  });
});
