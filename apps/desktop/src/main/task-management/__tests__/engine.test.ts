import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTaskArchiveEngine } from '../engine.js';
import {
  isHandoffTakenOverByMessages,
  safeArchiveSkipReason,
  taskArchiveKeepReason,
  type ArchiveCandidateRow,
  type ArchiveProtection,
} from '../eligibility.js';
import {
  TASK_ARCHIVE_DAY_MS as DAY,
  type TaskArchiveSettings,
} from '../../../shared/taskManagement.js';

function fixture() {
  let now = 40 * DAY;
  let scope = 'owner-a:1';
  const settings: TaskArchiveSettings = { enabled: true, days: 7 };
  const restored: Record<string, number> = {};
  const protection: ArchiveProtection = {
    ready: true,
    viewed: new Set(),
    drafts: new Set(),
    remoteUnknown: false,
  };
  const rows = new Map<string, ArchiveCandidateRow>();
  const add = (id: string, patch: Partial<ArchiveCandidateRow> = {}) => {
    const row: ArchiveCandidateRow = {
      id,
      status: 'active',
      updatedAt: DAY,
      lastActivityAt: DAY,
      pinnedAt: null,
      hiddenAt: null,
      source: 'desktop',
      workingDir: null,
      worktreePath: null,
      remoteHostId: null,
      agentDeviceId: null,
      orcaRole: null,
      orcaRemoteLead: null,
      activeTurnStartedAt: null,
      lastTurnEndedAt: null,
      automation: 0,
      goal: 0,
      shared: 0,
      queued: 0,
      attached: 0,
      ...patch,
    };
    rows.set(id, row);
    return row;
  };
  const ports = {
    scope: () => scope,
    ownerId: () => scope.split(':')[0],
    settings: () => settings,
    canRun: () => true,
    restoredAt: () => restored,
    countActive: vi.fn(
      async () => [...rows.values()].filter((row) => row.status === 'active').length,
    ),
    list: vi.fn(async (after: string) =>
      [...rows.values()]
        .filter((row) => row.id > after && row.status === 'active')
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, 2)
        .map((row) => ({ ...row })),
    ),
    read: vi.fn(async (id: string) => rows.get(id)),
    protection: () => protection,
    busy: vi.fn<(id: string) => boolean>(() => false),
    waiting: vi.fn<(id: string) => boolean>(() => false),
    pending: vi.fn<(id: string) => Promise<boolean>>(async () => false),
    withLock: async <T>(_id: string, run: () => Promise<T>) => run(),
    archive: vi.fn(async (id: string, _cutoff: number, beforeWrite: () => void) => {
      beforeWrite();
      const row = rows.get(id)!;
      row.status = 'archived';
      row.updatedAt = now;
      return now;
    }),
    restore: vi.fn(async (id: string, beforeWrite: () => void) => {
      beforeWrite();
      rows.get(id)!.status = 'active';
      restored[id] = now;
    }),
    notice: vi.fn(),
    now: () => now,
    warn: vi.fn(),
    yieldToUser: vi.fn(async () => {}),
    loadBotCreatedIds: vi.fn(async () => new Set<string>()),
    isUserTakenOver: vi.fn(async () => false),
  };
  const engine = createTaskArchiveEngine(ports);
  return {
    engine,
    ports,
    rows,
    add,
    settings,
    restored,
    protection,
    advance: (days: number) => {
      now += days * DAY;
    },
    switchOwner: () => {
      scope = 'owner-b:2';
      engine.invalidate();
    },
  };
}

