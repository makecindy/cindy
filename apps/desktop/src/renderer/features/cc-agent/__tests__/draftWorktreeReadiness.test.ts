import { describe, expect, it, vi } from 'vitest';

import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import {
  localWorktreeSessionDirs,
  resolveDraftWorktreeBeforeSend,
  type DraftWorktreeSnapshot,
  type WorktreeDetectView,
} from '../draftWorktreeReadiness';

describe('local worktree project membership', () => {
  const projects = [{ path: '/repo' }, { path: '/repo/app' }, { path: '/repo/docs' }];

  it.each(['/repo/app', '/repo/docs'])('keeps %s in its own sidebar group across checkout', selected => {
    const dirs = localWorktreeSessionDirs('/repo', selected, projects, false);
    expect(dirs.workingDir).toBe('/repo');
    const session = { ...dirs, remoteHostId: null };
    expect(projectIdentityKeyForSession(session)).toBe(`local:${selected}`);
    expect(projectIdentityKeyForSession({ ...session, workingDir: '/repo/.cindy-worktrees/job' }))
      .toBe(`local:${selected}`);
  });

  it.each(['/repo', '/repo/other', '/repo/gone'])('keeps implicit membership for %s', selected => {
    const options = [...projects, { path: '/repo/gone', missing: true }];
    expect(localWorktreeSessionDirs('/repo', selected, options, false)).toEqual({ workingDir: '/repo' });
  });

  it('keeps the registered spelling of a Windows project', () => {
    const options = [{ path: 'D:/Repo/App' }];
    expect(localWorktreeSessionDirs('D:/Repo', 'd:\\repo\\app', options, true).projectDir).toBe('D:/Repo/App');
  });
});

function makeWorktree(overrides: Partial<DraftWorktreeSnapshot> = {}): DraftWorktreeSnapshot {
  return {
    enabled: true,
    onDemand: false,
    oneOff: false,
    existingWorktreePath: null,
    existingWorktreeBranch: null,
    name: '',
    sparseProfile: undefined,
    sourceBranch: '',
    baseRepo: null,
    supportsRecoveryKeyDiscard: null,
    confirmedIneligible: null,
    branchPreferenceReady: false,
    branchPreferenceSaving: false,
    preferenceSaving: false,
    ...overrides,
  };
}

function makeDetectView(overrides: Partial<WorktreeDetectView> = {}): WorktreeDetectView {
  return {
    cwd: '/workspace',
    deviceId: null,
    status: 'loading',
    resolve: vi.fn(async () => null),
    retry: vi.fn(),
    ...overrides,
  };
}

