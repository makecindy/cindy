/**
 * 依据：移动端 Worktree 完整管理（恢复横幅、分支同步、切换分支）与项目管理（整项目归档、最近目录同步与清理）。
 * 覆盖缺口：新增的 worktreeRestoreBannerModel / remoteRecentWorkdirs / projectArchive / transport 通道尚无单测保护。
 * 最小失败输入：旧被控端返回 CHANNEL_NOT_ALLOWED、归档预检含脏 worktree 与置顶/运行中跳过项、Windows/POSIX 路径混合去重。
 * Tier: unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  clearWorktreeRestoreBannerDismissal,
  dismissWorktreeRestoreBanner,
  isWorktreeRestoreBannerDismissed,
  resetWorktreeRestoreDismissalMemory,
  resolveWorktreeRestoreBannerVariant,
  worktreeNameFromPath,
  worktreeRestoreBannerSignature,
  worktreeRestoreFailureI18nKey,
} from '@/session/worktreeRestoreBannerModel';
import {
  applyRemoteRecentWorkdirsResult,
  EMPTY_HOST_RECENT_WORKDIRS_STATE,
  loadRemoteRecentWorkdirs,
  mergeRecentWorkspaceOptions,
  removeRemoteRecentWorkdir,
} from '@/session/remoteRecentWorkdirs';
import {
  applyRemoteProjectArchive,
  classifyProjectArchiveApplyOutcome,
  previewRemoteProjectArchive,
} from '@/session/projectArchive';
import { createMobileCheckoutOperationId } from '@/session/useMobileCheckout';

vi.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => store.get(key) ?? null),
      setItem: vi.fn(async (key: string, val: string) => { store.set(key, val); }),
      removeItem: vi.fn(async (key: string) => { store.delete(key); }),
    },
  };
});

describe('worktreeRestoreBannerModel', () => {
  beforeEach(() => {
    resetWorktreeRestoreDismissalMemory();
  });

  it('extracts managed worktree folder name from POSIX and Windows paths', () => {
    expect(worktreeNameFromPath('/repo/.cindy-worktrees/review-branch')).toBe('review-branch');
    expect(worktreeNameFromPath('D:\\projects\\cindy\\.cindy-worktrees\\warm-cohen\\')).toBe('warm-cohen');
  });

  it('resolves missing and pending snapshot variants and hides present/gone/no-worktree', () => {
    expect(
      resolveWorktreeRestoreBannerVariant({
        state: 'restorable',
        worktreePath: '/repo/.cindy-worktrees/wt-1',
        hasSnapshot: true,
      }),
    ).toEqual({ variant: 'missing', worktreePath: '/repo/.cindy-worktrees/wt-1', autoRestoreFailed: false });

    expect(
      resolveWorktreeRestoreBannerVariant({
        state: 'present',
        worktreePath: '/repo/.cindy-worktrees/wt-1',
        hasSnapshot: true,
      }),
    ).toEqual({ variant: 'pending', worktreePath: '/repo/.cindy-worktrees/wt-1', autoRestoreFailed: false });

    expect(resolveWorktreeRestoreBannerVariant({ state: 'present', worktreePath: '/repo/.cindy-worktrees/wt-1', hasSnapshot: false })).toBeNull();
    expect(resolveWorktreeRestoreBannerVariant({ state: 'no-worktree' })).toBeNull();
    expect(resolveWorktreeRestoreBannerVariant({ state: 'gone', worktreePath: '/repo/.cindy-worktrees/wt-1' })).toBeNull();
  });

  // 2026-12: a recycled worktree that sending can rebuild needs no prompt; only a failed
  // automatic rebuild does. Computers without the field keep the older prompt (case above).
  it('hides a rebuildable recycled worktree and surfaces a failed automatic rebuild', () => {
    const recycled = { state: 'restorable', worktreePath: '/repo/.cindy-worktrees/wt-1', hasSnapshot: false } as const;
    expect(resolveWorktreeRestoreBannerVariant({ ...recycled, autoRestoreFailed: false })).toBeNull();
    expect(resolveWorktreeRestoreBannerVariant({ ...recycled, autoRestoreFailed: true })).toEqual({
      variant: 'missing', worktreePath: '/repo/.cindy-worktrees/wt-1', autoRestoreFailed: true,
    });
  });

  it('persists dismissal per (deviceId, sessionId, signature) and clears on restore', async () => {
    const sig = worktreeRestoreBannerSignature('missing', '/repo/.cindy-worktrees/wt-1');
    expect(await isWorktreeRestoreBannerDismissed('dev-1', 's-1', sig)).toBe(false);
    await dismissWorktreeRestoreBanner('dev-1', 's-1', sig);
    expect(await isWorktreeRestoreBannerDismissed('dev-1', 's-1', sig)).toBe(true);
    // Different variant signature should still surface.
    const pendingSig = worktreeRestoreBannerSignature('pending', '/repo/.cindy-worktrees/wt-1');
    expect(await isWorktreeRestoreBannerDismissed('dev-1', 's-1', pendingSig)).toBe(false);
    await clearWorktreeRestoreBannerDismissal('dev-1', 's-1');
    expect(await isWorktreeRestoreBannerDismissed('dev-1', 's-1', sig)).toBe(false);
  });

  it('maps restore failure reasons to i18n keys', () => {
    expect(worktreeRestoreFailureI18nKey('gone')).toBe('session.worktreeRestore.failures.gone');
    expect(worktreeRestoreFailureI18nKey('no-worktree')).toBe('session.worktreeRestore.failures.noWorktree');
    expect(worktreeRestoreFailureI18nKey('git-error')).toBe('session.worktreeRestore.failures.gitError');
    expect(worktreeRestoreFailureI18nKey(undefined)).toBe('session.worktreeRestore.failures.unknown');
  });
});

describe('remoteRecentWorkdirs', () => {
  it('downgrades gracefully when older host rejects recent-workdirs channel', async () => {
    const invoke = vi.fn(async () => {
      throw Object.assign(new Error('not allowed'), { code: 'CHANNEL_NOT_ALLOWED' });
    });
    expect(await loadRemoteRecentWorkdirs(invoke, 'old-pc')).toEqual({ kind: 'unsupported' });
  });

  it('rejects recent-workdirs responses containing any malformed row instead of treating partial rows as authoritative', async () => {
    const invoke = vi.fn(async () => [
      { path: '/Users/demo/Projects/app', lastUsedAt: '2026-11-30T00:00:00Z', exists: true },
      { path: '', lastUsedAt: '2026-11-29T00:00:00Z' },
    ]) as unknown as <T>(d: string, c: string, a: unknown[]) => Promise<T>;
    const result = await loadRemoteRecentWorkdirs(invoke, 'dev-1');
    expect(result.kind).toBe('error');
  });

  it('merges session workspaces and host recent workdirs with dedupe, aliases, exists, and removable', () => {
    const merged = mergeRecentWorkspaceOptions({
      deviceId: 'dev-1',
      sessionWorkspaces: [
        { workingDir: '/Users/demo/Projects/app', title: 'App', sessionCount: 3, lastActivityAt: '2026-11-30T00:00:00Z' },
      ],
      hostRecentWorkdirs: [
        { path: '/Users/demo/Projects/app/', lastUsedAt: '2026-11-29T00:00:00Z', exists: true },
        { path: '/Users/demo/Projects/archived-proto', lastUsedAt: '2026-11-28T00:00:00Z', exists: false },
      ],
    });
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ workingDir: '/Users/demo/Projects/app', exists: true, removable: true });
    expect(merged[1]).toMatchObject({ workingDir: '/Users/demo/Projects/archived-proto', title: 'archived-proto', exists: false, removable: true });
  });

  it('omits session-derived directories absent from authoritative host recent_workdirs after removal', () => {
    const merged = mergeRecentWorkspaceOptions({
      deviceId: 'dev-1',
      hostAuthoritative: true,
      sessionWorkspaces: [
        { workingDir: '/Users/demo/Projects/app', title: 'App', sessionCount: 3, lastActivityAt: '2026-11-30T00:00:00Z' },
        { workingDir: '/Users/demo/Projects/removed-dir', title: 'Removed', sessionCount: 2, lastActivityAt: '2026-11-29T00:00:00Z' },
      ],
      hostRecentWorkdirs: [
        { path: '/Users/demo/Projects/app', lastUsedAt: '2026-11-30T00:00:00Z', exists: true },
      ],
    });
    expect(merged.map((m) => m.workingDir)).toEqual(['/Users/demo/Projects/app']);
  });

  it('invokes local-db:recent-workdirs:remove with exact path payload', async () => {
    const invoke = vi.fn(async () => ({ removed: true })) as unknown as <T>(d: string, c: string, a: unknown[]) => Promise<T>;
    const res = await removeRemoteRecentWorkdir(invoke, 'dev-1', '/Users/demo/Projects/old');
    expect(res).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledWith('dev-1', 'local-db:recent-workdirs:remove', [{ path: '/Users/demo/Projects/old' }]);
  });

  it('clears cached host recent workdirs when the same device later probes unsupported', () => {
    const loaded = applyRemoteRecentWorkdirsResult(EMPTY_HOST_RECENT_WORKDIRS_STATE, 'dev-1', {
      kind: 'ok',
      rows: [{ path: '/Users/demo/Projects/app', lastUsedAt: '2026-11-30T00:00:00Z', exists: true }],
    });
    expect(loaded).toEqual({
      deviceId: 'dev-1',
      loaded: true,
      rows: [{ path: '/Users/demo/Projects/app', lastUsedAt: '2026-11-30T00:00:00Z', exists: true }],
    });

    // Transient errors keep the last loaded cache intact.
    expect(applyRemoteRecentWorkdirsResult(loaded, 'dev-1', { kind: 'error', error: new Error('timeout') })).toBe(loaded);
    // An unsupported result for a different device does not disturb dev-1's cache.
    expect(applyRemoteRecentWorkdirsResult(loaded, 'dev-2', { kind: 'unsupported' })).toBe(loaded);

    // Reconnecting the same device to an older host clears authoritative state so session workspaces recover.
    const downgraded = applyRemoteRecentWorkdirsResult(loaded, 'dev-1', { kind: 'unsupported' });
    expect(downgraded).toEqual(EMPTY_HOST_RECENT_WORKDIRS_STATE);
    const merged = mergeRecentWorkspaceOptions({
      deviceId: 'dev-1',
      hostAuthoritative: downgraded.deviceId === 'dev-1' && downgraded.loaded,
      hostRecentWorkdirs: downgraded.deviceId === 'dev-1' ? downgraded.rows : [],
      sessionWorkspaces: [
        { workingDir: '/Users/demo/Projects/session-only', title: 'Session Only', sessionCount: 1, lastActivityAt: '2026-12-01T00:00:00Z' },
      ],
    });
    expect(merged).toEqual([
      { workingDir: '/Users/demo/Projects/session-only', title: 'Session Only', sessionCount: 1, lastActivityAt: '2026-12-01T00:00:00Z' },
    ]);
  });
});

describe('projectArchive', () => {
  it('rejects project archive previews containing any malformed member instead of partially applying', async () => {
    const invoke = vi.fn(async () => [
      { id: 's1', blocked: null, hasWorktree: false },
      { id: 's2', blocked: 'unknown-reason', hasWorktree: false },
    ]) as unknown as <T>(d: string, c: string, a: unknown[]) => Promise<T>;

    const preview = await previewRemoteProjectArchive({
      invoke,
      deviceId: 'dev-1',
      directory: '/repo/app',
      action: 'archive',
    });
    expect(preview.ok).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('previews eligible/skipped counts and probes dirty worktrees when archiving', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:project-archive') {
        return [
          { id: 's1', blocked: null, hasWorktree: true },
          { id: 's2', blocked: 'pinned', hasWorktree: false },
          { id: 's3', blocked: 'running', hasWorktree: false },
          { id: 's4', blocked: 'attached', hasWorktree: false },
          { id: 's5', blocked: null, hasWorktree: false },
        ];
      }
      if (channel === 'worktree:removal-preview' && args[0] === 's1') {
        return { hasWorktree: true, dirty: true };
      }
      return { hasWorktree: false, dirty: false };
    }) as unknown as <T>(d: string, c: string, a: unknown[]) => Promise<T>;

    const preview = await previewRemoteProjectArchive({
      invoke,
      deviceId: 'dev-1',
      directory: '/repo/app',
      action: 'archive',
    });
    expect(preview).toEqual({
      ok: true,
      summary: {
        eligible: [
          { id: 's1', blocked: null, hasWorktree: true },
          { id: 's5', blocked: null, hasWorktree: false },
        ],
        skippedPinned: 1,
        skippedRunning: 1,
        skippedAttached: 1,
        dirtyWorktreeCount: 1,
      },
    });
  });

  it('bounds concurrent worktree:removal-preview calls to at most 4 in flight', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const pending: Array<() => void> = [];
    const members = Array.from({ length: 10 }, (_, idx) => ({
      id: `s-${idx}`,
      blocked: null,
      hasWorktree: true,
    }));
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:project-archive') return members;
      if (channel === 'worktree:removal-preview') {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => {
          pending.push(resolve);
        });
        inFlight -= 1;
        const id = String(args[0]);
        return { hasWorktree: true, dirty: Number(id.slice(2)) % 2 === 0 };
      }
      return { hasWorktree: false, dirty: false };
    }) as unknown as <T>(d: string, c: string, a: unknown[]) => Promise<T>;

    const previewPromise = previewRemoteProjectArchive({
      invoke,
      deviceId: 'dev-1',
      directory: '/repo/app',
      action: 'archive',
    });

    let settled = false;
    void previewPromise.finally(() => {
      settled = true;
    });
    for (let guard = 0; !settled && guard < 100; guard += 1) {
      await Promise.resolve();
      const next = pending.shift();
      if (next) next();
    }
    const preview = await previewPromise;

    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.summary.eligible).toHaveLength(10);
      expect(preview.summary.dirtyWorktreeCount).toBe(5);
    }
    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(peakInFlight).toBeGreaterThan(1);
  });

  it('classifies apply outcomes so late-skipped or failed batches are never treated as fully completed', () => {
    expect(
      classifyProjectArchiveApplyOutcome({
        succeededIds: ['s1', 's2'],
        failedIds: [],
        skippedRunning: 0,
        skippedPinned: 0,
        skippedAttached: 0,
      }),
    ).toEqual({
      fullyCompleted: true,
      succeededCount: 2,
      failedCount: 0,
      lateSkippedCount: 0,
      hasFailures: false,
      hasLateSkips: false,
    });

    // Zero successes and zero failures, but a member became running during confirmation: must surface late-skip feedback.
    expect(
      classifyProjectArchiveApplyOutcome({
        succeededIds: [],
        failedIds: [],
        skippedRunning: 1,
        skippedPinned: 0,
        skippedAttached: 0,
      }),
    ).toEqual({
      fullyCompleted: false,
      succeededCount: 0,
      failedCount: 0,
      lateSkippedCount: 1,
      hasFailures: false,
      hasLateSkips: true,
    });

    // Partial success plus late-pinned/attached skips and a failure: not fully completed, both flags surfaced.
    expect(
      classifyProjectArchiveApplyOutcome({
        succeededIds: ['s1'],
        failedIds: ['s2'],
        skippedRunning: 0,
        skippedPinned: 1,
        skippedAttached: 1,
      }),
    ).toEqual({
      fullyCompleted: false,
      succeededCount: 1,
      failedCount: 1,
      lateSkippedCount: 2,
      hasFailures: true,
      hasLateSkips: true,
    });
  });

  it('applies archive sequentially and accounts for updated, skipped, and failed members', async () => {
    const receipts: Record<string, string> = { s1: 'updated', s2: 'running', s3: 'changed' };
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { sessionId: string };
      return receipts[req.sessionId];
    }) as unknown as <T>(d: string, c: string, a: unknown[]) => Promise<T>;
    const patched: Array<[string, string]> = [];
    const summary = await applyRemoteProjectArchive({
      invoke,
      deviceId: 'dev-1',
      directory: '/repo/app',
      action: 'archive',
      members: [
        { id: 's1', blocked: null, hasWorktree: false },
        { id: 's2', blocked: null, hasWorktree: false },
        { id: 's3', blocked: null, hasWorktree: false },
      ],
      onMemberUpdated: (id, status) => patched.push([id, status]),
    });

    expect(summary).toEqual({
      succeededIds: ['s1'],
      failedIds: ['s3'],
      skippedRunning: 1,
      skippedPinned: 0,
      skippedAttached: 0,
    });
    expect(patched).toEqual([['s1', 'archived']]);
  });
});

describe('mobileMakerTransport worktree extensions', () => {
  it('routes all five new worktree management channels with exact arguments', async () => {
    const invokeMock = vi.fn(async () => ({}));
    const transport = createMobileMakerTransport({
      deviceId: 'dev-1',
      invoke: invokeMock as unknown as <T>(d: string, c: string, a?: unknown[]) => Promise<T>,
    });
    await transport.worktree.branchSyncStatus?.({ baseRepo: '/repo', branch: 'main' });
    await transport.worktree.syncBranch?.({ baseRepo: '/repo', branch: 'main', waitForResult: true });
    await transport.worktree.checkout?.({ baseRepo: '/repo', action: 'status' });
    await transport.worktree.restoreStatus?.('s-1');
    await transport.worktree.restoreForSession?.('s-1');

    expect(invokeMock.mock.calls).toEqual([
      ['dev-1', 'worktree:branch-sync-status', [{ baseRepo: '/repo', branch: 'main' }]],
      ['dev-1', 'worktree:sync-branch', [{ baseRepo: '/repo', branch: 'main', waitForResult: true }]],
      ['dev-1', 'worktree:checkout', [{ baseRepo: '/repo', action: 'status' }]],
      ['dev-1', 'worktree:restore-status', ['s-1']],
      ['dev-1', 'worktree:restore-for-session', ['s-1']],
    ]);
  });
});

describe('createMobileCheckoutOperationId', () => {
  it('always emits a 36-char lowercase UUID accepted by desktop checkoutHandler across crypto environments', () => {
    // Regression: React Native Hermes lacks globalThis.crypto.randomUUID (may only expose
    // getRandomValues or neither); the previous `op-...` fallback failed desktop
    // checkoutHandler's `/^[a-f0-9-]{36}$/` check.
    const uuidV4Re = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    expect(createMobileCheckoutOperationId()).toMatch(/^[a-f0-9-]{36}$/);
    const originalCrypto = globalThis.crypto;
    try {
      vi.stubGlobal('crypto', {
        getRandomValues: (arr: Uint8Array) => {
          for (let i = 0; i < arr.length; i += 1) arr[i] = (i * 17 + 5) & 0xff;
          return arr;
        },
      });
      const hermesId = createMobileCheckoutOperationId();
      expect(hermesId).toMatch(uuidV4Re);
      expect(hermesId).toMatch(/^[a-f0-9-]{36}$/);

      vi.stubGlobal('crypto', undefined);
      const fallbackId = createMobileCheckoutOperationId();
      expect(fallbackId).toMatch(uuidV4Re);
      expect(fallbackId).toMatch(/^[a-f0-9-]{36}$/);
    } finally {
      vi.stubGlobal('crypto', originalCrypto);
    }
  });
});

describe('previewRemoteProjectArchive cancellation and old-host short-circuit', () => {
  it('stops worktree:removal-preview fan-out when isCurrent turns false or host rejects the channel', async () => {
    const members = Array.from({ length: 10 }, (_, idx) => ({
      id: `s-${idx}`,
      title: `Task ${idx}`,
      hasWorktree: true,
      blocked: null,
    }));

    // 1. Old host returning DEVICE_LINK_CHANNEL_NOT_ALLOWED short-circuits remaining worktrees.
    let callsUnsupported = 0;
    const invokeUnsupported = async <T,>(_dev: string, channel: string): Promise<T> => {
      if (channel === 'local-db:sessions:project-archive') return members as unknown as T;
      callsUnsupported += 1;
      throw new Error('DEVICE_LINK_CHANNEL_NOT_ALLOWED');
    };
    const res1 = await previewRemoteProjectArchive({
      invoke: invokeUnsupported,
      deviceId: 'dev-old',
      directory: '/repo',
      action: 'archive',
    });
    expect(res1.ok).toBe(true);
    // At most the initial concurrency wave (<= 4), never all 10.
    expect(callsUnsupported).toBeLessThanOrEqual(4);

    // 2. isCurrent returning false stops remaining removal-preview probes immediately.
    let active = true;
    let callsCancelled = 0;
    const invokeCancelled = async <T,>(_dev: string, channel: string): Promise<T> => {
      if (channel === 'local-db:sessions:project-archive') return members as unknown as T;
      callsCancelled += 1;
      active = false;
      return { hasWorktree: true, dirty: true } as unknown as T;
    };
    await previewRemoteProjectArchive({
      invoke: invokeCancelled,
      deviceId: 'dev-1',
      directory: '/repo',
      action: 'archive',
      isCurrent: () => active,
    });
    expect(callsCancelled).toBeLessThanOrEqual(4);
  });
});
