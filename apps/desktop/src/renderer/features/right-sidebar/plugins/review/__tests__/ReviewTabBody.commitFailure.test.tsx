// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/state/newMakerDraft', () => ({ resetDraftWorkspaceTargets: vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  clearDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import type {
  ReviewCommitListData,
  ReviewCommitResult,
  ReviewData,
  ReviewPushPushedResult,
  ReviewPushResult,
  ReviewScope,
  ReviewStatus,
} from '@/lib/gitReview.types';
import { toast } from '@/lib/toast';
import { parseGitDiffs } from '../../../../../../main/git-review/diffParser';
import type { ReviewState } from '..';
import { ReviewTabBody } from '../ReviewTabBody';

function buildReviewData(
  sessionId: string,
  options: { branch?: string; filePath?: string; ahead?: number } = {},
): ReviewData {
  const filePath = options.filePath ?? `src/${sessionId}.ts`;
  const branch = options.branch ?? `branch-${sessionId}`;
  const ahead = options.ahead ?? 0;
  const patch = [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    '@@ -1 +1 @@',
    '-export const total = 0;',
    '+export const total = sum(items);',
    '',
  ].join('\n');
  const staged = parseGitDiffs(patch, { source: 'staged' });
  const scope: ReviewScope = {
    vcs: 'git',
    sessionId,
    workdir: '/fixture',
    worktreePath: null,
    workingDir: '/fixture',
    repoRoot: '/fixture',
    branch,
    headOid: '1111111111111111111111111111111111111111',
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead, behind: 0, upstream: `origin/${branch}`, stale: false },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
  const status: ReviewStatus = {
    scope,
    files: [],
    stagedCount: 1,
    unstagedCount: 0,
    untrackedCount: 0,
    unmergedCount: 0,
    inProgress: [],
    writeDisabledReasons: [],
    dirty: true,
  };
  return {
    scope,
    status,
    diffs: { staged, unstaged: [] },
    summary: {
      sessionId,
      disabledReason: null,
      disabledMessage: null,
      totalFiles: 1,
      stagedFiles: 1,
      unstagedFiles: 0,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: true,
    },
  };
}

function buildCommitsData(sessionId: string): ReviewCommitListData {
  return {
    scope: buildReviewData(sessionId).scope,
    baseRef: null,
    baseOid: null,
    headOid: '1111111111111111111111111111111111111111',
    commits: [],
    warning: null,
  };
}

const REVIEW_STATE: ReviewState = {
  descriptor: { kind: 'staged' },
  messageSnapshot: null,
  jumpTarget: null,
  diffsExpanded: false,
  diffViewMode: 'unified',
  fileTreeVisible: false,
  wordWrap: false,
  wordDiff: false,
  hideWhitespace: false,
  richMarkdownPreview: false,
  branchBaseRef: null,
};

function reviewForSession(sessionId: string) {
  return (
    <ConfirmDialogProvider>
      <ReviewTabBody
        state={REVIEW_STATE}
        ctx={{
          tabId: 'review',
          sessionId,
          workdir: '/fixture',
          remoteHostId: null,
          deviceLinkDeviceId: null,
          patchState: vi.fn(),
          onVisibilityChange: vi.fn(),
          setCloseInterceptor: () => vi.fn(),
        }}
      />
    </ConfirmDialogProvider>
  );
}

function renderReview(sessionId: string) {
  return render(reviewForSession(sessionId));
}

async function triggerCommit(pushAfterCommit = false) {
  const trigger = await screen.findByRole('button', { name: 'rightSidebar.review.topAction.label' });
  await waitFor(() => expect(trigger.getAttribute('aria-disabled')).toBe('false'));
  fireEvent.click(trigger);
  const textarea = await screen.findByPlaceholderText('rightSidebar.review.commit.placeholder');
  fireEvent.change(textarea, { target: { value: 'feat: update cart' } });
  const submitItems = await screen.findAllByRole('menuitem', { name: /rightSidebar\.review\.commit\.submit/ });
  fireEvent.click(pushAfterCommit ? submitItems[1]! : submitItems[0]!);
}

