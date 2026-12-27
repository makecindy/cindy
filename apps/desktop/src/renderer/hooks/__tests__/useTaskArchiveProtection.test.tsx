// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaskArchiveEngine } from '../../../main/task-management/engine';
import type { ArchiveCandidateRow, ArchiveProtection } from '../../../main/task-management/eligibility';
import {
  TASK_ARCHIVE_DAY_MS as DAY,
  type TaskArchiveNotice,
  type TaskArchiveSettings,
} from '../../../shared/taskManagement';
import { ToastContainer } from '@/components/ui/toast/ToastContainer';
import { toast } from '@/lib/toast';
import { useTaskArchiveProtection } from '../useTaskArchiveProtection';

vi.mock('@/lib/composerDraftStore', () => ({
  getComposerDraftSessionIds: () => [],
  subscribeAllDraftPresence: () => () => undefined,
}));

const mockLanguage = vi.hoisted(() => ({ value: 'zh' as 'zh' | 'en' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => {
    const language = mockLanguage.value;
    return {
      t: (key: string, params?: Record<string, unknown>) => {
        if (key === 'taskManagement.archivedNotice') {
          return language === 'en'
            ? `Automatically archived idle sessions: ${params?.count}`
            : `已自动归档 ${params?.count} 个闲置任务`;
        }
        if (key === 'taskManagement.undo') return language === 'en' ? 'Undo' : '撤销';
        if (key === 'taskManagement.undoFailed') {
          return language === 'en'
            ? 'Could not undo. Restore the sessions from Archived.'
            : '未能撤销，请在已归档任务中恢复。';
        }
        if (key === 'taskManagement.undoPartial') {
          return language === 'en'
            ? `Restored ${params?.restored} of ${params?.total} sessions. Check Archived for the rest.`
            : `已恢复 ${params?.restored} / ${params?.total} 个任务，其余请在已归档任务中查看。`;
        }
        return key;
      },
    };
  },
}));

function createArchiveHarness() {
  let now = 40 * DAY;
  const scope = 'owner-1:1';
  const settings: TaskArchiveSettings = { enabled: true, days: 7 };
  const restored: Record<string, number> = {};
  const protection: ArchiveProtection = {
    ready: true,
    viewed: new Set(),
    drafts: new Set(),
    remoteUnknown: false,
  };
  const rows = new Map<string, ArchiveCandidateRow>();
  const listeners = new Set<(notice: TaskArchiveNotice) => void>();

  const add = (id: string) => {
    rows.set(id, {
      id,
      status: 'active',
      updatedAt: DAY,
      lastActivityAt: DAY,
      pinnedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      userSendAt: null,
      hiddenAt: null,
      source: 'desktop',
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
    });
  };

  const engine = createTaskArchiveEngine({
    scope: () => scope,
    ownerId: () => 'owner-1',
    settings: () => settings,
    canRun: () => true,
    restoredAt: () => restored,
    countActive: async () => [...rows.values()].filter((r) => r.status === 'active').length,
    list: async (after) =>
      [...rows.values()]
        .filter((r) => r.id > after && r.status === 'active')
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((r) => ({ ...r })),
    read: async (id) => rows.get(id),
    protection: () => protection,
    busy: () => false,
    waiting: () => false,
    pending: async () => false,
    withLock: async (_id, run) => run(),
    archive: async (id, _cutoff, beforeWrite) => {
      beforeWrite();
      const row = rows.get(id)!;
      row.status = 'archived';
      row.updatedAt = now;
      return now;
    },
    restore: async (id, beforeWrite) => {
      beforeWrite();
      const row = rows.get(id)!;
      row.status = 'active';
      restored[id] = now;
    },
    notice: (value) => {
      for (const listener of listeners) listener(value);
    },
    now: () => now,
    warn: () => undefined,
    yieldToUser: async () => undefined,
    loadBotCreatedIds: async () => new Set(),
    isUserTakenOver: async () => false,
  });

  const undoSpy = vi.fn((batchId: string) => engine.undo(batchId));

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      taskManagement: {
        protect: vi.fn(async () => undefined),
        undo: undoSpy,
        onArchived: (cb: (notice: TaskArchiveNotice) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    },
  });

  return {
    engine,
    rows,
    undoSpy,
    add,
    advanceMs: (ms: number) => {
      now += ms;
    },
  };
}

function Harness({ ownerId = 'owner-1', ownerGeneration = 1 }: { ownerId?: string | null; ownerGeneration?: number }) {
  useTaskArchiveProtection(ownerId, ownerGeneration, null);
  return <ToastContainer />;
}

