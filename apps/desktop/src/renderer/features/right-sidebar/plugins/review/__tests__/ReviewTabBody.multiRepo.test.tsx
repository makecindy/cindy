// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import type {
  FileDiff,
  ReviewCommitListData,
  ReviewData,
  ReviewImagePreviewData,
  ReviewMarkdownPreviewData,
  ReviewReposResult,
  ReviewScope,
  ReviewStageOperationResult,
} from '@/lib/gitReview.types';
import { parseGitDiffs } from '../../../../../../main/git-review/diffParser';
import type { TabKindHostContext } from '../../../types';
import type { ReviewState } from '..';
import { ImageDiffPreview } from '../DiffViewer/ImageDiffPreview';
import { MarkdownDiffPreview } from '../DiffViewer/MarkdownDiffPreview';
import {
  resetSelectedReviewReposForTests,
  ReviewRepoSelector,
  setSelectedReviewRepo,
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function baseCtx(overrides: Partial<TabKindHostContext> = {}): TabKindHostContext {
  return {
    tabId: 'review',
    sessionId: overrides.sessionId ?? 'session-1',
    workdir: overrides.workdir ?? '/workspace',
    remoteHostId: overrides.remoteHostId ?? null,
    deviceLinkDeviceId: overrides.deviceLinkDeviceId ?? null,
    patchState: overrides.patchState ?? vi.fn(),
    onVisibilityChange: overrides.onVisibilityChange ?? vi.fn(),
    setCloseInterceptor: overrides.setCloseInterceptor ?? (() => vi.fn()),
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
    const backendDeferred = createDeferred<ReviewData>();
    const reposResult: ReviewReposResult = {
      eligible: true,
      repos: [
        { relativePath: 'backend', branch: 'api', isDetached: false, changedFiles: 1 },
        { relativePath: 'frontend', branch: 'web', isDetached: false, changedFiles: 2 },
      ],
      defaultRepoPath: 'frontend',
      activeAutoRepo: null,
      truncated: true,
      truncatedReason: 'repo-limit',
    };
    const frontendData = makeReviewData('s-switch', 'frontend', 'web', 'web.tsx');
    const backendData = makeReviewData('s-switch', 'backend', 'api', 'server.ts');

    const get = vi.fn((params: { sessionId: string; repoPath?: string | null }) => {
      if (params.repoPath === 'backend') {
        return backendDeferred.promise;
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
    render(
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

    backendDeferred.resolve(backendData);
    await waitFor(() => {
      expect(screen.getAllByText('web.tsx').length).toBeGreaterThan(0);
    });
    expect(screen.queryAllByText('server.ts')).toHaveLength(0);
    expect(patchState).toHaveBeenCalledWith(expect.objectContaining({ selectedRepoPath: 'backend' }));
  });

  it('opens the single discovered repo directly without rendering a selector', async () => {
    stubResizeObserver();
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [{ relativePath: 'only-app', branch: 'main', isDetached: false, changedFiles: 1 }],
      defaultRepoPath: 'only-app',
      activeAutoRepo: null,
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
      activeAutoRepo: null,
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

    const getCallsBeforeConfirm = get.mock.calls.length;
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(discardAll).not.toHaveBeenCalled();
    });
    expect(get.mock.calls.length).toBe(getCallsBeforeConfirm);
    expect(screen.getAllByText('beta.ts').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('alpha.ts')).toHaveLength(0);
  });

  it('disables repo switching while a git write operation is in progress', async () => {
    stubResizeObserver();
    const stageDeferred = createDeferred<ReviewStageOperationResult>();
    const alphaData = makeReviewData('s-write', 'alpha', 'main', 'alpha.ts');
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [
        { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 },
        { relativePath: 'beta', branch: 'main', isDetached: false, changedFiles: 1 },
      ],
      defaultRepoPath: 'alpha',
      activeAutoRepo: null,
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async () => alphaData);
    const commits = vi.fn(async () => makeCommitsData('s-write', '/workspace/alpha', 'main'));
    const stageFile = vi.fn(() => stageDeferred.promise);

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

    stageDeferred.resolve({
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
      activeAutoRepo: null,
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async () => makeReviewData('s-unsup', 'a', 'main', 'a.ts'));
    const commits = vi.fn(async () => makeCommitsData('s-unsup', '/workspace/a', 'main'));

    const oldHostRepos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: false,
      repos: [],
      defaultRepoPath: null,
      activeAutoRepo: null,
      truncated: false,
      truncatedReason: null,
    }));
    vi.stubGlobal('electronAPI', {
      hostClientMode: true,
      maker: makeMakerStub(),
      gitReview: { repos: oldHostRepos, get, commits },
    });
    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-host-old' })} />
      </ConfirmDialogProvider>,
    );
    await waitFor(() => expect(oldHostRepos).toHaveBeenCalledWith({ sessionId: 's-host-old' }));
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /repoSelector\.ariaLabel/ })).toBeNull();
    cleanup();

    const hostMultiRepos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      truncated: false,
      truncatedReason: null,
      defaultRepoPath: 'beta',
      activeAutoRepo: null,
      repos: [
        { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 0 },
        { relativePath: 'beta', branch: 'dev', isDetached: false, changedFiles: 2 },
      ],
    }));
    vi.stubGlobal('electronAPI', {
      hostClientMode: true,
      maker: makeMakerStub(),
      gitReview: { repos: hostMultiRepos, get, commits },
    });
    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-host-new' })} />
      </ConfirmDialogProvider>,
    );
    await waitFor(() => expect(hostMultiRepos).toHaveBeenCalledWith({ sessionId: 's-host-new' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"beta"}' })).toBeTruthy(),
    );
    cleanup();

    repos.mockClear();
    get.mockClear();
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
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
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

  it('defaults to auto-resolved task repo outside scan list, lets user switch away and back, and works with 1 subrepo', async () => {
    stubResizeObserver();
    const autoData = makeReviewData('s-auto-ui', 'alpha/.cindy-worktrees/feat-wt', 'feat-wt', 'wt.ts');
    const betaData = makeReviewData('s-auto-ui', 'beta', 'main', 'beta.ts');
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [
        { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 0 },
        { relativePath: 'beta', branch: 'main', isDetached: false, changedFiles: 2 },
      ],
      defaultRepoPath: null,
      activeAutoRepo: {
        name: 'alpha/.cindy-worktrees/feat-wt',
        branch: 'feat-wt',
        isDetached: false,
        changedFiles: 1,
      },
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      params.repoPath === 'beta' ? betaData : autoData,
    );
    const commits = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      makeCommitsData(
        params.sessionId,
        `/workspace/${params.repoPath ?? 'alpha/.cindy-worktrees/feat-wt'}`,
        'feat-wt',
      ),
    );
    const patchState = vi.fn();
    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-auto-ui', patchState })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('wt.ts')).length).toBeGreaterThan(0);
    expect(get).toHaveBeenCalledWith({
      sessionId: 's-auto-ui',
      ignoreWhitespace: false,
    });

    const autoTrigger = screen.getByRole('button', {
      name: 'rightSidebar.review.repoSelector.currentTaskAriaLabel:{"name":"alpha/.cindy-worktrees/feat-wt"}',
    });
    fireEvent.click(autoTrigger);
    fireEvent.click(await screen.findByRole('option', { name: /beta/ }));

    expect((await screen.findAllByText('beta.ts')).length).toBeGreaterThan(0);
    expect(get).toHaveBeenCalledWith({
      sessionId: 's-auto-ui',
      ignoreWhitespace: false,
      repoPath: 'beta',
    });

    const betaTrigger = screen.getByRole('button', {
      name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"beta"}',
    });
    fireEvent.click(betaTrigger);
    fireEvent.click(
      await screen.findByRole('option', { name: /rightSidebar\.review\.repoSelector\.currentTaskRepo/ }),
    );

    await waitFor(() => {
      expect(screen.getAllByText('wt.ts').length).toBeGreaterThan(0);
    });
    expect(patchState).toHaveBeenLastCalledWith(expect.objectContaining({ selectedRepoPath: null }));

    cleanup();

    const singleAutoRepos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [{ relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 0 }],
      defaultRepoPath: null,
      activeAutoRepo: {
        name: 'alpha/.cindy-worktrees/feat-only',
        branch: 'feat-only',
        isDetached: false,
        changedFiles: 1,
      },
      truncated: false,
      truncatedReason: null,
    }));
    const singleGet = vi.fn(async () =>
      makeReviewData('s-auto-single-ui', 'alpha/.cindy-worktrees/feat-only', 'feat-only', 'only-wt.ts'),
    );
    const singleCommits = vi.fn(async () =>
      makeCommitsData('s-auto-single-ui', '/workspace/alpha/.cindy-worktrees/feat-only', 'feat-only'),
    );
    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos: singleAutoRepos, get: singleGet, commits: singleCommits },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-auto-single-ui' })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('only-wt.ts')).length).toBeGreaterThan(0);
    expect(singleGet).toHaveBeenCalledWith({
      sessionId: 's-auto-single-ui',
      ignoreWhitespace: false,
    });
    expect(
      screen.getByRole('button', {
        name: 'rightSidebar.review.repoSelector.currentTaskAriaLabel:{"name":"alpha/.cindy-worktrees/feat-only"}',
      }),
    ).toBeTruthy();
  });

  it('guards auto-resolved discard with expectedRepoRoot and aborts if auto-resolved repoRoot changes during confirm', async () => {
    stubResizeObserver();
    let currentAutoData = makeReviewData('s-auto-discard', 'alpha/.cindy-worktrees/wt-1', 'wt-1', 'a.ts');
    const switchedAutoData = makeReviewData('s-auto-discard', 'alpha/.cindy-worktrees/wt-2', 'wt-2', 'b.ts');
    const repos = vi.fn(async (): Promise<ReviewReposResult> => ({
      eligible: true,
      repos: [
        { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 0 },
        { relativePath: 'beta', branch: 'main', isDetached: false, changedFiles: 0 },
      ],
      defaultRepoPath: null,
      activeAutoRepo: {
        name: 'alpha/.cindy-worktrees/wt-1',
        branch: 'wt-1',
        isDetached: false,
        changedFiles: 1,
      },
      truncated: false,
      truncatedReason: null,
    }));
    const get = vi.fn(async () => currentAutoData);
    const commits = vi.fn(async () =>
      makeCommitsData('s-auto-discard', currentAutoData.scope.repoRoot ?? '/workspace/wt-1', 'wt-1'),
    );
    const discardAll = vi.fn(async (_payload: Record<string, unknown>) => ({
      data: currentAutoData,
      operation: { action: 'discard' as const, succeeded: ['a.ts'], failed: [], partial: false },
    }));
    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits, discardAll },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-auto-discard' })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('a.ts')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discardAll' }));
    const confirmBtn = await screen.findByRole('button', {
      name: 'rightSidebar.review.discard.confirm.confirm',
    });

    currentAutoData = switchedAutoData;
    fireEvent(window, new Event('focus'));
    await waitFor(() => {
      expect(screen.getAllByText('b.ts').length).toBeGreaterThan(0);
    });

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(discardAll).not.toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discardAll' }));
    const secondConfirmBtn = await screen.findByRole('button', {
      name: 'rightSidebar.review.discard.confirm.confirm',
    });
    fireEvent.click(secondConfirmBtn);
    await waitFor(() => {
      expect(discardAll).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 's-auto-discard',
          expectedRepoRoot: '/workspace/alpha/.cindy-worktrees/wt-2',
        }),
      );
    });
    expect(discardAll.mock.calls[0]?.[0]).not.toHaveProperty('repoPath');
  });

  it('keeps selected repo on truncated refresh and falls back only when non-truncated refresh confirms removal', async () => {
    stubResizeObserver();
    let repoPhase: 'initial' | 'truncated' | 'deleted' = 'initial';
    const repos = vi.fn(async (): Promise<ReviewReposResult> => {
      if (repoPhase === 'truncated') {
        return {
          eligible: true,
          repos: [{ relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 }],
          defaultRepoPath: 'alpha',
          activeAutoRepo: null,
          truncated: true,
          truncatedReason: 'timeout',
        };
      }
      if (repoPhase === 'deleted') {
        return {
          eligible: true,
          repos: [{ relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 }],
          defaultRepoPath: 'alpha',
          activeAutoRepo: null,
          truncated: false,
          truncatedReason: null,
        };
      }
      return {
        eligible: true,
        repos: [
          { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 },
          { relativePath: 'beta', branch: 'dev', isDetached: false, changedFiles: 1 },
        ],
        defaultRepoPath: 'alpha',
        activeAutoRepo: null,
        truncated: false,
        truncatedReason: null,
      };
    });
    const alphaData = makeReviewData('s-trunc', 'alpha', 'main', 'alpha.ts');
    const betaData = makeReviewData('s-trunc', 'beta', 'dev', 'beta.ts');
    const get = vi.fn(async (params: { repoPath?: string | null }) =>
      params.repoPath === 'beta' ? betaData : alphaData,
    );
    const commits = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      makeCommitsData(params.sessionId, `/workspace/${params.repoPath ?? 'alpha'}`, 'main'),
    );
    const patchState = vi.fn();
    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-trunc', patchState })} />
      </ConfirmDialogProvider>,
    );

    expect((await screen.findAllByText('alpha.ts')).length).toBeGreaterThan(0);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"alpha"}',
      }),
    );
    fireEvent.click(await screen.findByRole('option', { name: /beta/ }));
    expect((await screen.findAllByText('beta.ts')).length).toBeGreaterThan(0);

    patchState.mockClear();
    repoPhase = 'truncated';
    fireEvent(window, new Event('focus'));

    await waitFor(() => {
      expect(repos).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.getByRole('button', {
        name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"beta"}',
      }),
    ).toBeTruthy();
    expect(screen.getAllByText('beta.ts').length).toBeGreaterThan(0);
    expect(patchState).not.toHaveBeenCalledWith({ selectedRepoPath: null });

    repoPhase = 'deleted';
    fireEvent(window, new Event('focus'));

    await waitFor(() => {
      expect(screen.getAllByText('alpha.ts').length).toBeGreaterThan(0);
    });
    expect(get).toHaveBeenLastCalledWith({
      sessionId: 's-trunc',
      ignoreWhitespace: false,
      repoPath: 'alpha',
    });
  });

  it('keeps selected alpha across eligibility timeout when auto-resolved repo is beta, and keeps reading and writing alpha after recovery', async () => {
    const alphaData = makeReviewData('s-timeout-keep', '/workspace/alpha', 'main', 'alpha.ts');
    const betaData = makeReviewData('s-timeout-keep', '/workspace/beta', 'dev', 'beta.ts');
    let phase: 'timeout' | 'ok' = 'timeout';

    setSelectedReviewRepo('s-timeout-keep', '/workspace', 'alpha');
    const repos = vi.fn(async (): Promise<ReviewReposResult> => {
      if (phase === 'timeout') {
        throw new Error('[INTERNAL] Timed out while inspecting working directory');
      }
      return {
        eligible: true,
        repos: [
          { relativePath: 'alpha', branch: 'main', isDetached: false, changedFiles: 1 },
          { relativePath: 'beta', branch: 'dev', isDetached: false, changedFiles: 1 },
        ],
        defaultRepoPath: 'beta',
        activeAutoRepo: { name: 'beta', branch: 'dev', isDetached: false, changedFiles: 1 },
        truncated: false,
        truncatedReason: null,
      };
    });
    const get = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      params.repoPath === 'alpha' ? alphaData : betaData,
    );
    const commits = vi.fn(async (params: { sessionId: string; repoPath?: string | null }) =>
      makeCommitsData(params.sessionId, `/workspace/${params.repoPath ?? 'beta'}`, 'main'),
    );
    const stageFile = vi.fn(
      async (_payload: Record<string, unknown>): Promise<ReviewStageOperationResult> => ({
        data: alphaData,
        operation: { action: 'stage', succeeded: ['alpha.ts'], failed: [], partial: false },
      }),
    );

    vi.stubGlobal('electronAPI', {
      maker: makeMakerStub(),
      gitReview: { repos, get, commits, stageFile },
    });

    render(
      <ConfirmDialogProvider>
        <ReviewTabBody state={baseReviewState()} ctx={baseCtx({ sessionId: 's-timeout-keep' })} />
      </ConfirmDialogProvider>,
    );

    await waitFor(() => expect(repos).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(get).toHaveBeenLastCalledWith({
      sessionId: 's-timeout-keep',
      ignoreWhitespace: false,
      repoPath: 'alpha',
    });
    expect(screen.queryByText('beta.ts')).toBeNull();

    phase = 'ok';
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(repos).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole('button', {
        name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"alpha"}',
      }),
    ).toBeTruthy();
    expect(get).toHaveBeenLastCalledWith({
      sessionId: 's-timeout-keep',
      ignoreWhitespace: false,
      repoPath: 'alpha',
    });

    phase = 'timeout';
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(repos).toHaveBeenCalledTimes(3));
    expect(
      screen.getByRole('button', {
        name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"alpha"}',
      }),
    ).toBeTruthy();

    phase = 'ok';
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(repos).toHaveBeenCalledTimes(4));
    expect(get).toHaveBeenLastCalledWith({
      sessionId: 's-timeout-keep',
      ignoreWhitespace: false,
      repoPath: 'alpha',
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'rightSidebar.review.actions.stageAll' }),
    );
    await waitFor(() => expect(stageFile).toHaveBeenCalledTimes(1));
    expect(stageFile.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 's-timeout-keep',
      repoPath: 'alpha',
    });
  });

  it('clears stale MarkdownDiffPreview and ImageDiffPreview when switching repos with the same filename', async () => {
    const [mdDiff] = parseGitDiffs(
      'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n',
      { source: 'unstaged' },
    );
    const betaMdDeferred = Promise.withResolvers<ReviewMarkdownPreviewData>();
    const loadMarkdown = vi.fn(async (): Promise<ReviewMarkdownPreviewData> => ({
      diffId: mdDiff.id,
      content: 'Alpha repo readme body',
      size: 22,
      baseDir: '/workspace/alpha',
      maxBytes: 1024,
      reason: null,
      error: null,
    }));

    const mdView = render(
      <MarkdownDiffPreview
        diff={mdDiff}
        scopeKey="s1:alpha"
        loadMarkdownPreview={loadMarkdown}
        fallback={<div>fallback</div>}
      />,
    );
    expect(await screen.findByText('Alpha repo readme body')).toBeTruthy();

    const loadBetaMarkdown = vi.fn(() => betaMdDeferred.promise);
    mdView.rerender(
      <MarkdownDiffPreview
        diff={mdDiff}
        scopeKey="s1:beta"
        loadMarkdownPreview={loadBetaMarkdown}
        fallback={<div>fallback</div>}
      />,
    );
    expect(screen.queryByText('Alpha repo readme body')).toBeNull();
    expect(screen.getByText('rightSidebar.review.richPreview.loading')).toBeTruthy();

    betaMdDeferred.resolve({
      diffId: mdDiff.id,
      content: 'Beta repo readme body',
      size: 21,
      baseDir: '/workspace/beta',
      maxBytes: 1024,
      reason: null,
      error: null,
    });
    expect(await screen.findByText('Beta repo readme body')).toBeTruthy();
    mdView.unmount();

    const imgDiff: FileDiff = {
      ...mdDiff,
      id: 'unstaged:logo.png',
      path: 'logo.png',
      kind: 'binary',
      isBinary: true,
      hunks: [],
    };
    const betaImgDeferred = Promise.withResolvers<ReviewImagePreviewData>();
    const loadAlphaImg = vi.fn(async (): Promise<ReviewImagePreviewData> => ({
      diffId: imgDiff.id,
      old: null,
      new: {
        present: true,
        oid: 'a1',
        mime: 'image/png',
        size: 10,
        dataUrl: 'data:image/png;base64,ALPHA',
      },
      maxBytes: 1024,
    }));

    const imgView = render(
      <ImageDiffPreview diff={imgDiff} scopeKey="s1:alpha" loadImagePreview={loadAlphaImg} />,
    );
    await waitFor(() => {
      const img = screen.getByRole('img');
      expect(img.getAttribute('src')).toBe('data:image/png;base64,ALPHA');
    });

    const loadBetaImg = vi.fn(() => betaImgDeferred.promise);
    imgView.rerender(
      <ImageDiffPreview diff={imgDiff} scopeKey="s1:beta" loadImagePreview={loadBetaImg} />,
    );
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('rightSidebar.review.imagePreview.loading')).toBeTruthy();

    betaImgDeferred.resolve({
      diffId: imgDiff.id,
      old: null,
      new: {
        present: true,
        oid: 'b1',
        mime: 'image/png',
        size: 10,
        dataUrl: 'data:image/png;base64,BETA',
      },
      maxBytes: 1024,
    });
    await waitFor(() => {
      const img = screen.getByRole('img');
      expect(img.getAttribute('src')).toBe('data:image/png;base64,BETA');
    });
  });

  it('scrolls the active option into view during keyboard navigation in ReviewRepoSelector', async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const repos = Array.from({ length: 8 }, (_, index) => ({
        relativePath: `repo-${index}`,
        branch: 'main',
        isDetached: false,
        changedFiles: index,
      }));
      render(
        <ReviewRepoSelector
          repos={repos}
          selectedRepoPath="repo-0"
          onSelectRepo={vi.fn()}
        />,
      );
      fireEvent.click(
        screen.getByRole('button', {
          name: 'rightSidebar.review.repoSelector.ariaLabel:{"path":"repo-0"}',
        }),
      );
      const search = await screen.findByRole('combobox');
      scrollIntoView.mockClear();
      fireEvent.keyDown(search, { key: 'End' });
      await waitFor(() =>
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' }),
      );
      scrollIntoView.mockClear();
      fireEvent.keyDown(search, { key: 'ArrowUp' });
      await waitFor(() =>
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' }),
      );
      scrollIntoView.mockClear();
      fireEvent.mouseMove(screen.getAllByRole('option')[2]!);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