describe('resolveDraftWorktreeBeforeSend', () => {
  it('returns immediately when the worktree state is already resolved', async () => {
    const worktree = makeWorktree({
      confirmedIneligible: false,
      baseRepo: '/repo',
      sourceBranch: 'main',
      branchPreferenceReady: true,
      sparseProfile: null,
    });
    const detectCwd = vi.fn();
    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      worktree,
      detectView: null,
      isCurrent: () => true,
      deps: { detectCwd },
    });
    expect(result).toEqual({ ok: true, worktree });
    expect(detectCwd).not.toHaveBeenCalled();
  });

  it('awaits an in-flight detect probe and marks non-git directories as confirmed ineligible', async () => {
    const detectView = makeDetectView({
      cwd: '/workspace',
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: false,
        isInsideWorktree: false,
        supportsRecoveryKeyDiscard: true,
      })),
    });

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/workspace',
      worktree: makeWorktree(),
      detectView,
      isCurrent: () => true,
    });

    expect(detectView.resolve).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: true,
      worktree: expect.objectContaining({
        baseRepo: null,
        confirmedIneligible: true,
        supportsRecoveryKeyDiscard: true,
      }),
      displayedBranch: null,
    });
  });

  it('reports detectFailed instead of worktreeMissingRepo when directory detection fails', async () => {
    const detectView = makeDetectView({
      cwd: '/workspace',
      status: 'failed',
      resolve: vi.fn(async () => null),
    });

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/workspace',
      worktree: makeWorktree(),
      detectView,
      isCurrent: () => true,
    });

    expect(detectView.resolve).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: false,
      errorKey: 'newChat.worktree.detectFailed',
    });
  });

  it('reports worktreeMissingRepo only when git detection succeeds without a repoRoot', async () => {
    const detectView = makeDetectView({
      cwd: '/repo',
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        supportsRecoveryKeyDiscard: true,
      })),
    });

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      worktree: makeWorktree(),
      detectView,
      isCurrent: () => true,
    });

    expect(result).toEqual({
      ok: false,
      errorKey: 'ccAgent.draft.worktreeMissingRepo',
    });
  });

  it('resolves repo metadata in parallel for an eligible git repo discovered on send', async () => {
    const detectView = makeDetectView({
      cwd: '/repo',
      deviceId: 'remote-1',
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        repoRoot: '/repo',
        currentBranch: 'dev',
        supportsRecoveryKeyDiscard: true,
        supportsOnDemand: true,
      })),
    });

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      deviceId: 'remote-1',
      worktree: makeWorktree(),
      detectView,
      resolveProjectMode: () => ({ enabled: true, onDemand: true }),
      isCurrent: () => true,
      deps: {
        readBranchPreference: vi.fn(async () => ({
          baseRepo: '/repo',
          sourceBranch: 'release/2.0',
          revision: 3,
        })),
        listBranches: vi.fn(async () => ({
          current: 'dev',
          branches: ['main', 'dev'],
          remoteDefaultBranch: 'refs/remotes/origin/main',
        })),
        listSparseProfiles: vi.fn(async () => ({
          profiles: [{ id: 'core', pathCount: 4 }],
          defaultProfile: 'core',
        })),
        readSavedSparseProfilePref: () => undefined,
      },
    });

    expect(result).toEqual({
      ok: true,
      worktree: expect.objectContaining({
        enabled: true,
        onDemand: true,
        baseRepo: '/repo',
        confirmedIneligible: false,
        supportsRecoveryKeyDiscard: true,
        sourceBranch: 'release/2.0',
        branchPreferenceReady: true,
        sparseProfile: 'core',
      }),
      displayedBranch: 'dev',
      branchPreferenceError: false,
    });
  });

  it('disables worktree when a subdirectory resolves to a repo with worktree turned off', async () => {
    const detectView = makeDetectView({
      cwd: '/repo/packages/ui',
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        repoRoot: '/repo',
        currentBranch: 'feature/clean',
        supportsRecoveryKeyDiscard: true,
      })),
    });
    const listBranches = vi.fn();

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo/packages/ui',
      worktree: makeWorktree(),
      detectView,
      resolveProjectMode: (baseRepo) => ({ enabled: baseRepo !== '/repo', onDemand: false }),
      isCurrent: () => true,
      deps: { listBranches },
    });

    expect(listBranches).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      worktree: expect.objectContaining({
        enabled: false,
        onDemand: false,
        baseRepo: '/repo',
        confirmedIneligible: false,
        branchPreferenceReady: true,
      }),
      displayedBranch: 'feature/clean',
    });
  });

  it('tolerates legacy remote hosts that lack branch preference and sparse profile channels', async () => {
    const detectView = makeDetectView({
      cwd: '/repo',
      deviceId: 'legacy-peer',
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        repoRoot: '/repo',
        currentBranch: 'main',
        supportsRecoveryKeyDiscard: true,
      })),
    });

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      deviceId: 'legacy-peer',
      worktree: makeWorktree(),
      detectView,
      isCurrent: () => true,
      deps: {
        readBranchPreference: vi.fn(async () => {
          throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel unsupported');
        }),
        listBranches: vi.fn(async () => ({
          current: 'main',
          branches: ['main'],
          remoteDefaultBranch: 'refs/remotes/origin/main',
        })),
        listSparseProfiles: vi.fn(async () => {
          throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported');
        }),
        readSavedSparseProfilePref: () => undefined,
      },
    });

    expect(result).toEqual({
      ok: true,
      worktree: expect.objectContaining({
        baseRepo: '/repo',
        sourceBranch: 'refs/remotes/origin/main',
        branchPreferenceReady: true,
        sparseProfile: null,
      }),
      displayedBranch: 'main',
      branchPreferenceError: false,
    });
  });

  it('fails closed when remote device lacks recovery-key discard support or sparse lookup fails', async () => {
    const noDiscard = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      deviceId: 'old-peer',
      worktree: makeWorktree(),
      detectView: makeDetectView({
        cwd: '/repo',
        deviceId: 'old-peer',
        resolve: vi.fn(async () => ({
          gitInstalled: true,
          isGitRepo: true,
          isInsideWorktree: false,
          repoRoot: '/repo',
          supportsRecoveryKeyDiscard: false,
        })),
      }),
      isCurrent: () => true,
    });
    expect(noDiscard).toEqual({ ok: false, errorKey: 'ccAgent.draft.deviceStillLoading' });

    const transientSparseFailure = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      worktree: makeWorktree(),
      detectView: makeDetectView({
        cwd: '/repo',
        resolve: vi.fn(async () => ({
          gitInstalled: true,
          isGitRepo: true,
          isInsideWorktree: false,
          repoRoot: '/repo',
          currentBranch: 'main',
          supportsRecoveryKeyDiscard: true,
        })),
      }),
      isCurrent: () => true,
      deps: {
        readBranchPreference: vi.fn(async () => null),
        listBranches: vi.fn(async () => ({ current: 'main', branches: ['main'] })),
        listSparseProfiles: vi.fn(async () => {
          throw new Error('temporary IO timeout');
        }),
        readSavedSparseProfilePref: () => undefined,
      },
    });
    expect(transientSparseFailure).toEqual({
      ok: true,
      worktree: expect.objectContaining({
        baseRepo: '/repo',
        sparseProfile: undefined,
      }),
      displayedBranch: 'main',
      branchPreferenceError: false,
    });
  });

  it('cancels cleanly if the page or owner changes while awaiting directory detection', async () => {
    let active = true;
    const detectView = makeDetectView({
      cwd: '/repo',
      resolve: vi.fn(async () => {
        active = false;
        return {
          gitInstalled: true,
          isGitRepo: true,
          isInsideWorktree: false,
          repoRoot: '/repo',
          supportsRecoveryKeyDiscard: true,
        };
      }),
    });

    const result = await resolveDraftWorktreeBeforeSend({
      workingDir: '/repo',
      worktree: makeWorktree(),
      detectView,
      isCurrent: () => active,
    });

    expect(result).toEqual({ ok: false, cancelled: true });
  });
});