describe('useTaskArchiveProtection undo feedback', () => {
  beforeEach(() => {
    mockLanguage.value = 'zh';
    vi.useFakeTimers();
    act(() => {
      toast.dismissAll();
      vi.advanceTimersByTime(400);
    });
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useFakeTimers();
    act(() => {
      toast.dismissAll();
      vi.advanceTimersByTime(400);
    });
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows undoFailed toast when clicking undo after the 60s batch window expires', async () => {
    const h = createArchiveHarness();
    h.add('task-1');
    h.add('task-2');
    render(<Harness />);

    await act(async () => {
      await h.engine.check(true);
    });

    const undoButton = await screen.findByRole('button', { name: '撤销' });
    h.advanceMs(61_000);
    await act(async () => {
      fireEvent.click(undoButton);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(h.undoSpy).toHaveBeenCalledTimes(1);
    });
    expect((await screen.findByRole('alert')).textContent).toContain('未能撤销，请在已归档任务中恢复。');
    expect(h.rows.get('task-1')?.status).toBe('archived');
    expect(h.rows.get('task-2')?.status).toBe('archived');
  });

  it('shows undoFailed toast when another window already undid the batch', async () => {
    const h = createArchiveHarness();
    h.add('task-1');
    render(<Harness />);

    let batchId = '';
    const origOnArchived = window.electronAPI.taskManagement.onArchived;
    let captured: TaskArchiveNotice | null = null;
    const unsub = origOnArchived((n) => {
      captured = n;
    });

    await act(async () => {
      await h.engine.check(true);
    });
    unsub();
    batchId = captured!.batchId;

    const firstUndo = await h.engine.undo(batchId);
    expect(firstUndo).toEqual({ restored: 1 });

    const undoButton = await screen.findByRole('button', { name: '撤销' });
    await act(async () => {
      fireEvent.click(undoButton);
      await Promise.resolve();
    });

    expect((await screen.findByRole('alert')).textContent).toContain('未能撤销，请在已归档任务中恢复。');
  });

  it('shows partial restore notice when only part of the batch is restored', async () => {
    const h = createArchiveHarness();
    h.add('task-1');
    h.add('task-2');
    render(<Harness />);

    await act(async () => {
      await h.engine.check(true);
    });

    h.rows.get('task-2')!.updatedAt += 1;

    const undoButton = await screen.findByRole('button', { name: '撤销' });
    await act(async () => {
      fireEvent.click(undoButton);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(h.rows.get('task-1')?.status).toBe('active');
    });
    expect(h.rows.get('task-2')?.status).toBe('archived');
    expect(
      await screen.findByText('已恢复 1 / 2 个任务，其余请在已归档任务中查看。'),
    ).toBeTruthy();
  });

  it('stays quiet when all archived tasks are restored within 60s', async () => {
    const h = createArchiveHarness();
    h.add('task-1');
    h.add('task-2');
    render(<Harness />);

    await act(async () => {
      await h.engine.check(true);
    });

    const undoButton = await screen.findByRole('button', { name: '撤销' });
    await act(async () => {
      fireEvent.click(undoButton);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(h.rows.get('task-1')?.status).toBe('active');
      expect(h.rows.get('task-2')?.status).toBe('active');
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/已恢复 1/)).toBeNull();
  });

  it('does not show stale undo feedback after switching accounts or unmounting while undo is in flight', async () => {
    const h = createArchiveHarness();
    h.add('task-1');

    let resolvePendingUndo!: (value: { restored: number }) => void;
    let rejectPendingUndo!: (err: Error) => void;
    h.undoSpy
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePendingUndo = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPendingUndo = reject;
          }),
      );

    const view = render(<Harness ownerId="owner-1" ownerGeneration={1} />);
    await act(async () => {
      await h.engine.check(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(h.undoSpy).toHaveBeenCalledTimes(1));

    view.rerender(<Harness ownerId="owner-2" ownerGeneration={2} />);
    await act(async () => {
      resolvePendingUndo({ restored: 0 });
    });
    expect(screen.queryByRole('alert')).toBeNull();

    h.add('task-2');
    view.rerender(<Harness ownerId="owner-1" ownerGeneration={3} />);
    await act(async () => {
      await h.engine.check(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(h.undoSpy).toHaveBeenCalledTimes(2));

    view.unmount();
    await act(async () => {
      rejectPendingUndo(new Error('owner changed'));
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a second undo click for the same archive notice', async () => {
    const h = createArchiveHarness();
    h.add('task-1');
    render(<Harness />);
    await act(async () => {
      await h.engine.check(true);
    });

    const undoButton = await screen.findByRole('button', { name: '撤销' });
    await act(async () => {
      fireEvent.click(undoButton);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(h.rows.get('task-1')?.status).toBe('active');
    });

    await act(async () => {
      fireEvent.click(undoButton);
      await Promise.resolve();
    });
    expect(h.undoSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps undo feedback after switching language and uses the language at click time', async () => {
    const h = createArchiveHarness();
    h.add('task-1');
    h.add('task-2');
    const view = render(<Harness />);
    await act(async () => {
      await h.engine.check(true);
    });

    h.rows.get('task-2')!.updatedAt += 1;
    mockLanguage.value = 'en';
    view.rerender(<Harness />);

    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => {
      expect(h.rows.get('task-1')?.status).toBe('active');
    });
    expect(
      await screen.findByText('Restored 1 of 2 sessions. Check Archived for the rest.'),
    ).toBeTruthy();
  });
});
