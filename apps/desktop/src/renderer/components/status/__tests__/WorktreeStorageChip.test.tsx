// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import type { Session } from '@/lib/ccAgent.types';
import { resetSessionBackgroundActivityStoreForTests } from '@/lib/sessionBackgroundActivityStore';
import { clearSessionStarting, markSessionStarting } from '@/lib/sessionStartingStore';
import { toast } from '@/lib/toast';
import type {
  WorktreeAutoCleanupPolicy,
  WorktreeCleanupCandidatesResponse,
} from '../../../../shared/worktreeWorkspaceClutter';
import {
  getWorktreeStorageCacheStatsForTests,
  MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES,
  resetWorktreeStorageCacheForTests,
  seedWorktreeStorageSnapshotForTests,
} from '../useWorktreeStorageSnapshot';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { computeWorktreeStorageViewModel, formatWorktreeStorageBytes } from '../worktreeStorageModel';
import { WorktreeStorageChip } from '../WorktreeStorageChip';

function resolveLocaleKey(key: string): string {
  const parts = key.split('.');
  let current: unknown = zhCN;
  for (const part of parts) {
    if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof current === 'string' ? current : key;
}

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
      t: (key: string, options: Record<string, string | number> = {}) => {
        const template = resolveLocaleKey(key);
        return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
          name in options ? String(options[name]) : '',
        );
      },
    }),
  };
});

const mockSessions = vi.hoisted(() => ({ current: [] as Session[] }));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({
    sessions: mockSessions.current,
    isLoading: false,
    error: null,
    effectiveIncludeArchived: 'active',
    createSession: vi.fn(),
    refreshSessions: vi.fn(),
    patchLocal: vi.fn(),
  }),
}));

vi.mock('@/features/scheduler/lib/archiveScheduleWarning', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/scheduler/lib/archiveScheduleWarning')>();
  return {
    ...actual,
    loadActiveBoundSchedules: vi.fn(async () => new Map()),
  };
});

const GB = 1024 * 1024 * 1024;