describe('idle archive lifecycle', () => {
  it('counts no candidates while disabled, then uses the selected days before archiving through the lifecycle port', async () => {
    const f = fixture();
    f.add('a');
    f.add('b', { source: 'plugin' });
    f.add('c', { source: 'shared' });
    f.settings.enabled = false;
    await f.engine.check(true);
    expect(f.ports.archive).not.toHaveBeenCalled();
    expect(await f.engine.preview()).toEqual({
      candidateCount: 0,
      keptCount: 3,
      lastCheckAt: null,
    });
    expect(f.ports.list).not.toHaveBeenCalled();
    expect(f.ports.countActive).toHaveBeenCalledOnce();
    f.settings.enabled = true;
    expect((await f.engine.preview()).candidateCount).toBe(3);
    f.settings.days = 40;
    expect((await f.engine.preview()).candidateCount).toBe(0);
    f.settings.days = 7;
    await Promise.all([f.engine.check(true), f.engine.check(true)]);
    expect([...f.rows.values()].map((row) => row.status)).toEqual([
      'archived',
      'archived',
      'archived',
    ]);
    expect(f.ports.archive).toHaveBeenCalledTimes(3);
    expect(f.ports.notice).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'owner-a', count: 3 }),
    );
  });

  it('keeps drafts, viewed tasks, pinned tasks, runtime work and managed lifecycles', async () => {
    const f = fixture();
    f.add('draft');
    f.protection.drafts = new Set(['draft']);
    f.add('viewed');
    f.protection.viewed = new Set(['viewed']);
    f.add('pinned', { pinnedAt: DAY });
    f.add('running');
    f.ports.busy.mockImplementation((id) => id === 'running');
    f.add('queue', { queued: 1 });
    f.add('question', { activeTurnStartedAt: 39 * DAY });
    f.ports.waiting.mockImplementation((id) => id === 'question');
    f.add('automation', { automation: 1 });
    f.add('goal', { goal: 1 });
    f.add('teammate', { source: 'bot' });
    f.add('collaboration', { orcaRole: 'worker' });
    f.add('shared', { shared: 1 });
    f.add('worktree', { worktreePath: '/worktree' });
    f.add('recent', { lastActivityAt: 39 * DAY });
    f.add('eligible');
    const preview = await f.engine.preview();
    expect(preview).toEqual({ candidateCount: 1, keptCount: 13, lastCheckAt: null });
    await f.engine.check();
    expect(f.ports.archive.mock.calls.map(([id]) => id)).toEqual(['eligible']);
  });

  it('does not archive until all viewing and draft states can be confirmed', async () => {
    const f = fixture();
    f.add('old');
    f.protection.ready = false;
    await f.engine.check();
    f.protection.ready = true;
    f.protection.remoteUnknown = true;
    await f.engine.check(true);
    expect(f.rows.get('old')?.status).toBe('active');
    f.protection.remoteUnknown = false;
    await f.engine.check(true);
    expect(f.rows.get('old')?.status).toBe('archived');
  });

  it('skips the scan while remote drafts are unknown without consuming the daily check', async () => {
    const f = fixture();
    f.add('old');
    f.protection.remoteUnknown = true;

    await f.engine.check(true);
    expect.soft(f.ports.list).not.toHaveBeenCalled();
    expect(f.ports.archive).not.toHaveBeenCalled();
    expect.soft((await f.engine.preview()).lastCheckAt).toBeNull();

    f.protection.remoteUnknown = false;
    await f.engine.check();
    expect(f.rows.get('old')!.status).toBe('archived');
    f.add('later');
    await f.engine.check();
    expect(f.rows.get('later')!.status).toBe('active');
  });

  it('keeps the completed batch undoable and resumes a partial scan on the next normal check', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.add('c');
    f.ports.yieldToUser.mockImplementationOnce(async () => {
      f.protection.remoteUnknown = true;
    });

    await f.engine.check();
    expect(f.ports.list).toHaveBeenCalledOnce();
    expect(f.ports.notice).toHaveBeenCalledWith(expect.objectContaining({ count: 2 }));
    expect(f.rows.get('c')!.status).toBe('active');
    const batch = f.ports.notice.mock.calls[0][0].batchId;

    f.protection.remoteUnknown = false;
    await f.engine.check();
    expect(f.rows.get('c')!.status).toBe('archived');
    expect(await f.engine.undo(batch)).toEqual({ restored: 2 });
  });

  it('stops when protection is lost during the final page read instead of recording success', async () => {
    const f = fixture();
    f.ports.list.mockImplementationOnce(async () => {
      f.protection.ready = false;
      return [];
    });

    await f.engine.check();
    expect((await f.engine.preview()).lastCheckAt).toBeNull();
    f.protection.ready = true;
    f.add('old');
    await f.engine.check();
    expect(f.rows.get('old')!.status).toBe('archived');
  });

  it('discards partial preview counts if a controller connects between pages', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.add('c');
    f.ports.yieldToUser.mockImplementationOnce(async () => {
      f.protection.remoteUnknown = true;
    });

    expect(await f.engine.preview()).toEqual({ candidateCount: 0, keptCount: 3, lastCheckAt: null });
    expect(f.ports.countActive).toHaveBeenCalledOnce();
    f.protection.remoteUnknown = false;
    expect((await f.engine.preview()).candidateCount).toBe(3);
  });

  it('shares protection across synchronous skips but rechecks after a pending-input read', async () => {
    const f = fixture();
    for (let i = 0; i < 126; i++) f.add(String(i), { pinnedAt: DAY });
    f.add('pending');
    f.add('draft');
    f.ports.list.mockImplementation(async (after) => (after ? [] : [...f.rows.values()]));
    const snapshots = vi
      .spyOn(f.ports, 'protection')
      .mockImplementation(() => ({ ...f.protection }));
    f.ports.pending.mockImplementationOnce(async () => {
      f.protection.drafts = new Set(['draft']);
      return true;
    });

    await f.engine.check();
    expect(f.ports.pending).toHaveBeenCalledExactlyOnceWith('pending');
    expect(f.ports.archive).not.toHaveBeenCalled();
    expect(snapshots.mock.calls.length).toBeLessThan(10);
  });

  it('previews the selected rule in a passive host without allowing background writes', async () => {
    const f = fixture();
    f.add('old');
    f.ports.canRun = () => false;
    expect((await f.engine.preview()).candidateCount).toBe(1);
    await f.engine.check(true);
    expect(f.ports.archive).not.toHaveBeenCalled();
  });

  it('rechecks input, new activity and a newly opened draft after asynchronous preparation', async () => {
    const f = fixture();
    f.add('queued');
    f.add('message');
    f.add('draft');
    f.ports.pending.mockImplementation(async (id) => {
      if (id === 'message') f.rows.get(id)!.lastActivityAt = 40 * DAY;
      if (id === 'draft') f.protection.drafts = new Set([id]);
      return id === 'queued';
    });
    await f.engine.check(true);
    expect(f.ports.archive).not.toHaveBeenCalled();
  });

  it.each(['disable', 'owner', 'draft'] as const)(
    'rejects %s arriving at the final write boundary',
    async (change) => {
      const f = fixture();
      f.add('old');
      f.ports.archive.mockImplementation(async (_id, _cutoff, beforeWrite) => {
        if (change === 'disable') {
          f.settings.enabled = false;
          f.engine.invalidate();
        }
        if (change === 'owner') f.switchOwner();
        if (change === 'draft') f.protection.drafts = new Set(['old']);
        beforeWrite();
        throw new Error('should not reach mutation');
      });
      await f.engine.check(true);
      expect(f.rows.get('old')?.status).toBe('active');
      expect(f.ports.notice).not.toHaveBeenCalled();
    },
  );

  it('undoes only unchanged members of this batch and grants a full retention period', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.add('c');
    await f.engine.check(true);
    const batch = f.ports.notice.mock.calls[0][0].batchId;
    f.rows.get('b')!.status = 'deleted';
    f.rows.get('c')!.updatedAt++;
    expect(await f.engine.undo(batch)).toEqual({ restored: 1 });
    expect(f.rows.get('a')!.status).toBe('active');
    expect(await f.engine.preview()).toEqual({
      candidateCount: 0,
      keptCount: 1,
      lastCheckAt: 40 * DAY,
    });
    f.advance(6);
    await f.engine.check(true);
    expect(f.rows.get('a')!.status).toBe('active');
    f.advance(1);
    await f.engine.check(true);
    expect(f.rows.get('a')!.status).toBe('archived');
    expect(await f.engine.undo(batch)).toEqual({ restored: 0 });
  });

  it('continues past a failed archive and reports only committed items', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.ports.archive.mockRejectedValueOnce(new Error('storage unavailable'));
    await f.engine.check();
    expect(f.rows.get('a')!.status).toBe('active');
    expect(f.rows.get('b')!.status).toBe('archived');
    expect(f.ports.notice).toHaveBeenCalledWith(expect.objectContaining({ count: 1 }));
  });

  it('keeps the first undo available when a changed rule produces another batch', async () => {
    const f = fixture();
    f.add('a');
    await f.engine.check(true);
    const first = f.ports.notice.mock.calls[0][0].batchId;
    f.add('b');
    await f.engine.check(true);
    expect(await f.engine.undo(first)).toEqual({ restored: 1 });
    expect(f.rows.get('b')!.status).toBe('archived');
  });

  it('lets ordinary work run between archive chunks without holding a task lock', async () => {
    const f = fixture();
    for (let i = 0; i < 9; i++) f.add(String(i));
    f.ports.list.mockImplementation(async (after) =>
      [...f.rows.values()]
        .filter((row) => row.id > after && row.status === 'active')
        .map((row) => ({ ...row })),
    );
    let locked = false;
    f.ports.withLock = async (_id, run) => {
      locked = true;
      try {
        return await run();
      } finally {
        locked = false;
      }
    };
    f.ports.yieldToUser.mockImplementationOnce(async () => {
      expect(locked).toBe(false);
      expect(f.ports.archive).toHaveBeenCalledTimes(8);
      f.rows.get('8')!.lastActivityAt = 40 * DAY;
    });
    await f.engine.check();
    expect(f.rows.get('8')!.status).toBe('active');
    expect(f.ports.notice).toHaveBeenCalledWith(expect.objectContaining({ count: 8 }));
  });

  it('yields between read-only preview pages and rejects an owner change before reading again', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.add('c');
    f.ports.yieldToUser.mockImplementationOnce(async () => f.switchOwner());
    await expect(f.engine.preview()).rejects.toThrow('TASK_ARCHIVE_SCOPE_CHANGED');
    expect(f.ports.list).toHaveBeenCalledTimes(1);
    expect(f.ports.archive).not.toHaveBeenCalled();
  });

  it('shares an in-flight count without retaining task lists or stale completed results', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.add('c');
    const first = f.engine.preview();
    const second = f.engine.preview();
    expect(first).toBe(second);
    const expected = { candidateCount: 3, keptCount: 0, lastCheckAt: null };
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(f.ports.list).toHaveBeenCalledTimes(3);
    f.protection.drafts = new Set(['a']);
    expect(await f.engine.preview()).toEqual({
      candidateCount: 2,
      keptCount: 1,
      lastCheckAt: null,
    });
  });

  it('stops before the next scan page when disabled during a pause', async () => {
    const f = fixture();
    f.add('a');
    f.add('b');
    f.add('c');
    f.ports.yieldToUser.mockImplementationOnce(async () => {
      f.settings.enabled = false;
      f.engine.invalidate();
    });
    await f.engine.check();
    expect(f.rows.get('c')!.status).toBe('active');
    expect(f.ports.list).toHaveBeenCalledTimes(1);
    expect(f.ports.notice).toHaveBeenCalledWith(expect.objectContaining({ count: 2 }));
  });

  it('archives untouched bot-created tasks after 2 days while keeping taken-over, restored and user tasks for 7 days', async () => {
    const f = fixture();
    const botIds = new Set(['bot-untouched', 'bot-taken-over', 'bot-restored', 'bot-worktree']);
    const takenOverIds = new Set(['bot-taken-over']);
    const engine = createTaskArchiveEngine({
      ...f.ports,
      loadBotCreatedIds: async () => botIds,
      isUserTakenOver: async (id) => takenOverIds.has(id),
    });
    const threeDaysAgo = 37 * DAY;
    f.add('bot-untouched', { lastActivityAt: threeDaysAgo });
    f.add('bot-taken-over', { lastActivityAt: threeDaysAgo });
    f.add('bot-restored', { lastActivityAt: threeDaysAgo });
    f.add('bot-worktree', { lastActivityAt: threeDaysAgo, worktreePath: '/tmp/wt' });
    f.add('user-task', { lastActivityAt: threeDaysAgo });
    f.restored['bot-restored'] = 37 * DAY;

    expect(await engine.preview()).toEqual({ candidateCount: 1, keptCount: 4, lastCheckAt: null });
    await engine.check(true);
    expect(f.rows.get('bot-untouched')!.status).toBe('archived');
    expect(f.rows.get('bot-taken-over')!.status).toBe('active');
    expect(f.rows.get('bot-restored')!.status).toBe('active');
    expect(f.rows.get('bot-worktree')!.status).toBe('active');
    expect(f.rows.get('user-task')!.status).toBe('active');
  });

  it('protects active, worktree, error-tail and user-taken-over handoff tasks in safeArchiveSkipReason', () => {
    const f = fixture();
    const clean = f.add('clean');
    const baseOpts = { protection: f.protection, busy: false };
    expect(safeArchiveSkipReason(clean, baseOpts)).toBeNull();
    expect(safeArchiveSkipReason(undefined, baseOpts)).toBe('not_found');
    expect(safeArchiveSkipReason({ ...clean, status: 'archived' }, baseOpts)).toBe('already_archived');
    expect(safeArchiveSkipReason({ ...clean, pinnedAt: DAY }, baseOpts)).toBe('pinned');
    expect(safeArchiveSkipReason({ ...clean, worktreePath: '/tmp/wt' }, baseOpts)).toBe('worktree');
    expect(safeArchiveSkipReason(clean, { ...baseOpts, hasErrorTail: true })).toBe('error');
    expect(safeArchiveSkipReason(clean, { ...baseOpts, userEngaged: true })).toBe('user_engaged');

    const handoffMeta = JSON.stringify({ origin: { kind: 'session', senderSessionId: 'bot-main' } });
    const imUserMeta = JSON.stringify({ origin: { kind: 'user', surface: 'im' } });
    const schedulerMeta = JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 's1' } });
    expect(isHandoffTakenOverByMessages([{ agentMeta: handoffMeta }])).toBe(false);
    expect(isHandoffTakenOverByMessages([{ agentMeta: handoffMeta }, { agentMeta: handoffMeta }])).toBe(false);
    expect(isHandoffTakenOverByMessages([{ agentMeta: handoffMeta }, { agentMeta: schedulerMeta }])).toBe(false);
    expect(isHandoffTakenOverByMessages([{ agentMeta: handoffMeta }, { agentMeta: imUserMeta }])).toBe(true);
    expect(isHandoffTakenOverByMessages([{ agentMeta: handoffMeta }, { agentMeta: null }])).toBe(true);
    expect(isHandoffTakenOverByMessages([{ agentMeta: handoffMeta }, { agentMeta: '{invalid' }])).toBe(true);
    expect(isHandoffTakenOverByMessages([{ agentMeta: null }, { agentMeta: null }])).toBe(false);
  });

  it('protects borrowed managed worktrees across POSIX and Windows paths while allowing regular directories', async () => {
    const f = fixture();
    const clean = f.add('clean', { workingDir: '/repo/app' });
    const borrowed = f.add('borrowed', { workingDir: '/repo/.cindy-worktrees/wt-1/src' });
    const legacyBorrowed = f.add('legacy-borrowed', { workingDir: '/repo/.xdt-worktrees/wt-2' });
    const winBorrowed = f.add('win-borrowed', { workingDir: 'C:\\Repo\\.CINDY-WORKTREES\\wt-3\\src' });
    const safeOpts = { protection: f.protection, busy: false };
    const idleOpts = { now: 40 * DAY, days: 7, protection: f.protection, busy: false };

    for (const workingDir of [
      '/repo/.cindy-worktrees/wt',
      '/repo/.cindy-worktrees/wt/',
      '/repo/.cindy-worktrees/wt/packages/app',
      '/repo/.xdt-worktrees/legacy',
      'C:\\Repo\\.cindy-worktrees\\wt',
      'C:/Repo/.CINDY-WORKTREES/wt/src',
      '\\\\?\\C:\\Repo\\.cindy-worktrees\\wt',
      '\\\\Server\\Share\\Repo\\.cindy-worktrees\\wt',
    ]) {
      expect(safeArchiveSkipReason({ ...clean, workingDir }, safeOpts)).toBe('worktree');
      expect(taskArchiveKeepReason({ ...clean, workingDir }, idleOpts)).toBe('worktree');
    }

    for (const workingDir of [
      null,
      '',
      '   ',
      '/repo/app',
      '/repo/.cindy-worktrees',
      '/repo/.cindy-worktrees/',
      '/repo/.cindy-worktrees/wt/..',
      '/repo/.cindy-worktrees-backup/wt',
      '/repo/.worktrees/feature',
      '/repo/.claude/worktrees/feature',
      '/repo/.CINDY-WORKTREES/wt',
    ]) {
      expect(safeArchiveSkipReason({ ...clean, workingDir }, safeOpts)).toBeNull();
      expect(taskArchiveKeepReason({ ...clean, workingDir }, idleOpts)).toBeNull();
    }

    expect(
      safeArchiveSkipReason({ ...clean, remoteHostId: 'host-1', workingDir: '/repo/.cindy-worktrees/wt' }, safeOpts),
    ).toBe('managed');
    expect(
      taskArchiveKeepReason({ ...clean, remoteHostId: 'host-1', workingDir: '/repo/.cindy-worktrees/wt' }, idleOpts),
    ).toBe('unknown');

    const engine = createTaskArchiveEngine(f.ports);
    expect(await engine.preview()).toEqual({ candidateCount: 1, keptCount: 3, lastCheckAt: null });
    await engine.check(true);
    expect(f.rows.get(clean.id)!.status).toBe('archived');
    expect(f.rows.get(borrowed.id)!.status).toBe('active');
    expect(f.rows.get(legacyBorrowed.id)!.status).toBe('active');
    expect(f.rows.get(winBorrowed.id)!.status).toBe('active');
  });

  it('protects symlinked and unverifiable borrowed worktrees during idle preview and locked archive', async () => {
    const f = fixture();
    const clean = f.add('clean', { workingDir: '/repo/app' });
    const symlinked = f.add('symlinked', { workingDir: '/aliases/wt-link' });
    const unverifiable = f.add('unverifiable', { workingDir: '/restricted/dir' });
    const raced = f.add('raced', { workingDir: '/repo/plain' });
    let lockedReadCount = 0;
    const engine = createTaskArchiveEngine({
      ...f.ports,
      read: async (id) => {
        const row = f.rows.get(id);
        if (id === raced.id && row && ++lockedReadCount === 1) {
          return { ...row, workingDir: '/aliases/wt-link' };
        }
        return row;
      },
      worktreeKeepReason: async (row) => {
        if (row.workingDir === '/aliases/wt-link') return 'worktree';
        if (row.workingDir === '/restricted/dir') return 'unknown';
        return null;
      },
    });

    expect(await engine.preview()).toEqual({ candidateCount: 2, keptCount: 2, lastCheckAt: null });
    await engine.check(true);
    expect(f.rows.get(clean.id)!.status).toBe('archived');
    expect(f.rows.get(symlinked.id)!.status).toBe('active');
    expect(f.rows.get(unverifiable.id)!.status).toBe('active');
    expect(f.rows.get(raced.id)!.status).toBe('active');
  });

  it('uses physical worktree inspection by default when no custom worktreeKeepReason port is supplied', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-archive-engine-symlink-'));
    try {
      const target = path.join(tmp, 'repo', '.cindy-worktrees', 'wt-real');
      const subTarget = path.join(target, 'src');
      const alias = path.join(tmp, 'alias-dir');
      const subAlias = path.join(tmp, 'alias-sub');
      const plain = path.join(tmp, 'plain-dir');
      fs.mkdirSync(subTarget, { recursive: true });
      fs.mkdirSync(plain, { recursive: true });
      fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(subTarget, subAlias, process.platform === 'win32' ? 'junction' : 'dir');
      const f = fixture();
      const clean = f.add('clean', { workingDir: plain });
      const symlinked = f.add('symlinked', { workingDir: path.join(alias, 'missing-sub') });
      const symlinkedParent = process.platform !== 'win32'
        ? f.add('symlinked-parent', { workingDir: `${subAlias}${path.sep}..` })
        : null;
      const doubleSlashSymlink = process.platform !== 'win32'
        ? f.add('double-slash-symlink', { workingDir: `/${alias}` })
        : null;
      const expectedKept = 1 + (symlinkedParent ? 1 : 0) + (doubleSlashSymlink ? 1 : 0);
      const engine = createTaskArchiveEngine(f.ports);
      expect(await engine.preview()).toEqual({ candidateCount: 1, keptCount: expectedKept, lastCheckAt: null });
      await engine.check(true);
      expect(f.rows.get(clean.id)!.status).toBe('archived');
      expect(f.rows.get(symlinked.id)!.status).toBe('active');
      if (symlinkedParent) expect(f.rows.get(symlinkedParent.id)!.status).toBe('active');
      if (doubleSlashSymlink) expect(f.rows.get(doubleSlashSymlink.id)!.status).toBe('active');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
