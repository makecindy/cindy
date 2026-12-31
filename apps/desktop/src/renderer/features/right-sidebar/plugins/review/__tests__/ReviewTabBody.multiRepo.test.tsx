// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import type {
  FileDiff,
  ReviewCommitListData,
  ReviewData,
  ReviewReposResult,
  ReviewScope,
  ReviewStageOperationResult,
} from '@/lib/gitReview.types';
import { parseGitDiffs } from '../../../../../../main/git-review/diffParser';
import type { ReviewState } from '..';
import {
  resetSelectedReviewReposForTests,
  ReviewRepoSelector,
} from '../ReviewRepoSelector';
import { ReviewTabBody } from '../ReviewTabBody';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

afterEach(() => {
  cleanup();
  resetSelectedReviewReposForTests();
  vi.unstubAllGlobals();
});

function makeScope(sessionId: string, repoRoot: string, branch: string): ReviewScope {
  return {
    vcs: 'git',
    sessionId,
    workdir: repoRoot,
    worktreePath: null,
    workingDir: '/workspace',
    repoRoot,
    branch,
    headOid: '0123456789abcdef0123456789abcdef01234567',
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
}

function makeDiff(filePath: string, lineText: string): FileDiff {
  const patch = [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    '@@ -1 +1 @@',
    '-old',
    `+${lineText}`,
    '',
  ].join('\n');
  return parseGitDiffs(patch, { source: 'unstaged' })[0];
}

function makeReviewData(sessionId: string, repoPath: string, branch: string, filePath: string): ReviewData {
  const scope = makeScope(sessionId, `/workspace/${repoPath}`, branch);
  const diff = makeDiff(filePath, `change-in-${repoPath}`);
  return {
    scope,
    status: {
      scope,
      files: [
        {
          path: filePath,
          oldPath: null,
          indexStatus: null,
          worktreeStatus: 'modified',
          isUntracked: false,
          isUnmerged: false,
          isSubmodule: false,
          sources: ['unstaged'],
          rawXY: ' M',
        },
      ],
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      unmergedCount: 0,
      inProgress: [],
      writeDisabledReasons: [],
      dirty: true,
    },
    diffs: { staged: [], unstaged: [diff] },
    summary: {
      sessionId,
      disabledReason: null,
      disabledMessage: null,
      totalFiles: 1,
      stagedFiles: 0,
      unstagedFiles: 1,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: true,
    },
  };
}

function makeCommitsData(sessionId: string, repoRoot: string, branch: string): ReviewCommitListData {
  return {
    scope: makeScope(sessionId, repoRoot, branch),
    baseRef: null,
    baseOid: null,
    headOid: '0123456789abcdef0123456789abcdef01234567',
    commits: [],
    warning: null,
  };
}

function baseReviewState(patch: Partial<ReviewState> = {}): ReviewState {
  return {
    descriptor: { kind: 'unstaged' },
    messageSnapshot: null,
    jumpTarget: null,
    diffsExpanded: true,
    diffViewMode: 'unified',
    fileTreeVisible: false,
    wordWrap: false,
    wordDiff: false,
    hideWhitespace: false,
    richMarkdownPreview: false,
    branchBaseRef: null,
    selectedRepoPath: null,
    ...patch,
  };
}

function baseCtx(overrides: Partial<{
  sessionId: string;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId: string | null;
  patchState: (patch: Record<string, unknown>) => void;
}> = {}) {
  return {
    tabId: 'review',
    sessionId: overrides.sessionId ?? 'session-1',
    workdir: overrides.workdir ?? '/workspace',
    remoteHostId: overrides.remoteHostId ?? null,
    deviceLinkDeviceId: overrides.deviceLinkDeviceId ?? null,
    patchState: overrides.patchState ?? vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: () => vi.fn(),
  };
}

function stubResizeObserver() {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}

function makeMakerStub() {
  return {
    onTurnChangeSetUpdated: () => () => {},
    listTurnChangeSets: async () => [],
    getTurnChangeSets: async () => [],
  };
}

describe('ReviewTabBody multi-repository selection', () => {
  it('uses default repo, remembers per task, switches repos, and discards stale responses on rapid switch', async () => {
    stubResizeObserver();
    let resolveBackend: ((data: ReviewData) => void) | null = null;
    const reposResult: ReviewReposResult = {
      eligible: true,
      repos: [
        { relativePath: 'backend', branch: 'api', isDetached: false, changedFiles: 1 },
        { relativePath: 'frontend', branch: 'web', isDetached: false, changedFiles: 2 },
      ],
      defaultRepoPath: 'frontend',
      truncated: true,
      truncatedReason: 'repo-limit',
    };
    const frontendData = makeReviewData('s-switch', 'frontend', 'web', 'web.tsx');
    const backendData = makeReviewData('s-switch', 'backend', 'api', 'server.ts');

    const get = vi.fn((params: { sessionId: string; repoPath?: string | null }) => {
      if (params.repoPath === 'backend') {
        return new Promise<ReviewData>((resolve) => {
          resolveBackend = resolve;
        });
      }
      return Promise.resolve(frontendData);
    });
    const repos = vi.fn(async () => reposResult);
    const commits = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      makeCommitsData(params.sessionId, `/workspace/${params.repoPath ?? 'frontend'}`, 'main'),
    );

    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits },
    });

    const patchState = vi.fn();
    const { rerender } = render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-switch', patchState })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('web.tsx')).length).toBeGreaterThan(0);
    expect(get).toHaveBeenCalledWith({
      sessionId: 's-switch',
      ignoreWhitespace: false,
      repoPath: 'frontend',
    });

    const trigger = screen.getByRole('button', {
      name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"frontend"}',
    });
    fireEvent.click(trigger);
    expect(await screen.findByRole('status')).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: /backend/ }));

    await waitFor(() => {
      expect(get).toHaveBeenCalledWith({
        sessionId: 's-switch',
        ignoreWhitespace: false,
        repoPath: 'backend',
      });
    });

    fireEvent.click(
      screen.getByRole('button', {
        name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"backend"}',
      }),
    );
    fireEvent.click(await screen.findByRole('option', { name: /frontend/ }));

    resolveBackend?.(backendData);
    await waitFor(() => {
      expect(screen.getAllByText('web.tsx').length).toBeGreaterThan(0);
    });
    expect(screen.queryAllByText('server.ts')).toHaveLength(0);
    expect(patchState).toHaveBeenCalledWith(expect.objectContaining({ selectedRepoPath: 'backend' }));

    rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={baseReviewState({ selectedRepoPath: 'deleted-repo' })}
          ctx={baseCtx({ sessionId: 's-deleted', patchState })}
        />
      </ConfirmDialogProvider>,
    );
    await waitFor(() => {
      expect(get).toHaveBeenCalledWith({
        sessionId: 's-deleted',
        ignoreWhitespace: false,
        repoPath: 'frontend',
      });
    });
  });

  it('opens the single discovered repo directly without rendering a selector', async () => {
    stubResizeObserver();
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [{ relativePath: 'only-app', branch: 'main', isDetached: false, changedFiles: 1 }],
      defaultRepoPath: 'only-app',
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async () => makeReviewData('s-one', 'only-app', 'main', 'index.ts'));
    const commits = vi.fn(async () => makeCommitsData('s-one', '/workspace/only-app', 'main'));

    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-one' })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('index.ts')).length).toBeGreaterThan(0);
    expect(get).toHaveBeenCalledWith({
      sessionId: 's-one',
      ignoreWhitespace: false,
      repoPath: 'only-app',
    });
    expect(screen.queryByRole('button', { name: /repoSelector\.ariaLabel/ })).toBeNull();
  });

  it('blocks discard execution if the repository changes while the confirm dialog is open', async () => {
    stubResizeObserver();
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [
        { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 },
        { relativePath: 'beta', branch: 'main', isDetached: false, changedFiles: 1 },
      ],
      defaultRepoPath: 'alpha',
      truncated: false,
      truncatedReason: null,
    }));
    const alphaData = makeReviewData('s-confirm', 'alpha', 'main', 'alpha.ts');
    const betaData = makeReviewData('s-confirm', 'beta', 'main', 'beta.ts');
    const get = vi.fn(async (params: { repoPath?: string | null }) =>
      params.repoPath === 'beta' ? betaData : alphaData,
    );
    const commits = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      makeCommitsData(params.sessionId, `/workspace/${params.repoPath ?? 'alpha'}`, 'main'),
    );
    const discardAll = vi.fn();

    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits, discardAll },
    });

    const { rerender } = render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-confirm' })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('alpha.ts')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discardAll' }));
    const confirmBtn = await screen.findByRole('button', {
      name: 'rightSidebar.review.discard.confirm.confirm',
    });

    rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={baseReviewState({ selectedRepoPath: 'beta' })}
          ctx={baseCtx({ sessionId: 's-confirm' })}
        />
      </ConfirmDialogProvider>,
    );
    await waitFor(() => {
      expect(screen.getAllByText('beta.ts').length).toBeGreaterThan(0);
    });

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(discardAll).not.toHaveBeenCalled();
    });
  });

  it('disables repo switching while a git write operation is in progress', async () => {
    stubResizeObserver();
    let resolveStage: ((value: ReviewStageOperationResult) => void) | null = null;
    const alphaData = makeReviewData('s-write', 'alpha', 'main', 'alpha.ts');
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [
        { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 },
        { relativePath: 'beta', branch: 'main', isDetached: false, changedFiles: 1 },
      ],
      defaultRepoPath: 'alpha',
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async () => alphaData);
    const commits = vi.fn(async () => makeCommitsData('s-write', '/workspace/alpha', 'main'));
    const stageFile = vi.fn(
      () =>
        new Promise<ReviewStageOperationResult>((resolve) => {
          resolveStage = resolve;
        }),
    );

    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits, stageFile },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-write' })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('alpha.ts')).length).toBeGreaterThan(0);
    const trigger = screen.getByRole('button', {
      name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"alpha"}',
    }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.stageAll' }));
    await waitFor(() => {
      expect(trigger.disabled).toBe(true);
    });

    resolveStage?.({
      data: alphaData,
      operation: { action: 'stage', succeeded: ['alpha.ts'], failed: [], partial: false },
    });
    await waitFor(() => {
      expect(trigger.disabled).toBe(false);
    });
  });

  it('hides selector and skips discovery for SSH, remote device, Host client mode, and hidden panels', async () => {
    stubResizeObserver();
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [
        { relativePath: 'a', branch: 'main', isDetached: false, changedFiles: 0 },
        { relativePath: 'b', branch: 'main', isDetached: false, changedFiles: 0 },
      ],
      defaultRepoPath: 'a',
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async () => makeReviewData('s-unsup', 'a', 'main', 'a.ts'));
    const commits = vi.fn(async () => makeCommitsData('s-unsup', '/workspace/a', 'main'));

    vi.stubGlobal('electronAPI', {
      hostClientMode: true,
      maker: makeMakerStub(),
      gitReview: { repos, get, commits },
    });
    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-host' })} />
      </ConfirmDialogProvider>,
    );
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(repos).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /repoSelector\.ariaLabel/ })).toBeNull();
    cleanup();

    vi.stubGlobal('electronAPI', {
      hostClientMode: false,
      maker: makeMakerStub(),
      gitReview: { repos, get, commits },
    });
    render(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={baseReviewState()}
          ctx={baseCtx({ sessionId: 's-ssh', remoteHostId: 'ssh-box' })}
        />
      </ConfirmDialogProvider>,
    );
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(repos).not.toHaveBeenCalled();
    cleanup();

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={baseReviewState()}
          ctx={baseCtx({ sessionId: 's-hidden' })}
          active={false}
        />
      </ConfirmDialogProvider>,
    );
    expect(repos).not.toHaveBeenCalled();
  });

  it('supports keyboard navigation in ReviewRepoSelector', async () => {
    const onSelectRepo = vi.fn();
    render(
      <ReviewRepoSelector
        repos={[
          { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 0 },
          { relativePath: 'beta', branch: 'dev', isDetached: false, changedFiles: 3 },
        ]}
        selectedRepoPath="alpha"
        onSelectRepo={onSelectRepo}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"alpha"}',
    });
    fireEvent.click(trigger);
    const listbox = await screen.findByRole('listbox');
    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    fireEvent.keyDown(listbox, { key: 'Enter' });
    expect(onSelectRepo).toHaveBeenCalledWith('beta');
  });
});