function makeCandidatesResponse(
  overrides: Partial<WorktreeCleanupCandidatesResponse> = {},
): WorktreeCleanupCandidatesResponse {
  return {
    baseRepo: 'D:\\repos\\flash-party-retro',
    totalIdleBytes: Math.round(14.2 * GB),
    safeReclaimableBytes: Math.round(14.2 * GB),
    isMacOs: false,
    usesMultibox: true,
    items: [
      {
        path: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison',
        name: 'bold-edison',
        branch: 'cindy/bold-edison',
        managed: true,
        category: 'protected',
        sizeBytes: Math.round(3.8 * GB),
        dirtyFiles: 0,
        unpushedCommits: 0,
        merged: false,
        hasKeepSentinel: false,
        failedRecycle: false,
        idleDays: 0,
        protectedReason: 'active-session',
      },
      {
        path: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\brave-tesla',
        name: 'brave-tesla',
        branch: 'cindy/brave-tesla',
        managed: true,
        category: 'protected',
        sizeBytes: Math.round(3.4 * GB),
        dirtyFiles: 0,
        unpushedCommits: 0,
        merged: false,
        hasKeepSentinel: false,
        failedRecycle: false,
        idleDays: 9,
        protectedReason: 'active-session',
      },
      {
        path: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\keen-hopper',
        name: 'keen-hopper',
        branch: 'cindy/keen-hopper',
        managed: true,
        category: 'caution',
        sizeBytes: Math.round(2.2 * GB),
        dirtyFiles: 2,
        unpushedCommits: 0,
        merged: false,
        hasKeepSentinel: false,
        failedRecycle: false,
        idleDays: 6,
      },
      {
        path: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\fix-hitbox-sync',
        name: 'fix-hitbox-sync',
        branch: 'cindy/fix-hitbox-sync',
        managed: true,
        category: 'safe',
        sizeBytes: Math.round(8.6 * GB),
        dirtyFiles: 0,
        unpushedCommits: 0,
        merged: true,
        hasKeepSentinel: false,
        failedRecycle: false,
        idleDays: 9,
      },
      {
        path: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\refactor-lobby-ui',
        name: 'refactor-lobby-ui',
        branch: 'cindy/refactor-lobby-ui',
        managed: true,
        category: 'safe',
        sizeBytes: Math.round(5.6 * GB),
        dirtyFiles: 0,
        unpushedCommits: 0,
        merged: false,
        hasKeepSentinel: false,
        failedRecycle: false,
        idleDays: 6,
      },
    ],
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session>): Session {
  return {
    id: 'sess-1',
    userId: 'user-1',
    title: '任务标题',
    workingDir: 'D:\\repos\\flash-party-retro',
    workspaceKind: 'project',
    model: 'claude-sonnet',
    effort: 'medium',
    permissionMode: 'default',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200_000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('worktreeStorageModel', () => {
  it('hides trigger only when repo has no worktrees, shows worktrees on main repo even without safe items, and formats sizes without tilde', () => {
    const emptyResponse = makeCandidatesResponse({
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      items: [],
    });
    const emptyMainVm = computeWorktreeStorageViewModel({
      response: emptyResponse,
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: 'sess-main',
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(emptyMainVm.shouldRenderTrigger).toBe(false);

    const activeOnlyResponse = makeCandidatesResponse({
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      items: [makeCandidatesResponse().items[0]],
    });
    const mainWithWorktreesVm = computeWorktreeStorageViewModel({
      response: activeOnlyResponse,
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: 'sess-main',
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(mainWithWorktreesVm.shouldRenderTrigger).toBe(true);
    expect(mainWithWorktreesVm.totalBytes).toBe(Math.round(3.8 * GB));

    const worktreeVm = computeWorktreeStorageViewModel({
      response: activeOnlyResponse,
      isWorktreeSession: true,
      currentWorktreePath: 'D:/repos/flash-party-retro/.cindy-worktrees/bold-edison/',
      currentSessionId: 'sess-cur',
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(worktreeVm.shouldRenderTrigger).toBe(true);
    expect(worktreeVm.currentItem?.isCurrent).toBe(true);
    expect(worktreeVm.currentItem?.shortName).toBe('bold-edison');
    expect(formatWorktreeStorageBytes(Math.round(3.8 * GB))).toBe('3.8 GB');
  });

  it('flags low disk below 10% free, critical below 5%, and marks clean managed unpushed worktrees as confirm-cleanable', () => {
    const healthyVm = computeWorktreeStorageViewModel({
      response: makeCandidatesResponse({
        diskFreeBytes: 25 * GB,
        diskTotalBytes: 200 * GB,
      }),
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(healthyVm.isDiskLow).toBe(false);
    expect(healthyVm.isDiskCritical).toBe(false);

    const lowDiskVm = computeWorktreeStorageViewModel({
      response: makeCandidatesResponse({
        diskFreeBytes: 18 * GB,
        diskTotalBytes: 200 * GB,
        items: [
          {
            path: 'D:\\repos\\cindy\\.cindy-worktrees\\pr-squashed',
            name: 'fix/pr-squashed',
            branch: 'fix/pr-squashed',
            managed: true,
            category: 'caution',
            sizeBytes: Math.round(0.6 * GB),
            dirtyFiles: 0,
            unpushedCommits: 2,
            merged: false,
            hasKeepSentinel: false,
            failedRecycle: false,
            idleDays: 5,
          },
          {
            path: 'D:\\repos\\cindy-external',
            name: 'fix/external',
            branch: 'fix/external',
            managed: false,
            category: 'caution',
            sizeBytes: Math.round(0.4 * GB),
            dirtyFiles: 0,
            unpushedCommits: 1,
            merged: false,
            hasKeepSentinel: false,
            failedRecycle: false,
            idleDays: 5,
          },
        ],
      }),
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(lowDiskVm.isDiskLow).toBe(true);
    expect(lowDiskVm.isDiskCritical).toBe(false);
    expect(lowDiskVm.diskFreePercent).toBe(9);
    const managedUnpushed = lowDiskVm.reclaimableItems.find((i) => i.candidate.managed);
    const externalUnpushed = lowDiskVm.inUseItems.find((i) => !i.candidate.managed);
    expect(managedUnpushed?.needsUnpushedConfirm).toBe(true);
    expect(externalUnpushed?.canForceDelete).toBe(true);

    const criticalVm = computeWorktreeStorageViewModel({
      response: makeCandidatesResponse({
        diskFreeBytes: 8 * GB,
        diskTotalBytes: 200 * GB,
      }),
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(criticalVm.isDiskLow).toBe(true);
    expect(criticalVm.isDiskCritical).toBe(true);
  });

  it.each([
    ['locked', false, true, 'unchecked', false],
    ['keep-sentinel', true, true, 'unchecked', false],
    ['active-session', true, true, 'unchecked', false],
    ['locked', false, false, 'locked', true],
    ['keep-sentinel', true, false, 'keep-sentinel', true],
    ['active-session', true, false, 'keep-sentinel', true],
    ['active-session', false, false, null, false],
    ['running-session', true, false, 'running', false],
  ] as const)('offers force deletion of a protected worktree only after checking it (%s, keep: %s, unchecked: %s)', (
    protectedReason, hasKeepSentinel, unchecked, lockReason, canForceDelete,
  ) => {
    const repo = '/repo/.cindy-worktrees';
    const items: WorktreeCleanupCandidatesResponse['items'] = [
      {
        path: `${repo}/healthy`, name: 'healthy', managed: true, category: 'safe', sizeBytes: 4096, sizeApproximate: false,
        sizeMeasuredAt: 1, dirtyFiles: 0, unpushedCommits: 0, merged: true, hasKeepSentinel: false, failedRecycle: false, idleDays: 0,
      },
      {
        path: `${repo}/idle`, name: 'cindy/idle', branch: 'cindy/idle', managed: true, category: 'protected', protectedReason,
        dirtyFiles: 0, unpushedCommits: 0, merged: false, hasKeepSentinel, failedRecycle: false, idleDays: 0,
        ...(unchecked ? { unchecked } : {}),
      },
    ];
    const view = computeWorktreeStorageViewModel({
      response: makeCandidatesResponse({ items }),
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      activeSessions: [],
      runningSessionIds: new Set(),
    });
    expect(view.reclaimableItems.map(item => item.candidate.path)).toEqual([`${repo}/healthy`]);
    expect(view.inUseItems.map(item => [item.candidate.path, item.lockReason, item.canForceDelete, item.canArchive]))
      .toEqual([[`${repo}/idle`, lockReason, canForceDelete, false]]);
  });
});

describe('WorktreeStorageChip', () => {
  let candidatesMock: ReturnType<typeof vi.fn>;
  let cleanIdleMock: ReturnType<typeof vi.fn>;
  let getPolicyMock: ReturnType<typeof vi.fn>;
  let setPolicyMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetWorktreeStorageCacheForTests();
    mockSessions.current = [
      makeSession({
        id: 'sess-cur',
        title: '修复受击顿帧同步',
        worktreePath: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison',
        updatedAt: '2026-12-08T08:00:00.000Z',
      }),
      makeSession({
        id: 'sess-old',
        title: '优化匹配断线重连提示',
        worktreePath: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\brave-tesla',
        updatedAt: '2026-11-29T08:00:00.000Z',
      }),
    ];

    const initial = makeCandidatesResponse();
    candidatesMock = vi.fn().mockResolvedValue(initial);
    cleanIdleMock = vi.fn().mockResolvedValue({
      removedCount: 2,
      reclaimedBytes: Math.round(14.2 * GB),
      results: [],
    });
    const policy: WorktreeAutoCleanupPolicy = {
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false,
    };
    getPolicyMock = vi.fn().mockResolvedValue(policy);
    setPolicyMock = vi.fn().mockImplementation(async (patch) => ({
      ...policy,
      ...patch,
      customized: true,
    }));

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      worktreeCleanupCandidates: candidatesMock,
      worktreeCleanupIdle: cleanIdleMock,
      worktreeGetAutoCleanupPolicy: getPolicyMock,
      worktreeSetAutoCleanupPolicy: setPolicyMock,
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    clearSessionStarting('sess-cur');
    clearSessionStarting('sess-main');
    resetSessionBackgroundActivityStoreForTests();
    resetWorktreeStorageCacheForTests();
    setDataOwnerGeneration(null, 0);
  });

  async function renderCached(element: Parameters<typeof render>[0], initial?: WorktreeCleanupCandidatesResponse) {
    seedWorktreeStorageSnapshotForTests(initial ?? await candidatesMock.getMockImplementation()?.());
    return render(element);
  }

  it('keeps partial measurements marked in the footer, tooltip and batch cleanup confirmation', async () => {
    const snapshot = makeCandidatesResponse();
    snapshot.items[0].sizeApproximate = true;
    snapshot.items[3].sizeApproximate = true;
    candidatesMock.mockResolvedValue(snapshot);
    await renderCached(<WorktreeStorageChip baseRepo={snapshot.baseRepo} isWorktreeSession
      currentWorktreePath={snapshot.items[0].path} currentSessionId="sess-cur" isRunning={false} onArchiveSession={vi.fn()} />);
    const trigger = screen.getByTestId('worktree-storage-trigger');
    expect.soft(trigger.textContent).toBe('可清理 ≥ 14.2 GB');
    fireEvent.focus(trigger);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    const tooltip = screen.getByRole('tooltip');
    expect.soft(tooltip.textContent).toContain('≥ 3.8 GB');
    expect.soft(tooltip.textContent).toContain('≥ 14.2 GB');
    await act(async () => { fireEvent.click(trigger); });
    expect(screen.getByTestId('worktree-storage-total').textContent).toBe('≥ 23.6 GB');
    const clean = screen.getByTestId('worktree-storage-clean-all');
    expect.soft(clean.textContent).toBe('清理全部 · ≥ 14.2 GB');
    fireEvent.click(clean);
    expect(screen.getByRole('alertdialog').textContent).toContain('≥ 14.2 GB');
  });

  it.each(['missing', 'older'] as const)('shows the current lower bound with a %s candidate measurement', async state => {
    const snapshot = makeCandidatesResponse();
    const current = snapshot.items[0];
    snapshot.items = state === 'missing' ? [] : [{ ...current, sizeMeasuredAt: 100, sizeApproximate: false }];
    candidatesMock.mockResolvedValue(snapshot);
    Object.assign(window.electronAPI, {
      worktreeCurrentSizeV2: vi.fn().mockResolvedValue({ bytes: 2 * GB, measuredAt: 200, approximate: true }),
    });
    await renderCached(<WorktreeStorageChip baseRepo={snapshot.baseRepo} isWorktreeSession
      currentWorktreePath={current.path} currentSessionId="sess-cur" isRunning={false} onArchiveSession={vi.fn()} />, snapshot);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(screen.getByTestId('worktree-storage-seg-current').textContent).toBe('≥ 2.0 GB');
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(screen.getByTestId('worktree-storage-total').textContent).toBe('≥ 2.0 GB');
    expect(screen.getByText(/bold-edison.*≥ 2\.0 GB/)).toBeTruthy();
  });

  it('shows a neutral measuring segment, opens the in-use tab and falls back after a null result', async () => {
    const base = makeCandidatesResponse();
    const current = { ...base.items[0], sizeBytes: undefined };
    const snapshot = { ...base, items: [current], totalIdleBytes: 0, safeReclaimableBytes: 0 };
    const response = Promise.withResolvers<null>();
    Object.assign(window.electronAPI, { worktreeCurrentSize: vi.fn(() => response.promise) });
    candidatesMock.mockResolvedValue(snapshot);
    await renderCached(<WorktreeStorageChip baseRepo={base.baseRepo} isWorktreeSession
      currentWorktreePath={current.path} currentSessionId="sess-cur" isRunning={false} onArchiveSession={vi.fn()} />, snapshot);

    const trigger = screen.getByTestId('worktree-storage-trigger');
    await act(() => vi.advanceTimersByTimeAsync(2499));
    expect(trigger.textContent).toBe('未统计');
    await act(() => vi.advanceTimersByTimeAsync(1));
    const measuring = screen.getByTestId('worktree-storage-seg-measuring');
    expect(measuring.textContent).toBe('统计中');
    expect(measuring.className).not.toContain('usage-model-1');
    expect(trigger.className).toContain('text-[var(--text-secondary)]');
    expect(screen.getByTestId('worktree-storage-trigger-measuring').getAttribute('class')).toContain('animate-spinner');
    fireEvent.focus(trigger);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByRole('tooltip').textContent).toBe('正在统计当前 worktree 空间');

    await act(async () => { fireEvent.click(trigger); });
    expect(screen.getByTestId('worktree-storage-tab-inuse').getAttribute('aria-selected')).toBe('true');
    await act(async () => response.resolve(null));
    expect(trigger.textContent).toBe('未统计');
  });

  it.each(['current', 'disk', 'reclaimable'] as const)('keeps the %s segment ahead of measuring', async segment => {
    const base = makeCandidatesResponse();
    const hasDiskWarning = segment === 'disk';
    const items = segment === 'reclaimable'
      ? base.items.map((item, index) => index === 0 ? { ...item, sizeBytes: undefined } : item)
      : [{ ...base.items[0], sizeBytes: segment === 'current' ? 8 * GB : undefined }];
    const snapshot = { ...base, items, diskFreeBytes: hasDiskWarning ? 8 * GB : undefined,
      diskTotalBytes: hasDiskWarning ? 200 * GB : undefined };
    const response = Promise.withResolvers<null>();
    const read = vi.fn(() => response.promise);
    Object.assign(window.electronAPI, { worktreeCurrentSize: read });
    await renderCached(<WorktreeStorageChip baseRepo={base.baseRepo} isWorktreeSession
      currentWorktreePath={items[0].path} currentSessionId="sess-cur" isRunning={false} onArchiveSession={vi.fn()} />, snapshot);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(read).toHaveBeenCalledOnce();
    expect(screen.getByTestId('worktree-storage-seg-' + segment)).toBeTruthy();
    expect(screen.queryByTestId('worktree-storage-seg-measuring')).toBeNull();
    if (segment === 'current') expect(screen.getByTestId('worktree-storage-seg-current').textContent).toBe('8.0 GB');
  });

  it('shows the measured size of a borrowed checkout without archiving its registered task', async () => {
    const base = makeCandidatesResponse();
    const current = { ...base.items[0], sizeBytes: undefined };
    const snapshot = { ...base, items: [current], totalIdleBytes: 0, safeReclaimableBytes: 0 };
    const borrower = makeSession({ id: 'borrower', worktreePath: null, workingDir: current.path });
    const archive = vi.fn().mockResolvedValue(true);
    mockSessions.current.push(borrower);
    Object.assign(window.electronAPI, { worktreeCurrentSize: vi.fn().mockResolvedValue({ bytes: 8 * GB, measuredAt: 100 }) });
    await renderCached(<WorktreeStorageChip baseRepo={base.baseRepo} isWorktreeSession
      currentWorktreePath={current.path} currentSessionId={borrower.id} isRunning={false} onArchiveSession={archive} />, snapshot);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(screen.getByTestId('worktree-storage-seg-current').textContent).toBe('8.0 GB');
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-footer-archive-btn')); });
    expect(archive).toHaveBeenCalledExactlyOnceWith(borrower);
  });

  it('shows a single labelled reclaimable segment, opens popover on the reclaimable tab with multibox badge, and cleans all safe worktrees', async () => {
    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    const trigger = await screen.findByTestId('worktree-storage-trigger');
    expect(screen.queryByTestId('worktree-storage-loading')).toBeNull();
    expect(trigger.textContent).toBe('可清理 14.2 GB');
    expect(screen.getByTestId('worktree-storage-seg-reclaimable').textContent).toBe('可清理 14.2 GB');
    expect(screen.queryByTestId('worktree-storage-seg-current')).toBeNull();
    expect(screen.queryByTestId('worktree-storage-seg-disk')).toBeNull();

    fireEvent.click(trigger);

    const popover = await screen.findByTestId('worktree-storage-popover');
    expect(popover.textContent).toContain('flash-party-retro');
    expect(popover.textContent).toContain('23.6 GB');
    expect(screen.getByTestId('worktree-storage-multibox-badge').textContent).toBe('multibox');
    expect(screen.getByTestId('worktree-storage-tab-reclaimable').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('worktree-storage-tab-inuse').getAttribute('aria-selected')).toBe('false');

    fireEvent.click(screen.getByTestId('worktree-storage-tab-inuse'));
    expect(popover.textContent).toContain('修复受击顿帧同步');

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.queryByTestId('worktree-storage-popover')).toBeNull();
    });

    fireEvent.click(trigger);
    const reclaimPopover = await screen.findByTestId('worktree-storage-popover');
    expect(screen.getByTestId('worktree-storage-tab-reclaimable').getAttribute('aria-selected')).toBe('true');
    expect(reclaimPopover.textContent).toContain('fix-hitbox-sync');

    const afterClean = makeCandidatesResponse({
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      items: makeCandidatesResponse().items.filter((item) => item.category !== 'safe'),
    });
    candidatesMock.mockResolvedValue(afterClean);

    let resolveClean!: (val: { removedCount: number; reclaimedBytes: number; results: never[] }) => void;
    cleanIdleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClean = resolve;
        }),
    );

    const cleanAllBtn = screen.getByTestId('worktree-storage-clean-all');
    expect(cleanAllBtn.textContent).toBe('清理全部 · 14.2 GB');
    fireEvent.click(cleanAllBtn);

    const safeDialog = await screen.findByRole('alertdialog');
    expect(safeDialog.textContent).toContain('清理 2 个闲置副本');
    fireEvent.click(screen.getByRole('button', { name: '确认清理' }));

    expect(await screen.findByTestId('worktree-storage-cleaning-overlay')).toBeTruthy();
    expect((screen.getByTestId('worktree-storage-tab-inuse') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      resolveClean({
        removedCount: 2,
        reclaimedBytes: Math.round(14.2 * GB),
        results: [],
      });
    });

    await waitFor(() => {
      expect(cleanIdleMock).toHaveBeenCalledWith({
        baseRepo: 'D:\\repos\\flash-party-retro',
        paths: [
          'D:\\repos\\flash-party-retro\\.cindy-worktrees\\fix-hitbox-sync',
          'D:\\repos\\flash-party-retro\\.cindy-worktrees\\refactor-lobby-ui',
        ],
        allowUnpushed: false,
        deleteMergedBranches: true,
      });
    });

    const banner = await screen.findByTestId('worktree-storage-done-banner');
    expect(banner.textContent).toContain('已清理 2 个副本');
    expect(banner.textContent).toContain('14.2 GB');
  });

  it('shows only the disk-free warning below 10% and allows confirmed cleanup of clean unpushed worktrees', async () => {
    const cindyResponse = makeCandidatesResponse({
      baseRepo: 'E:\\cindy',
      usesMultibox: false,
      totalIdleBytes: Math.round(0.3 * GB),
      safeReclaimableBytes: 0,
      diskFreeBytes: 16 * GB,
      diskTotalBytes: 200 * GB,
      items: [
        {
          path: 'E:\\cindy\\.cindy-worktrees\\fix-relay-legs',
          name: 'fix/agent-net-relay-legs',
          branch: 'fix/agent-net-relay-legs',
          managed: true,
          category: 'caution',
          sizeBytes: Math.round(0.15 * GB),
          dirtyFiles: 0,
          unpushedCommits: 1,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 10,
        },
        {
          path: 'E:\\cindy\\.cindy-worktrees\\fix-refusal-retry',
          name: 'fix/mobile-agent-net-refusal-retry',
          branch: 'fix/mobile-agent-net-refusal-retry',
          managed: true,
          category: 'caution',
          sizeBytes: Math.round(0.15 * GB),
          dirtyFiles: 0,
          unpushedCommits: 2,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 8,
        },
        {
          path: 'E:\\cindy-external-wt',
          name: 'fix/external-wt',
          branch: 'fix/external-wt',
          managed: false,
          category: 'caution',
          sizeBytes: Math.round(0.1 * GB),
          dirtyFiles: 0,
          unpushedCommits: 1,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 4,
        },
      ],
    });
    mockSessions.current = [];
    candidatesMock.mockResolvedValue(cindyResponse);
    cleanIdleMock.mockResolvedValue({
      removedCount: 2,
      reclaimedBytes: Math.round(0.3 * GB),
      results: [],
    });

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'E:\\cindy'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    const trigger = await screen.findByTestId('worktree-storage-trigger');
    expect(trigger.textContent).toBe('磁盘仅剩 16.0 GB');
    expect(screen.getByTestId('worktree-storage-seg-disk').textContent).toBe('磁盘仅剩 16.0 GB');
    expect(screen.queryByTestId('worktree-storage-seg-current')).toBeNull();
    expect(screen.queryByTestId('worktree-storage-seg-reclaimable')).toBeNull();

    fireEvent.click(trigger);

    const popover = await screen.findByTestId('worktree-storage-popover');
    expect(screen.getByTestId('worktree-storage-disk-low-note').textContent).toContain('16.0 GB');
    expect(screen.getByTestId('worktree-storage-disk-low-note').textContent).toContain('8%');
    expect(screen.getByTestId('worktree-storage-tab-reclaimable').textContent).toContain('可清理 (2)');
    expect(screen.getByTestId('worktree-storage-tab-inuse').textContent).toContain('使用中 (1)');
    expect(popover.textContent).toContain('有 1 条提交未上传');
    expect(popover.textContent).toContain('清理全部 · 307.2 MB');
    const cleanRowButtons = screen.getAllByTestId('worktree-storage-clean-one-btn');
    expect(cleanRowButtons).toHaveLength(2);
    expect(cleanRowButtons.every((btn) => btn.textContent === '')).toBe(true);

    fireEvent.click(screen.getByTestId('worktree-storage-clean-all'));
    const batchDialog = await screen.findByRole('alertdialog');
    expect(batchDialog.textContent).toContain('清理 2 个旧副本');

    fireEvent.click(screen.getByRole('button', { name: '确认清理' }));

    await waitFor(() => {
      expect(cleanIdleMock).toHaveBeenCalledWith({
        baseRepo: 'E:\\cindy',
        paths: [
          'E:\\cindy\\.cindy-worktrees\\fix-relay-legs',
          'E:\\cindy\\.cindy-worktrees\\fix-refusal-retry',
        ],
        allowUnpushed: true,
        deleteMergedBranches: true,
      });
    });

    cleanIdleMock.mockClear();
    fireEvent.click(screen.getByTestId('worktree-storage-tab-inuse'));
    expect(screen.queryByTestId('worktree-storage-clean-all')).toBeNull();
    expect(popover.textContent).toContain('外部 worktree');
    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    const forceDialog = await screen.findByRole('alertdialog');
    expect(forceDialog.textContent).toContain('强制删除 · fix/external-wt');
    expect(forceDialog.textContent).toContain('E:\\cindy-external-wt');
    expect(forceDialog.textContent).toContain('外部 worktree');

    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));

    await waitFor(() => {
      expect(cleanIdleMock).toHaveBeenCalledWith({
        baseRepo: 'E:\\cindy',
        paths: ['E:\\cindy-external-wt'],
        allowUnpushed: true,
        force: true,
        deleteMergedBranches: false,
      });
    });
  });

  it('keeps one quiet in-use segment when reclaimable space is under the highlight threshold and opens on the in-use tab', async () => {
    const quietResponse = makeCandidatesResponse({
      baseRepo: 'E:\\cindy',
      usesMultibox: false,
      totalIdleBytes: Math.round(0.3 * GB),
      safeReclaimableBytes: Math.round(0.3 * GB),
      diskFreeBytes: 120 * GB,
      diskTotalBytes: 200 * GB,
      items: [
        {
          path: 'E:\\cindy\\.cindy-worktrees\\calm-turing',
          name: 'calm-turing',
          branch: 'cindy/calm-turing',
          managed: true,
          category: 'protected',
          protectedReason: 'running-session',
          sizeBytes: Math.round(2.5 * GB),
          dirtyFiles: 0,
          unpushedCommits: 0,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 0,
        },
        {
          path: 'E:\\cindy\\.cindy-worktrees\\old-merged',
          name: 'old-merged',
          branch: 'cindy/old-merged',
          managed: true,
          category: 'safe',
          sizeBytes: Math.round(0.3 * GB),
          dirtyFiles: 0,
          unpushedCommits: 0,
          merged: true,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 20,
        },
      ],
    });
    mockSessions.current = [];
    candidatesMock.mockResolvedValue(quietResponse);

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'E:\\cindy'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    const trigger = await screen.findByTestId('worktree-storage-trigger');
    expect(trigger.textContent).toBe('2.5 GB');
    expect(screen.getByTestId('worktree-storage-seg-current').textContent).toBe('2.5 GB');
    expect(screen.queryByTestId('worktree-storage-seg-reclaimable')).toBeNull();
    expect(screen.queryByTestId('worktree-storage-seg-disk')).toBeNull();

    fireEvent.click(trigger);
    await screen.findByTestId('worktree-storage-popover');
    expect(screen.getByTestId('worktree-storage-tab-inuse').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('worktree-storage-tab-reclaimable').textContent).toContain('可清理 (1)');
  });

  it('shows running notice without force-delete button when clicking lock on a running task', async () => {
    mockSessions.current = [
      makeSession({
        id: 'sess-run',
        title: '移动端性能测试优化方案',
        worktreePath: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\trusty-engelbart',
      }),
    ];
    candidatesMock.mockResolvedValue(
      makeCandidatesResponse({
        totalIdleBytes: 0,
        safeReclaimableBytes: 0,
        items: [
          {
            path: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\trusty-engelbart',
            name: 'trusty-engelbart',
            branch: 'cindy/trusty-engelbart',
            managed: true,
            category: 'protected',
            sizeBytes: Math.round(1.4 * GB),
            dirtyFiles: 0,
            unpushedCommits: 0,
            merged: false,
            hasKeepSentinel: false,
            failedRecycle: false,
            idleDays: 0,
            protectedReason: 'running-session',
          },
        ],
      }),
    );

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    fireEvent.click(await screen.findByTestId('worktree-storage-trigger'));
    await screen.findByTestId('worktree-storage-popover');

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    const runningDialog = await screen.findByRole('alertdialog');
    expect(runningDialog.textContent).toContain('任务正在运行中');
    expect(runningDialog.textContent).toContain('移动端性能测试优化方案');
    expect(screen.queryByRole('button', { name: '强制删除' })).toBeNull();
  });

  it.each(['confirmation', 'completion'])('keeps partial sizes marked in archive %s', async (stage) => {
    const snapshot = makeCandidatesResponse();
    snapshot.items[1].sizeApproximate = true;
    candidatesMock.mockResolvedValue(snapshot);
    await renderCached(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <WorktreeStorageChip
            baseRepo={snapshot.baseRepo}
            isWorktreeSession
            currentWorktreePath={snapshot.items[0].path}
            currentSessionId="sess-cur"
            isRunning={false}
            onArchiveSession={stage === 'completion' ? vi.fn().mockResolvedValue(true) : undefined}
          />
        </ConfirmDialogProvider>
      </MemoryRouter>,
      snapshot,
    );
    vi.useRealTimers();
    fireEvent.click(screen.getByTestId('worktree-storage-trigger'));
    fireEvent.click(await screen.findByTestId('worktree-storage-tab-inuse'));
    expect(screen.getByText('≥ 3.4 GB')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '归档并清理 worktree' }));
    if (stage === 'confirmation') {
      expect((await screen.findByRole('alertdialog')).textContent).toContain('释放 ≥ 3.4 GB');
    } else {
      expect((await screen.findByTestId('worktree-storage-done-banner')).textContent).toContain('已归档并安排释放 ≥ 3.4 GB');
    }
  });

  it('switches to in-use tab to archive an idle task and toggles auto-cleanup policy', async () => {
    const archiveMock = vi.fn().mockResolvedValue(true);

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={false}
        onArchiveSession={archiveMock}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    vi.useRealTimers();

    fireEvent.click(await screen.findByTestId('worktree-storage-trigger'));
    await screen.findByTestId('worktree-storage-popover');

    fireEvent.click(screen.getByTestId('worktree-storage-tab-inuse'));
    expect(screen.getByText('修复受击顿帧同步')).toBeTruthy();
    expect(screen.getByText('当前')).toBeTruthy();
    expect(screen.getByText('优化匹配断线重连提示')).toBeTruthy();
    expect(
      screen.getAllByRole('button', { name: '归档当前任务并清理 worktree' }).length,
    ).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: '归档并清理 worktree' }));
    await waitFor(() => {
      expect(archiveMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-old' }));
    });
    expect((await screen.findByTestId('worktree-storage-done-banner')).textContent).toContain('已归档');

    fireEvent.click(screen.getByTestId('worktree-storage-auto-clean-switch'));
    await waitFor(() => {
      expect(setPolicyMock).toHaveBeenCalledWith({ enabled: true });
    });
  });

  it('shows footer archive button for idle current worktree session and hides it without blank spacer while running', async () => {
    const archiveMock = vi.fn().mockResolvedValue(true);

    const { rerender } = await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={false}
        onArchiveSession={archiveMock}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    const footerArchiveBtn = await screen.findByTestId('worktree-storage-footer-archive-btn');
    fireEvent.click(footerArchiveBtn);
    await waitFor(() => {
      expect(archiveMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-cur' }));
    });

    rerender(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={true}
        onArchiveSession={archiveMock}
      />,
    );

    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('worktree-storage-trigger'));
    await screen.findByTestId('worktree-storage-popover');
    fireEvent.click(screen.getByTestId('worktree-storage-tab-inuse'));
    const currentBadge = screen.getByTestId('worktree-storage-current-badge');
    const currentRow = currentBadge.closest('.group');
    expect(currentRow?.querySelector('[data-testid="worktree-storage-archive-btn"]')).toBeNull();
    expect(currentRow?.querySelector('span.size-6')).toBeNull();
  });

  it('prompts with ConfirmDialog before jumping to a linked non-current session row', async () => {
    const navigateMock = vi.fn();

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
        onNavigateSession={navigateMock}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    fireEvent.click(await screen.findByTestId('worktree-storage-trigger'));
    await screen.findByTestId('worktree-storage-popover');
    fireEvent.click(screen.getByTestId('worktree-storage-tab-inuse'));

    const jumpButtons = screen.getAllByTestId('worktree-storage-jump-btn');
    expect(jumpButtons).toHaveLength(1);
    expect(jumpButtons[0].textContent).toContain('优化匹配断线重连提示');

    fireEvent.click(jumpButtons[0]);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('跳转任务 · 优化匹配断线重连提示');

    fireEvent.click(screen.getByRole('button', { name: '跳转过去' }));
    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-old' }));
    });
  });

  it('syncs cleaning spinner to outside trigger, persists lock across popover close/reopen, and ignores stale pre-cleanup scans', async () => {
    let resolveStaleScan!: (val: WorktreeCleanupCandidatesResponse) => void;
    let resolveClean!: (val: { removedCount: number; reclaimedBytes: number; results: never[] }) => void;
    const worktreeChangeListeners = new Set<() => void>();

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.onWorktreeChanged =
      vi.fn((listener: () => void) => {
        worktreeChangeListeners.add(listener);
        return () => worktreeChangeListeners.delete(listener);
      });

    const base = makeCandidatesResponse();
    const initial = { ...base, items: base.items.map((item, index) => index === 0 ? { ...item, sizeBytes: undefined } : item) };
    const measurement = Promise.withResolvers<null>();
    const read = vi.fn(() => measurement.promise);
    Object.assign(window.electronAPI, { worktreeCurrentSize: read });
    const afterClean = makeCandidatesResponse({
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      items: initial.items.filter((item) => item.category !== 'safe'),
    });

    candidatesMock
      .mockImplementationOnce(
        () =>
          new Promise<WorktreeCleanupCandidatesResponse>((resolve) => {
            resolveStaleScan = resolve;
          }),
      )
      .mockResolvedValue(afterClean);

    cleanIdleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClean = resolve;
        }),
    );

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
      initial,
    );

    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    vi.useRealTimers();

    const trigger = await screen.findByTestId('worktree-storage-trigger');
    expect(screen.getByTestId('worktree-storage-seg-reclaimable').textContent).toBe('可清理 14.2 GB');

    fireEvent.click(screen.getByTestId('worktree-storage-seg-reclaimable'));
    await screen.findByTestId('worktree-storage-popover');
    expect(candidatesMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('worktree-storage-clean-all'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: '确认清理' }));

    expect(await screen.findByTestId('worktree-storage-trigger-cleaning')).toBeTruthy();
    expect(read).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('worktree-storage-seg-measuring')).toBeNull();
    expect(trigger.textContent).toBe('正在清理…');
    expect(screen.queryByTestId('worktree-storage-seg-reclaimable')).toBeNull();
    expect(screen.getByTestId('worktree-storage-cleaning-overlay')).toBeTruthy();

    act(() => {
      for (const listener of worktreeChangeListeners) listener();
    });
    expect(candidatesMock).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.queryByTestId('worktree-storage-popover')).toBeNull();
    });
    expect(screen.getByTestId('worktree-storage-trigger-cleaning')).toBeTruthy();

    fireEvent.click(trigger);
    expect(await screen.findByTestId('worktree-storage-cleaning-overlay')).toBeTruthy();
    expect(candidatesMock).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.queryByTestId('worktree-storage-popover')).toBeNull();
    });

    await act(async () => {
      resolveClean({
        removedCount: 2,
        reclaimedBytes: Math.round(14.2 * GB),
        results: [],
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('worktree-storage-trigger-cleaning')).toBeNull();
      expect(screen.queryByTestId('worktree-storage-seg-reclaimable')).toBeNull();
    });
    expect(candidatesMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStaleScan(initial);
    });

    expect(screen.queryByTestId('worktree-storage-seg-reclaimable')).toBeNull();
  });

  it('opens the Multibox window when clicking the multibox tag', async () => {
    const openMultiboxUiMock = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.worktreeOpenMultiboxUi =
      openMultiboxUiMock;

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={true}
        currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
        currentSessionId="sess-cur"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    fireEvent.click(await screen.findByTestId('worktree-storage-trigger'));
    await screen.findByTestId('worktree-storage-popover');

    const badge = screen.getByTestId('worktree-storage-multibox-badge');
    expect(badge.tagName).toBe('BUTTON');
    expect(badge.textContent).toBe('multibox');

    fireEvent.click(badge);
    await waitFor(() => {
      expect(openMultiboxUiMock).toHaveBeenCalledWith({
        baseRepo: 'D:\\repos\\flash-party-retro',
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('worktree-storage-popover')).toBeNull();
    });
  });

  it('keeps uncovered failed-recycle dirty worktrees out of reclaimable tab, avoids duplicate footer size, and surfaces failed cleanup toast without showing success', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const toastInfoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '');
    const residual = makeCandidatesResponse({
      baseRepo: 'V:\\RainbowCastleRemake',
      mainBranch: 'feat/85-ui-refined-typography-scale',
      defaultBranch: 'main',
      totalIdleBytes: Math.round(0.95 * GB),
      safeReclaimableBytes: 0,
      items: [
        {
          path: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\dazzling-tesla',
          name: 'dazzling-tesla',
          managed: true,
          category: 'caution',
          sizeBytes: Math.round(0.95 * GB),
          dirtyFiles: 13,
          unpushedCommits: 0,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: true,
          idleDays: 0,
        },
      ],
    });
    const afterClean = makeCandidatesResponse({
      baseRepo: 'V:\\RainbowCastleRemake',
      mainBranch: 'feat/85-ui-refined-typography-scale',
      defaultBranch: 'main',
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      items: [],
    });
    candidatesMock
      .mockResolvedValueOnce(residual)
      .mockResolvedValueOnce(residual)
      .mockResolvedValueOnce(residual)
      .mockResolvedValueOnce(residual)
      .mockResolvedValueOnce(residual)
      .mockResolvedValue(afterClean);
    cleanIdleMock
      .mockResolvedValueOnce({
        removedCount: 0,
        reclaimedBytes: 0,
        results: [
          {
            path: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\dazzling-tesla',
            name: 'dazzling-tesla',
            ok: false,
            reclaimedBytes: 0,
            skippedReason: 'failed',
          },
        ],
      })
      .mockResolvedValueOnce({
        removedCount: 0,
        reclaimedBytes: 0,
        results: [
          {
            path: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\dazzling-tesla',
            name: 'dazzling-tesla',
            ok: false,
            reclaimedBytes: 0,
            skippedReason: 'file-locked',
          },
        ],
      })
      .mockResolvedValueOnce({
        removedCount: 0,
        reclaimedBytes: 0,
        results: [
          {
            path: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\dazzling-tesla',
            name: 'dazzling-tesla',
            ok: false,
            reclaimedBytes: 0,
            skippedReason: 'busy',
          },
        ],
      })
      .mockResolvedValueOnce({
        removedCount: 1,
        reclaimedBytes: Math.round(0.95 * GB),
        results: [
          {
            path: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\dazzling-tesla',
            name: 'dazzling-tesla',
            ok: true,
            reclaimedBytes: Math.round(0.95 * GB),
          },
        ],
      });

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
      residual,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    const trigger = await screen.findByTestId('worktree-storage-trigger');
    expect(screen.getByTestId('worktree-storage-seg-current').textContent).toBe('972.8 MB');
    expect(screen.queryByTestId('worktree-storage-seg-reclaimable')).toBeNull();

    fireEvent.click(trigger);
    const popover = await screen.findByTestId('worktree-storage-popover');
    expect(popover.textContent).toContain('主目录在 feat/85-ui-refined-typography-scale');
    expect(popover.textContent).not.toContain('共 1 个 worktree');
    expect(screen.getByTestId('worktree-storage-tab-reclaimable').textContent).toContain('可清理 (0)');
    expect(screen.getByTestId('worktree-storage-tab-inuse').textContent).toContain('使用中 (1)');
    expect(screen.getByText('回收残留 · 有 13 处未提交改动')).toBeTruthy();

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('强制删除 · dazzling-tesla');
    expect(dialog.textContent).not.toContain('已有恢复备份');
    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('清理 worktree 失败');
    });
    expect(screen.queryByTestId('worktree-storage-done-banner')).toBeNull();
    expect(toastInfoSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('清理失败，目录中的文件正被其他程序占用，关闭后再试');
    });

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('该副本正在后台清理中，稍后再试');
    });

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));
    await waitFor(() => {
      expect(cleanIdleMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          baseRepo: 'V:\\RainbowCastleRemake',
          paths: ['V:\\RainbowCastleRemake\\.cindy-worktrees\\dazzling-tesla'],
          allowUnpushed: true,
          force: true,
          deleteMergedBranches: false,
        }),
      );
    });
    toastErrorSpy.mockRestore();
    toastInfoSpy.mockRestore();
  });

  it('archives main-repo feature branch session and switches back to default branch when clean or opted in', async () => {
    const archiveMock = vi.fn().mockResolvedValue(true);
    const checkoutMock = vi.fn();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.worktreeCheckout =
      checkoutMock;

    mockSessions.current = [
      makeSession({
        id: 'sess-main',
        title: '排版字号优化',
        workingDir: 'V:\\RainbowCastleRemake',
        worktreePath: undefined,
      }),
    ];

    candidatesMock.mockResolvedValue(
      makeCandidatesResponse({
        baseRepo: 'V:\\RainbowCastleRemake',
        totalIdleBytes: 0,
        safeReclaimableBytes: 0,
        mainBranch: 'feat/85-ui',
        defaultBranch: 'main',
        items: [],
      }),
    );

    checkoutMock
      .mockResolvedValueOnce({
        status: {
          current: 'feat/85-ui',
          head: 'abc123',
          files: [],
          fingerprint: 'fp-clean',
          sessions: [{ id: 'sess-main', name: '排版字号优化', running: false }],
          occupied: [],
          carryAllowed: true,
          stashes: [],
        },
      })
      .mockResolvedValueOnce({
        status: {
          current: 'main',
          head: 'def456',
          files: [],
          fingerprint: 'fp-main',
          sessions: [],
          occupied: [],
          carryAllowed: true,
          stashes: [],
        },
      });

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={archiveMock}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    expect(screen.queryByTestId('worktree-storage-trigger')).toBeNull();
    const archiveBtn = await screen.findByTestId('worktree-storage-footer-archive-btn');
    fireEvent.click(archiveBtn);

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('自动把主目录从 feat/85-ui 切回 main 分支');

    fireEvent.click(screen.getByRole('button', { name: '归档并切回 main' }));
    await waitFor(() => {
      expect(checkoutMock).toHaveBeenCalledWith(
        expect.objectContaining({
          baseRepo: 'V:\\RainbowCastleRemake',
          action: 'switch',
          branch: 'main',
          expected: 'feat/85-ui',
          fingerprint: 'fp-clean',
          strategy: 'carry',
        }),
      );
      expect(archiveMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-main' }));
    });

    checkoutMock.mockReset();
    archiveMock.mockClear();
    checkoutMock
      .mockResolvedValueOnce({
        status: {
          current: 'feat/85-ui',
          head: 'abc123',
          files: ['a.cs', 'b.cs'],
          fingerprint: 'fp-dirty',
          sessions: [{ id: 'sess-main', name: '排版字号优化', running: false }],
          occupied: [],
          carryAllowed: true,
          stashes: [],
        },
      });

    await act(async () => {
      seedWorktreeStorageSnapshotForTests(await candidatesMock.getMockImplementation()?.());
    });
    fireEvent.click(screen.getByTestId('worktree-storage-footer-archive-btn'));
    const dirtyDialog = await screen.findByRole('alertdialog');
    expect(dirtyDialog.textContent).toContain('主目录当前有 2 处未提交改动');

    fireEvent.click(screen.getByRole('button', { name: '仅归档任务' }));
    await waitFor(() => {
      expect(archiveMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-main' }));
    });
    expect(checkoutMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'switch' }));
  });

  it('keeps footer archive button hidden while status is pending, starting, worktree-hydrating, or stale-refreshing', async () => {
    const archiveMock = vi.fn().mockResolvedValue(true);
    mockSessions.current = [
      makeSession({
        id: 'sess-main',
        title: '排版字号优化',
        workingDir: 'V:\\RainbowCastleRemake',
        worktreePath: undefined,
      }),
      makeSession({
        id: 'sess-wt',
        title: '独立工作区任务',
        workingDir: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\bold-edison',
        worktreePath: 'V:\\RainbowCastleRemake\\.cindy-worktrees\\bold-edison',
      }),
    ];

    candidatesMock.mockResolvedValue({
      baseRepo: 'V:\\RainbowCastleRemake',
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      isMacOs: false,
      mainBranch: 'feat/85-ui',
      defaultBranch: 'main',
      items: [],
    });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.worktreeCheckout = vi.fn();

    const { rerender, unmount } = await renderCached(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        archiveStatusPending={true}
        onArchiveSession={archiveMock}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();

    act(() => {
      markSessionStarting('sess-main');
    });
    rerender(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        archiveStatusPending={false}
        onArchiveSession={archiveMock}
      />,
    );
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();

    act(() => {
      clearSessionStarting('sess-main');
    });
    expect(screen.getByTestId('worktree-storage-footer-archive-btn')).toBeTruthy();

    rerender(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-wt"
        isRunning={false}
        archiveStatusPending={false}
        onArchiveSession={archiveMock}
      />,
    );
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();

    unmount();

    vi.advanceTimersByTime(50_000);
    let resolveFresh: ((value: WorktreeCleanupCandidatesResponse) => void) | null = null;
    candidatesMock.mockImplementationOnce(
      () =>
        new Promise<WorktreeCleanupCandidatesResponse>((resolve) => {
          resolveFresh = resolve;
        }),
    );

    render(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        archiveStatusPending={false}
        onArchiveSession={archiveMock}
      />,
    );

    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();

    await act(async () => {
      resolveFresh?.({
        baseRepo: 'V:\\RainbowCastleRemake',
        totalIdleBytes: 0,
        safeReclaimableBytes: 0,
        isMacOs: false,
        mainBranch: 'main',
        defaultBranch: 'main',
        items: [],
      });
    });
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();
  });

  it('marks the branch snapshot stale without scanning on a Git event', async () => {
    mockSessions.current = [
      makeSession({
        id: 'sess-main',
        title: '排版字号优化',
        workingDir: 'V:\\RainbowCastleRemake',
        worktreePath: undefined,
      }),
    ];

    let gitChangedCb: ((snapshot: { workdir: string; head: { kind: 'branch'; branch: string; shortSha: string } | null }) => void) | null = null;
    candidatesMock
      .mockResolvedValueOnce({
        baseRepo: 'V:\\RainbowCastleRemake',
        totalIdleBytes: 0,
        safeReclaimableBytes: 0,
        isMacOs: false,
        mainBranch: 'feat/85-ui',
        defaultBranch: 'main',
        items: [],
      })
      .mockResolvedValueOnce({
        baseRepo: 'V:\\RainbowCastleRemake',
        totalIdleBytes: 0,
        safeReclaimableBytes: 0,
        isMacOs: false,
        mainBranch: 'main',
        defaultBranch: 'main',
        items: [],
      });

    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.worktreeCheckout = vi.fn();
    api.gitContext = {
      onChanged: vi.fn((cb: typeof gitChangedCb) => {
        gitChangedCb = cb;
        return () => {
          gitChangedCb = null;
        };
      }),
    };

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'V:\\RainbowCastleRemake'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    expect(await screen.findByTestId('worktree-storage-footer-archive-btn')).toBeTruthy();

    act(() => {
      gitChangedCb?.({
        workdir: 'V:\\RainbowCastleRemake',
        head: { kind: 'branch', branch: 'main', shortSha: 'abc1234' },
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();
    });
    expect(candidatesMock).not.toHaveBeenCalled();
  });

  it('shares the event listener across split panes without scanning after worktree events', async () => {
    const worktreeListeners: Array<(payload?: { sessionId?: string }) => void> = [];
    const onWorktreeChangedMock = vi.fn((cb: (payload?: { sessionId?: string }) => void) => {
      worktreeListeners.push(cb);
      return () => {
        const idx = worktreeListeners.indexOf(cb);
        if (idx >= 0) worktreeListeners.splice(idx, 1);
      };
    });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.onWorktreeChanged =
      onWorktreeChangedMock;

    candidatesMock.mockImplementation(async ({ baseRepo }: { baseRepo: string }) =>
      makeCandidatesResponse({ baseRepo }),
    );

    const view = render(
      <>
        <WorktreeStorageChip
          baseRepo={'D:\\repos\\flash-party-retro'}
          isWorktreeSession={true}
          currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
          currentSessionId="sess-pane-1"
          isRunning={false}
          onArchiveSession={vi.fn().mockResolvedValue(true)}
        />
        <WorktreeStorageChip
          baseRepo={'D:\\repos\\flash-party-retro'}
          isWorktreeSession={true}
          currentWorktreePath={'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison'}
          currentSessionId="sess-pane-2"
          isRunning={false}
          onArchiveSession={vi.fn().mockResolvedValue(true)}
        />
        <WorktreeStorageChip
          baseRepo={'D:\\repos\\other-project'}
          isWorktreeSession={true}
          currentWorktreePath={'D:\\repos\\other-project\\.cindy-worktrees\\other-wt'}
          currentSessionId="sess-other"
          isRunning={false}
          onArchiveSession={vi.fn().mockResolvedValue(true)}
        />
      </>,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(onWorktreeChangedMock).toHaveBeenCalledTimes(1);
    expect(candidatesMock).not.toHaveBeenCalled();

    candidatesMock.mockClear();
    await act(async () => { vi.advanceTimersByTime(50_000); });

    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        worktreeListeners[0]?.({ sessionId: 'sess-pane-1' });
      }
      vi.advanceTimersByTime(200);
    });
    expect(candidatesMock).not.toHaveBeenCalled();

    view.unmount();
    expect(worktreeListeners).toHaveLength(0);
    expect(getWorktreeStorageCacheStatsForTests().subscriberCount).toBe(0);
  });

  it.each([
    { measuredAt: 100, approximate: false, expectedBytes: 3000, expectedApproximate: true },
    { measuredAt: 300, approximate: false, expectedBytes: 3000, expectedApproximate: true },
    { measuredAt: 400, approximate: false, expectedBytes: 0, expectedApproximate: false },
    { measuredAt: 400, approximate: true, expectedBytes: 0, expectedApproximate: true },
  ])('keeps accuracy and bytes from the same measurement at $measuredAt (partial=$approximate)', ({
    measuredAt, approximate, expectedBytes, expectedApproximate,
  }) => {
    const response = makeCandidatesResponse();
    const current = response.items[0];
    const model = computeWorktreeStorageViewModel({
      response: { ...response, items: [{ ...current, sizeBytes: 3000, sizeMeasuredAt: 300, sizeApproximate: true }] },
      isWorktreeSession: true, currentWorktreePath: current.path, currentSessionId: 'current',
      activeSessions: [], runningSessionIds: new Set(),
      currentSize: { bytes: 0, measuredAt, approximate },
    });
    expect(model.currentBytes).toBe(expectedBytes);
    expect(model.currentApproximate).toBe(expectedApproximate);
    expect(model.hasApproximateSize).toBe(expectedApproximate);
  });

  it('uses the newer measurement of the current checkout instead of overriding it with an older one', () => {
    const response = makeCandidatesResponse();
    const current = response.items[0];
    const model = computeWorktreeStorageViewModel({
      response: { ...response, items: [{ ...current, sizeBytes: 3000, sizeMeasuredAt: 300 }] },
      isWorktreeSession: true, currentWorktreePath: current.path, currentSessionId: 'current',
      activeSessions: [], runningSessionIds: new Set(),
      currentSize: { bytes: 1000, measuredAt: 100, approximate: true },
    });
    expect(model.currentBytes).toBe(3000);
    expect(model.currentApproximate).toBe(false);
    expect(model.hasApproximateSize).toBe(false);
  });

  it('does not archive another session in the current checkout when the current session row is missing', async () => {
    const archive = vi.fn().mockResolvedValue(true);
    const other = mockSessions.current[0];
    const baseRepo = makeCandidatesResponse().baseRepo;
    const props = { baseRepo, isWorktreeSession: true, currentWorktreePath: other.worktreePath ?? null,
      currentSessionId: 'current-session-missing', isRunning: false, onArchiveSession: archive };
    const view = render(<WorktreeStorageChip {...props} />);
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();
    const current = { ...other, id: props.currentSessionId };
    mockSessions.current = [other, current];
    view.rerender(<WorktreeStorageChip {...props} />);
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-footer-archive-btn')); });
    expect(archive).toHaveBeenCalledExactlyOnceWith(current);
  });

  it('shows a label when another item has a size but the current checkout does not', async () => {
    const base = makeCandidatesResponse();
    const currentPath = base.items[0].path;
    const snapshot = makeCandidatesResponse({ items: [
      { ...base.items[0], sizeBytes: undefined },
      { ...base.items[1], category: 'caution', dirtyFiles: 1, sizeBytes: 2048 },
    ], totalIdleBytes: 2048, safeReclaimableBytes: 0, sizeMeasuredAt: 100 });
    candidatesMock.mockResolvedValue(snapshot);
    await renderCached(<WorktreeStorageChip baseRepo={base.baseRepo} isWorktreeSession currentWorktreePath={currentPath}
      currentSessionId={mockSessions.current[0].id} isRunning={false} onArchiveSession={vi.fn()} />);
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('未统计');
  });

  it('keeps cold and protected current tasks archivable without scanning or showing a zero size', async () => {
    const archive = vi.fn().mockResolvedValue(true);
    const current = mockSessions.current[0];
    const baseRepo = makeCandidatesResponse().baseRepo;
    render(<WorktreeStorageChip baseRepo={baseRepo} isWorktreeSession={true}
      currentWorktreePath={current.worktreePath ?? null} currentSessionId={current.id} isRunning={false}
      onArchiveSession={archive} />);
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('未统计');
    expect(candidatesMock).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-footer-archive-btn')); });
    expect(archive).toHaveBeenCalledWith(current);
    expect(candidatesMock).not.toHaveBeenCalled();
  });

  it('keeps the main checkout archive action available from a cold local branch read', async () => {
    const baseRepo = makeCandidatesResponse().baseRepo;
    const session = { ...mockSessions.current[0], worktreePath: null, workingDir: baseRepo };
    mockSessions.current = [session];
    const volume = { baseRepo, items: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false,
      mainBranch: 'feature', defaultBranch: 'main' };
    const read = vi.fn().mockResolvedValue(volume);
    Object.assign(window.electronAPI, { worktreeCleanupCandidatesV3: read, worktreeCheckout: vi.fn() });
    render(<WorktreeStorageChip baseRepo={baseRepo} isWorktreeSession={false} currentWorktreePath={null}
      currentSessionId={session.id} isRunning={false} onArchiveSession={vi.fn()} />);
    await act(async () => {});
    expect(screen.getByTestId('worktree-storage-footer-archive-btn')).toBeTruthy();
    expect(read).toHaveBeenCalledExactlyOnceWith({ baseRepo, cacheOnly: true });
    expect(candidatesMock).not.toHaveBeenCalled();
    read.mockResolvedValue(null);
    await act(async () => setDataOwnerGeneration('other-owner-same-repo'));
    expect(screen.queryByTestId('worktree-storage-footer-archive-btn')).toBeNull();
  });

  it('asks for a manual retry when the queue did not advance the page', async () => {
    const baseRepo = makeCandidatesResponse().baseRepo;
    const snapshot = makeCandidatesResponse({ baseRepo, items: [], candidateCount: 24, measuredCount: 0,
      nextCursor: 'same-page', retryLater: true, totalIdleBytes: 0, safeReclaimableBytes: 0 });
    const read = vi.fn(async ({ cacheOnly }: { cacheOnly?: boolean }) => cacheOnly ? null : snapshot);
    Object.assign(window.electronAPI, { worktreeCleanupCandidatesV3: read });
    render(<WorktreeStorageChip baseRepo={baseRepo} isWorktreeSession currentWorktreePath={null}
      currentSessionId="session" isRunning={false} onArchiveSession={vi.fn()} />);
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(screen.getByText('本批检查暂未推进，稍后重试。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '下一批' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(read.mock.calls.filter(([request]) => !request.cacheOnly)).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新扫描' })); });
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ forceRefresh: true }));
  });

  it('marks only unfinished subtotals and clears the lower bound after the last measurement', async () => {
    const snapshot = makeCandidatesResponse({ candidateCount: 5, measuredCount: 4 });
    snapshot.items[4].sizeBytes = undefined;
    const pending = Promise.withResolvers<{ bytes: number; approximate: boolean; measuredAt: number }>();
    Object.assign(window.electronAPI, {
      worktreeCleanupCandidatesV3: vi.fn(async () => snapshot),
      worktreeCandidateSize: vi.fn(() => pending.promise),
    });
    await act(async () => {
      await renderCached(<WorktreeStorageChip baseRepo={snapshot.baseRepo} isWorktreeSession={false}
        currentWorktreePath={null} currentSessionId="session" isRunning={false} onArchiveSession={vi.fn()} />, snapshot);
    });
    const trigger = screen.getByTestId('worktree-storage-trigger');
    await act(async () => { fireEvent.click(trigger); });
    const total = screen.getByTestId('worktree-storage-total');
    const inUse = screen.getByTestId('worktree-storage-tab-inuse');
    const reclaimable = screen.getByTestId('worktree-storage-tab-reclaimable');
    expect.soft(total.textContent).toBe('≥ 18.0 GB');
    expect.soft(inUse.textContent).toContain('9.4 GB');
    expect.soft(inUse.textContent).not.toContain('≥');
    expect.soft(reclaimable.textContent).toContain('≥ 8.6 GB');
    expect.soft(trigger.textContent).toContain('≥ 8.6 GB');
    await act(async () => { pending.resolve({ bytes: 0, approximate: false, measuredAt: Date.now() }); });
    expect(total.textContent).toBe('18.0 GB');
    expect(reclaimable.textContent).not.toContain('≥');
    expect(trigger.textContent).not.toContain('≥');
  });

  it('fills in missing sizes one at a time while the panel is open and stops when it closes', async () => {
    const base = makeCandidatesResponse();
    const paths = ['/projects/ext-a', '/projects/ext-b', '/projects/ext-c'];
    const snapshot = makeCandidatesResponse({ baseRepo: base.baseRepo, candidateCount: 3, measuredCount: 0,
      totalIdleBytes: 0, safeReclaimableBytes: 0, items: paths.map(path => ({
        ...base.items[1], path, name: path.split('/').pop()!, branch: undefined, managed: false, category: 'caution' as const,
        dirtyFiles: 0, unpushedCommits: 0, sizeBytes: undefined, sizeMeasuredAt: undefined, sizeApproximate: undefined,
      })) });
    const listing = vi.fn(async ({ cacheOnly }: { cacheOnly?: boolean }) => cacheOnly ? null : snapshot);
    type Measurement = { bytes: number; approximate: boolean; measuredAt: number } | null;
    const replies: Array<(size: Measurement) => void> = [];
    const measure = vi.fn<(request: { viewId: string; path: string }) => Promise<Measurement>>(() =>
      new Promise<Measurement>(resolve => { replies.push(resolve); }));
    Object.assign(window.electronAPI, { worktreeCleanupCandidatesV3: listing, worktreeCandidateSize: measure });
    render(<WorktreeStorageChip baseRepo={base.baseRepo} isWorktreeSession={false} currentWorktreePath={null}
      currentSessionId="session" isRunning={false} onArchiveSession={vi.fn()} />);
    expect(measure).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(measure).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('统计中').length).toBeGreaterThan(0);
    expect(screen.getByText('本批已统计 0/3')).toBeTruthy();

    await act(async () => { replies[0]({ bytes: 2 * 1024 ** 3, approximate: false, measuredAt: Date.now() }); });
    expect(screen.getByText('本批已统计 1/3')).toBeTruthy();
    expect(screen.getByTestId('worktree-storage-total').textContent).toBe('≥ 2.0 GB');
    expect(screen.getByTestId('worktree-storage-tab-inuse').textContent).toContain('≥ 2.0 GB');
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toContain('≥ 2.0 GB');
    expect(measure.mock.calls.map(([request]) => request.path)).toEqual(paths.slice(0, 2));

    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    await act(async () => { replies[1]({ bytes: 1024 ** 3, approximate: false, measuredAt: Date.now() }); });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(listing.mock.calls.filter(([request]) => !request.cacheOnly)).toHaveLength(1);
  });

  it('retries an unavailable size once and then reports it as not measured', async () => {
    const base = makeCandidatesResponse();
    const snapshot = makeCandidatesResponse({ baseRepo: base.baseRepo, candidateCount: 1, measuredCount: 0, totalIdleBytes: 0,
      safeReclaimableBytes: 0, items: [{ ...base.items[1], path: '/projects/ext', name: 'ext', managed: false, category: 'caution' as const,
        unchecked: true, sizeBytes: undefined, sizeMeasuredAt: undefined }] });
    const measure = vi.fn(async () => null);
    Object.assign(window.electronAPI, {
      worktreeCleanupCandidatesV3: vi.fn(async ({ cacheOnly }: { cacheOnly?: boolean }) => cacheOnly ? null : snapshot),
      worktreeCandidateSize: measure,
    });
    render(<WorktreeStorageChip baseRepo={base.baseRepo} isWorktreeSession={false} currentWorktreePath={null}
      currentSessionId="session" isRunning={false} onArchiveSession={vi.fn()} />);
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('统计中')).toBeNull();
    expect(screen.getByText('未检查')).toBeTruthy();
    expect(screen.queryByText('今天')).toBeNull();
  });

  it('ignores a closed panel reply after reopening and switching repositories', async () => {
    const firstRepo = makeCandidatesResponse().baseRepo;
    const secondRepo = '/projects/second';
    const pending: Array<{ repo: string; view: string; resolve: (value: WorktreeCleanupCandidatesResponse) => void }> = [];
    const read = vi.fn(({ baseRepo, viewId, cacheOnly }: { baseRepo: string; viewId?: string; cacheOnly?: boolean }) =>
      cacheOnly ? Promise.resolve(null) : new Promise<WorktreeCleanupCandidatesResponse>(resolve => {
        pending.push({ repo: baseRepo, view: viewId!, resolve });
      }));
    Object.assign(window.electronAPI, { worktreeCleanupCandidatesV3: read });
    const props = { isWorktreeSession: true, currentWorktreePath: null, currentSessionId: 'session', isRunning: false, onArchiveSession: vi.fn() };
    const view = render(<WorktreeStorageChip {...props} baseRepo={firstRepo} />);
    const toggle = () => fireEvent.click(screen.getByTestId('worktree-storage-trigger'));

    await act(async () => { toggle(); });
    await act(async () => { toggle(); });
    await act(async () => { toggle(); });
    expect(pending).toHaveLength(2);
    expect(pending[0].view).not.toBe(pending[1].view);
    expect(read).toHaveBeenCalledWith({ baseRepo: firstRepo, cacheOnly: true, viewId: pending[0].view });
    view.rerender(<WorktreeStorageChip {...props} baseRepo={secondRepo} />);
    await act(async () => { toggle(); });
    expect(pending.map(entry => entry.repo)).toEqual([firstRepo, firstRepo, secondRepo]);

    await act(async () => { pending[2].resolve(makeCandidatesResponse({ baseRepo: secondRepo, measuredCount: 1, candidateCount: 2 })); });
    expect(screen.getByText('本批已统计 1/2')).toBeTruthy();
    await act(async () => {
      for (const entry of pending.slice(0, 2)) entry.resolve(makeCandidatesResponse({ measuredCount: 8, candidateCount: 9 }));
    });
    expect(screen.queryByText('本批已统计 8/9')).toBeNull();
    expect(screen.getByText('本批已统计 1/2')).toBeTruthy();
  });

  it('keeps a closed footer quiet for ten minutes and scans only the opened repository', async () => {
    const baseRepo = 'D:\\repos\\flash-party-retro';
    const measured = makeCandidatesResponse({ sizeMeasuredAt: Date.now(), measuredCount: 6, candidateCount: 1300 });
    const readV2 = vi.fn(async ({ cacheOnly }: { cacheOnly?: boolean }) => cacheOnly
      ? { ...measured, items: [], totalIdleBytes: 0, safeReclaimableBytes: 0 }
      : measured);
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.worktreeCleanupCandidatesV3 = readV2;
    const props = { baseRepo, isWorktreeSession: true, currentWorktreePath: measured.items[0].path,
      currentSessionId: 'sess-cur', onArchiveSession: vi.fn().mockResolvedValue(true) };
    const view = render(<WorktreeStorageChip {...props} isRunning={true} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    view.rerender(<WorktreeStorageChip {...props} isRunning={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(readV2.mock.calls).toEqual([[{ baseRepo, cacheOnly: true }]]);
    const trigger = screen.getByTestId('worktree-storage-trigger');
    expect(trigger.textContent).toBe('未统计');
    await act(async () => { fireEvent.click(trigger); });
    expect(readV2).toHaveBeenLastCalledWith(expect.objectContaining({ baseRepo, viewId: expect.any(String) }));
    expect(screen.getByText('本批已统计 6/1300')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(readV2).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(readV2).toHaveBeenLastCalledWith({ baseRepo, cacheOnly: true, viewId: expect.any(String) });
  });

  it('keeps the mounted trigger after five minutes and retains the last snapshot when refreshing fails', async () => {
    const props = {
      baseRepo: 'D:\\repos\\flash-party-retro',
      isWorktreeSession: true,
      currentWorktreePath: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison',
      currentSessionId: 'sess-cur',
      isRunning: false,
      onArchiveSession: vi.fn().mockResolvedValue(true),
    };
    const view = await renderCached(<WorktreeStorageChip {...props} />);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('可清理 14.2 GB');

    let rejectRefresh!: (reason: Error) => void;
    candidatesMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        }),
    );
    act(() => {
      vi.advanceTimersByTime(300_001);
    });
    view.rerender(<WorktreeStorageChip {...props} />);
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('可清理 14.2 GB');
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(candidatesMock).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(candidatesMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('worktree-storage-loading')).toBeNull();
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('可清理 14.2 GB');

    await act(async () => {
      rejectRefresh(new Error('scan unavailable'));
    });
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('可清理 14.2 GB');
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(screen.queryByTestId('worktree-storage-popover')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('worktree-storage-popover')).toBeTruthy();
    view.unmount();
    await act(async () => {
      vi.advanceTimersByTime(300_001);
    });
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(getWorktreeStorageCacheStatsForTests().subscriberCount).toBe(0);
  });

  it('does not retain another account snapshot or its late refresh for the same mounted repo', async () => {
    const props = {
      baseRepo: 'D:\\repos\\flash-party-retro',
      isWorktreeSession: true,
      currentWorktreePath: 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\bold-edison',
      currentSessionId: 'sess-cur',
      isRunning: false,
      onArchiveSession: vi.fn().mockResolvedValue(true),
    };
    const view = await renderCached(<WorktreeStorageChip {...props} />);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    let resolveOldRefresh!: (response: WorktreeCleanupCandidatesResponse) => void;
    candidatesMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldRefresh = resolve;
        }),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('worktree-storage-trigger'));
    });
    expect(candidatesMock).toHaveBeenCalledTimes(1);

    setDataOwnerGeneration('snapshot-other-account');
    view.rerender(<WorktreeStorageChip {...props} />);
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('未统计');
    candidatesMock.mockResolvedValue(
      makeCandidatesResponse({
        totalIdleBytes: 2 * GB,
        safeReclaimableBytes: 2 * GB,
        items: makeCandidatesResponse().items.map((item) => ({ ...item, sizeBytes: GB })),
      }),
    );
    await act(async () => { fireEvent.click(screen.getByTestId('worktree-storage-trigger')); });
    expect(candidatesMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('可清理 2.0 GB');
    await act(async () => {
      resolveOldRefresh(makeCandidatesResponse());
    });
    expect(screen.getByTestId('worktree-storage-trigger').textContent).toBe('可清理 2.0 GB');
    expect(getWorktreeStorageCacheStatsForTests().snapshotCount).toBe(1);
    view.unmount();
    setDataOwnerGeneration(null, 0);
  });

  it('bounds snapshotCache and requestEpochs and evicts expired and stale-owner entries', async () => {
    candidatesMock.mockImplementation(async ({ baseRepo }: { baseRepo: string }) =>
      makeCandidatesResponse({ baseRepo }),
    );

    const totalRepos = MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES + 6;
    const { rerender, unmount } = render(
      <WorktreeStorageChip
        baseRepo="D:\\repos\\repo-0"
        isWorktreeSession={true}
        currentWorktreePath="D:\\repos\\repo-0\\.cindy-worktrees\\wt"
        currentSessionId="sess-0"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    for (let i = 0; i < totalRepos; i += 1) {
      rerender(
        <WorktreeStorageChip
          baseRepo={`D:\\repos\\repo-${i}`}
          isWorktreeSession={true}
          currentWorktreePath={`D:\\repos\\repo-${i}\\.cindy-worktrees\\wt`}
          currentSessionId={`sess-${i}`}
          isRunning={false}
          onArchiveSession={vi.fn().mockResolvedValue(true)}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId('worktree-storage-trigger'));
      });
    }

    const boundedStats = getWorktreeStorageCacheStatsForTests();
    expect(boundedStats.snapshotCount).toBeLessThanOrEqual(MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES);
    expect(boundedStats.epochCount).toBeLessThanOrEqual(MAX_WORKTREE_SNAPSHOT_CACHE_ENTRIES * 2);

    await act(async () => {
      vi.advanceTimersByTime(50_000);
      setDataOwnerGeneration('other-account');
    });

    rerender(
      <WorktreeStorageChip
        baseRepo="D:\\repos\\new-owner-repo"
        isWorktreeSession={true}
        currentWorktreePath="D:\\repos\\new-owner-repo\\.cindy-worktrees\\wt"
        currentSessionId="sess-new-owner"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('worktree-storage-trigger'));
    });

    expect(getWorktreeStorageCacheStatsForTests().snapshotCount).toBe(1);
    setDataOwnerGeneration(null, 0);
    unmount();
  });

  it('keeps uncovered failed-recycle residuals without dirtyFiles out of reclaimable tab and routes force delete without claiming an existing backup', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const residualPath = 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\uncovered-residual';
    const coveredResidualPath = 'D:\\repos\\flash-party-retro\\.cindy-worktrees\\covered-residual';
    const response = makeCandidatesResponse({
      totalIdleBytes: Math.round(2.0 * GB),
      safeReclaimableBytes: Math.round(0.5 * GB),
      items: [
        {
          path: residualPath,
          name: 'cindy/uncovered-residual',
          branch: 'cindy/uncovered-residual',
          managed: true,
          category: 'caution',
          sizeBytes: Math.round(1.5 * GB),
          dirtyFiles: 0,
          unpushedCommits: 0,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: true,
          idleDays: 2,
        },
        {
          path: coveredResidualPath,
          name: 'cindy/covered-residual',
          branch: 'cindy/covered-residual',
          managed: true,
          category: 'safe',
          sizeBytes: Math.round(0.5 * GB),
          dirtyFiles: 0,
          unpushedCommits: 0,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: true,
          idleDays: 2,
        },
      ],
    });
    candidatesMock.mockResolvedValue(response);
    cleanIdleMock
      .mockResolvedValueOnce({
        removedCount: 0,
        reclaimedBytes: 0,
        results: [{ path: residualPath, name: 'cindy/uncovered-residual', ok: false, reclaimedBytes: 0, skippedReason: 'failed' }],
      })
      .mockResolvedValueOnce({
        removedCount: 1,
        reclaimedBytes: Math.round(1.5 * GB),
        results: [{ path: residualPath, name: 'cindy/uncovered-residual', ok: true, reclaimedBytes: Math.round(1.5 * GB) }],
      });

    const model = computeWorktreeStorageViewModel({
      response,
      activeSessions: [],
      isWorktreeSession: false,
      currentWorktreePath: null,
      currentSessionId: null,
      runningSessionIds: new Set(),
    });
    expect(model.reclaimableItems.map((item) => item.candidate.path)).toEqual([coveredResidualPath]);
    expect(model.reclaimableItems[0]?.needsForceClean).toBe(false);
    expect(model.inUseItems.map((item) => item.candidate.path)).toEqual([residualPath]);
    expect(model.inUseItems[0]?.canForceDelete).toBe(true);

    await renderCached(
      <WorktreeStorageChip
        baseRepo={'D:\\repos\\flash-party-retro'}
        isWorktreeSession={false}
        currentWorktreePath={null}
        currentSessionId="sess-main"
        isRunning={false}
        onArchiveSession={vi.fn().mockResolvedValue(true)}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();

    fireEvent.click(await screen.findByTestId('worktree-storage-trigger'));
    await screen.findByTestId('worktree-storage-popover');
    fireEvent.click(screen.getByTestId('worktree-storage-tab-inuse'));
    expect(screen.getByText('回收残留 · 状态暂不可读')).toBeTruthy();

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('强制删除 · cindy/uncovered-residual');
    expect(dialog.textContent).toContain('回收残留 · 状态暂不可读');
    expect(dialog.textContent).toContain('强制删除会直接删掉这个目录，删完无法直接恢复');
    expect(dialog.textContent).not.toContain('已有恢复备份');
    expect(dialog.textContent).not.toContain('尽量保留一份恢复备份');
    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));

    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('清理 worktree 失败');
    });
    expect(screen.queryByTestId('worktree-storage-done-banner')).toBeNull();

    fireEvent.click(screen.getByTestId('worktree-storage-lock-btn'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: '强制删除' }));

    await waitFor(() => {
      expect(cleanIdleMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          baseRepo: 'D:\\repos\\flash-party-retro',
          paths: [residualPath],
          force: true,
        }),
      );
    });
    toastErrorSpy.mockRestore();
  });
});