async function triggerPushOnly() {
  const trigger = await screen.findByRole('button', { name: 'rightSidebar.review.topAction.label' });
  await waitFor(() => expect(trigger.getAttribute('aria-disabled')).toBe('false'));
  fireEvent.click(trigger);
  const pushItem = await screen.findByRole('menuitem', { name: /rightSidebar\.review\.push\.submit/ });
  fireEvent.click(pushItem);
}

function buildPushedResult(sessionId: string, branch: string, filePath: string): ReviewPushPushedResult {
  const data = buildReviewData(sessionId, { branch, filePath, ahead: 0 });
  return {
    kind: 'pushed',
    data,
    remote: 'origin',
    remoteRef: `refs/heads/${branch}`,
    stdout: '',
    stderr: '',
    aheadBehind: data.scope.aheadBehind,
  };
}

function stubElectronApi(
  commit: () => Promise<ReviewCommitResult>,
  options: {
    push?: (req: { sessionId: string }) => Promise<ReviewPushResult>;
    get?: (req: { sessionId: string }) => Promise<ReviewData>;
    commits?: (req: { sessionId: string }) => Promise<ReviewCommitListData>;
  } = {},
) {
  vi.stubGlobal('electronAPI', {
    gitReview: {
      get: options.get ?? (async ({ sessionId }: { sessionId: string }) => buildReviewData(sessionId)),
      commits: options.commits ?? (async ({ sessionId }: { sessionId: string }) => buildCommitsData(sessionId)),
      commit,
      push: options.push ?? (async ({ sessionId }: { sessionId: string }) => buildPushedResult(sessionId, `branch-${sessionId}`, `src/${sessionId}.ts`)),
    },
    maker: {
      onTurnChangeSetUpdated: () => () => {},
      listTurnChangeSets: async () => [],
      getTurnChangeSets: async () => [],
    },
  });
}

describe('ReviewTabBody commit failure handoff isolation', () => {
  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-a', 1);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    clearDraft('session-a');
    clearDraft('session-b');
    setDataOwnerGeneration('owner-b', 2);
    clearDraft('session-a');
    clearDraft('session-b');
    dataOwnerTesting.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fills the same session draft and preserves existing text and attachments', async () => {
    const attachment: AttachedFile = {
      id: 'att-1',
      name: 'notes.txt',
      path: '/fixture/notes.txt',
      ext: '.txt',
      size: 12,
      category: 'text',
      mimeType: 'text/plain',
    };
    saveDraft('session-a', {
      text: plainTextToTiptapDoc('existing draft'),
      attachments: [attachment],
    });
    stubElectronApi(async () => {
      throw new Error('[COMMIT_FAILED] lint error in cart.ts');
    });

    renderReview('session-a');
    await triggerCommit();

    const askButton = await screen.findByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' });
    fireEvent.click(askButton);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    });
    const draft = getDraft('session-a');
    expect(JSON.stringify(draft?.text)).toContain('existing draft');
    expect(JSON.stringify(draft?.text)).toContain('lint error in cart.ts');
    expect(draft?.attachments).toEqual([attachment]);
    expect(getDraft('session-b')).toBeUndefined();
  });

  it('keeps late commit output out of the next session and allows a fresh failure after returning', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const pending = Promise.withResolvers<ReviewCommitResult>();
    const commit = vi.fn<() => Promise<ReviewCommitResult>>()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('[COMMIT_FAILED] retry failed'));
    stubElectronApi(commit);
    const draft = { text: plainTextToTiptapDoc('unfinished note'), attachments: [] };
    saveDraft('session-b', draft);

    const view = renderReview('session-a');
    await triggerCommit();
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    view.rerender(reviewForSession('session-b'));
    const trigger = await screen.findByRole('button', { name: 'rightSidebar.review.topAction.label' });
    await waitFor(() => expect(trigger.getAttribute('aria-disabled')).toBe('false'));
    const output = Array.from({ length: 60 }, (_, i) => `session-a check ${i}`).join('\n');
    await act(async () => {
      pending.reject(new Error(`[COMMIT_FAILED] ${output}`));
    });

    expect(toastError.mock.calls).toEqual([['rightSidebar.review.commit.backgroundFailed']]);
    expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    expect(screen.queryByText('rightSidebar.review.commit.failedTitle')).toBeNull();
    expect(screen.queryByText(/session-a check/)).toBeNull();
    expect(getDraft('session-b')).toEqual(draft);
    expect(getDraft('session-a')).toBeUndefined();

    view.rerender(reviewForSession('session-a'));
    await triggerCommit();
    await screen.findByText('retry failed');
    expect(screen.getByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeTruthy();
    expect(toastError).toHaveBeenCalledOnce();
  });

  it('only reports a background failure when the review closes during commit and push', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const pending = Promise.withResolvers<ReviewCommitResult>();
    const commit = vi.fn(() => pending.promise);
    const push = vi.fn();
    stubElectronApi(commit, { push });
    const view = renderReview('session-a');
    await triggerCommit(true);
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => {
      pending.reject(new Error('[COMMIT_FAILED] session-a hook failed'));
    });
    expect(toastError.mock.calls).toEqual([['rightSidebar.review.commit.backgroundFailed']]);
    expect(push).not.toHaveBeenCalled();
    expect(getDraft('session-a')).toBeUndefined();
  });

  it('keeps a late push rejection distinct from a failed commit', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const commit = Promise.withResolvers<ReviewCommitResult>();
    const pending = Promise.withResolvers<ReviewPushResult>();
    const push = vi.fn(() => pending.promise);
    stubElectronApi(() => commit.promise, { push });
    const view = renderReview('session-a');
    await triggerCommit(true);
    await act(async () => {
      commit.resolve({
        data: buildReviewData('session-a'),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      });
    });
    await waitFor(() => expect(push).toHaveBeenCalledOnce());
    view.rerender(reviewForSession('session-b'));
    await act(async () => {
      pending.reject(new Error('remote rejected'));
    });
    expect(toastError.mock.calls).toEqual([['rightSidebar.review.push.failedTitle\nremote rejected']]);
    expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
  });

  it('clears the commit failure notice and button when switching sessions or accounts', async () => {
    stubElectronApi(async () => {
      throw new Error('[COMMIT_FAILED] session-a hook failed');
    });

    const view = renderReview('session-a');
    await triggerCommit();
    await screen.findByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' });

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-b',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    });
    expect(getDraft('session-b')).toBeUndefined();

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-a',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );
    await triggerCommit();
    await screen.findByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' });

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    });
    expect(getDraft('session-a')).toBeUndefined();
  });

  it('drops an in-flight commit failure when switching accounts before it rejects', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    let rejectCommit!: (err: Error) => void;
    const commit = vi.fn<() => Promise<ReviewCommitResult>>(
      () =>
        new Promise<ReviewCommitResult>((_resolve, reject) => {
          rejectCommit = reject;
        }),
    );
    stubElectronApi(commit);

    renderReview('session-a');
    await triggerCommit();
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });

    await act(async () => {
      rejectCommit(new Error('[COMMIT_FAILED] owner-a hook failed'));
      await Promise.resolve();
    });

    expect(toastError).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    expect(screen.queryByText('rightSidebar.review.commit.failedTitle')).toBeNull();
    expect(getDraft('session-a')).toBeUndefined();
  });

  it('continues pushing the original session when switching sessions during commit-and-push without overwriting the new session view', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    let resolveCommit!: (result: ReviewCommitResult) => void;
    const commit = vi.fn<() => Promise<ReviewCommitResult>>(
      () =>
        new Promise<ReviewCommitResult>((resolve) => {
          resolveCommit = resolve;
        }),
    );
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      async ({ sessionId }) =>
        buildPushedResult(sessionId, 'feat/session-a-pushed', 'src/session-a-pushed.ts'),
    );
    stubElectronApi(commit, {
      push,
      get: async ({ sessionId }) =>
        sessionId === 'session-a'
          ? buildReviewData('session-a', { branch: 'feat/session-a', filePath: 'src/session-a.ts' })
          : buildReviewData('session-b', { branch: 'feat/session-b', filePath: 'src/session-b.ts' }),
    });

    const view = renderReview('session-a');
    await screen.findByText('feat/session-a');
    await triggerCommit(true);
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-b',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );
    await screen.findByText('feat/session-b');

    await act(async () => {
      resolveCommit({
        data: buildReviewData('session-a', { branch: 'feat/session-a-committed', filePath: 'src/session-a-committed.ts' }),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(push).toHaveBeenCalledOnce());
    expect(push).toHaveBeenCalledWith({ sessionId: 'session-a' });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('rightSidebar.review.push.successToast'));
    expect(screen.getByText('feat/session-b')).toBeTruthy();
    expect(screen.queryByText('feat/session-a-committed')).toBeNull();
    expect(screen.queryByText('feat/session-a-pushed')).toBeNull();
    toastSuccess.mockRestore();
  });

  it('continues pushing the original session when unmounting the review panel during commit-and-push', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    let resolveCommit!: (result: ReviewCommitResult) => void;
    const commit = vi.fn<() => Promise<ReviewCommitResult>>(
      () =>
        new Promise<ReviewCommitResult>((resolve) => {
          resolveCommit = resolve;
        }),
    );
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      async ({ sessionId }) =>
        buildPushedResult(sessionId, 'feat/session-a-pushed', 'src/session-a-pushed.ts'),
    );
    stubElectronApi(commit, { push });

    const view = renderReview('session-a');
    await triggerCommit(true);
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    view.unmount();

    await act(async () => {
      resolveCommit({
        data: buildReviewData('session-a', { branch: 'feat/session-a-committed' }),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(push).toHaveBeenCalledOnce());
    expect(push).toHaveBeenCalledWith({ sessionId: 'session-a' });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('rightSidebar.review.push.successToast'));
    toastSuccess.mockRestore();
  });

  it('stops pushing after commit when switching accounts during commit-and-push', async () => {
    let resolveCommit!: (result: ReviewCommitResult) => void;
    const commit = vi.fn<() => Promise<ReviewCommitResult>>(
      () =>
        new Promise<ReviewCommitResult>((resolve) => {
          resolveCommit = resolve;
        }),
    );
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      async ({ sessionId }) =>
        buildPushedResult(sessionId, 'feat/session-a-pushed', 'src/session-a-pushed.ts'),
    );
    stubElectronApi(commit, { push });

    renderReview('session-a');
    await triggerCommit(true);
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });

    await act(async () => {
      resolveCommit({
        data: buildReviewData('session-a', { branch: 'feat/session-a-committed' }),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      });
      await Promise.resolve();
    });

    expect(push).not.toHaveBeenCalled();
  });

  it('keeps the new session view intact when a standalone push finishes after switching sessions', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    let resolvePush!: (result: ReviewPushResult) => void;
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      () =>
        new Promise<ReviewPushResult>((resolve) => {
          resolvePush = resolve;
        }),
    );
    stubElectronApi(
      async () => ({
        data: buildReviewData('session-a'),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      }),
      {
        push,
        get: async ({ sessionId }) =>
          sessionId === 'session-a'
            ? buildReviewData('session-a', { branch: 'feat/session-a', filePath: 'src/session-a.ts', ahead: 1 })
            : buildReviewData('session-b', { branch: 'feat/session-b', filePath: 'src/session-b.ts', ahead: 0 }),
      },
    );

    const view = renderReview('session-a');
    await screen.findByText('feat/session-a');
    await triggerPushOnly();
    await waitFor(() => expect(push).toHaveBeenCalledOnce());

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-b',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );
    await screen.findByText('feat/session-b');

    await act(async () => {
      resolvePush(buildPushedResult('session-a', 'feat/session-a-pushed', 'src/session-a-pushed.ts'));
      await Promise.resolve();
    });

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('rightSidebar.review.push.successToast'));
    expect(screen.getByText('feat/session-b')).toBeTruthy();
    expect(screen.queryByText('feat/session-a-pushed')).toBeNull();
    toastSuccess.mockRestore();
  });

  it('shows a toast error without touching or refreshing the new session when push fails after switching sessions', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    let rejectPush!: (err: Error) => void;
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      () =>
        new Promise<ReviewPushResult>((_resolve, reject) => {
          rejectPush = reject;
        }),
    );
    const get = vi.fn<(req: { sessionId: string }) => Promise<ReviewData>>(
      async ({ sessionId }) =>
        sessionId === 'session-a'
          ? buildReviewData('session-a', { branch: 'feat/session-a', filePath: 'src/session-a.ts', ahead: 1 })
          : buildReviewData('session-b', { branch: 'feat/session-b', filePath: 'src/session-b.ts', ahead: 0 }),
    );
    stubElectronApi(
      async () => ({
        data: buildReviewData('session-a'),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      }),
      { push, get },
    );

    const view = renderReview('session-a');
    await screen.findByText('feat/session-a');
    await triggerPushOnly();
    await waitFor(() => expect(push).toHaveBeenCalledOnce());

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-b',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );
    await screen.findByText('feat/session-b');
    const getCallsBeforeFailure = get.mock.calls.filter(([req]) => req.sessionId === 'session-b').length;

    await act(async () => {
      rejectPush(new Error('remote rejected'));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('rightSidebar.review.push.failedTitle\nremote rejected'),
    );
    expect(toastError).toHaveBeenCalledOnce();
    expect(screen.queryByText('rightSidebar.review.push.failedTitle')).toBeNull();
    expect(screen.queryByText(/remote rejected/)).toBeNull();
    expect(get.mock.calls.filter(([req]) => req.sessionId === 'session-b').length).toBe(
      getCallsBeforeFailure,
    );
    toastError.mockRestore();
  });

  it('shows a toast error when push fails after unmounting the review panel', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    let rejectPush!: (err: Error) => void;
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      () =>
        new Promise<ReviewPushResult>((_resolve, reject) => {
          rejectPush = reject;
        }),
    );
    stubElectronApi(
      async () => ({
        data: buildReviewData('session-a'),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      }),
      {
        push,
        get: async ({ sessionId }) => buildReviewData(sessionId, { ahead: 1 }),
      },
    );

    const view = renderReview('session-a');
    await triggerPushOnly();
    await waitFor(() => expect(push).toHaveBeenCalledOnce());

    view.unmount();

    await act(async () => {
      rejectPush(new Error('remote rejected'));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('rightSidebar.review.push.failedTitle\nremote rejected'),
    );
    expect(toastError).toHaveBeenCalledOnce();
    toastError.mockRestore();
  });

  it('suppresses push failure notices and toasts when switching accounts during push', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    let rejectPush!: (err: Error) => void;
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      () =>
        new Promise<ReviewPushResult>((_resolve, reject) => {
          rejectPush = reject;
        }),
    );
    stubElectronApi(
      async () => ({
        data: buildReviewData('session-a'),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      }),
      {
        push,
        get: async ({ sessionId }) => buildReviewData(sessionId, { ahead: 1 }),
      },
    );

    renderReview('session-a');
    await triggerPushOnly();
    await waitFor(() => expect(push).toHaveBeenCalledOnce());

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });

    await act(async () => {
      rejectPush(new Error('remote rejected'));
      await Promise.resolve();
    });

    expect(toastError).not.toHaveBeenCalled();
    expect(screen.queryByText('rightSidebar.review.push.failedTitle')).toBeNull();
    toastError.mockRestore();
  });

  it('shows push failure inline without duplicating a toast when staying on the same session', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    let rejectPush!: (err: Error) => void;
    const push = vi.fn<(req: { sessionId: string }) => Promise<ReviewPushResult>>(
      () =>
        new Promise<ReviewPushResult>((_resolve, reject) => {
          rejectPush = reject;
        }),
    );
    stubElectronApi(
      async () => ({
        data: buildReviewData('session-a'),
        commitOid: '2222222222222222222222222222222222222222',
        stdout: '',
        stderr: '',
      }),
      {
        push,
        get: async ({ sessionId }) => buildReviewData(sessionId, { ahead: 1 }),
      },
    );

    renderReview('session-a');
    await triggerPushOnly();
    await waitFor(() => expect(push).toHaveBeenCalledOnce());

    await act(async () => {
      rejectPush(new Error('remote rejected'));
      await Promise.resolve();
    });

    await screen.findByText('rightSidebar.review.push.failedTitle');
    expect(toastError).not.toHaveBeenCalled();
    toastError.mockRestore();
  });
});
